/**
 * Account / endpoint pool and routing group registry with multi-key rotation,
 * per-key cooldown tracking, recursive nested `group/*` and `auto/*` expansion,
 * enforceable daily/monthly USD budget caps with pre-request reservation,
 * unclamped `Retry-After` handling, and JSON-safe health snapshot persistence.
 */

import type { GenerationRequest } from "../ir.js";
import { StrategyPlanner } from "./strategies.js";
import type { QuotaWindowTelemetry } from "./subscription-auth.js";
import type {
  EndpointHealthSnapshot,
  EndpointHealthStatus,
  ModelEndpoint,
  PersistedEndpointHealthState,
  PersistedKeyHealthState,
  PoolHealthSnapshot,
  RoutingGroup,
} from "./types.js";

const MAX_EXPLICIT_RETRY_AFTER_MS = 24 * 3_600_000; // 24 hours

export interface AccountPoolOptions {
  readonly endpoints?: readonly ModelEndpoint[];
  readonly groups?: readonly RoutingGroup[];
  /** Base cooldown applied on first transient failure when no Retry-After is present. Default: 1000ms. */
  readonly baseCooldownMs?: number;
  /** Maximum synthetic exponential backoff cooldown cap when Retry-After is absent. Default: 60000ms. */
  readonly maxCooldownMs?: number;
  /** Longer cooldown applied when an endpoint fails with 401/403 authentication errors. Default: 300000ms. */
  readonly authFailureCooldownMs?: number;
  /**
   * When true (default), endpoints whose `dailyBudgetUsd` or `monthlyBudgetUsd` cap is
   * exhausted are strictly blocked even if no backup candidate exists. When false,
   * budget-exhausted endpoints are skipped while within-budget backups exist and used
   * only as last-resort fallback.
   */
  readonly budgetHardBlock?: boolean;
  /** Injectable wall clock for deterministic testing. Default: `Date.now`. */
  readonly now?: () => number;
}

export interface FailureRecordInput {
  readonly statusCode?: number;
  readonly code?: string;
  readonly reason: string;
  readonly retryAfterMs?: number;
  /** Optional specific API key from `endpoint.apiKeys` that encountered this failure. */
  readonly apiKey?: string;
  readonly now?: number;
}

export interface SuccessRecordMetrics {
  readonly ttftMs?: number;
  readonly outputTokens?: number;
  readonly apiKey?: string;
  readonly isBuffered?: boolean;
}

export interface ResolveGroupContext {
  readonly request?: GenerationRequest;
  readonly planner?: StrategyPlanner;
  readonly mutateState?: boolean;
  readonly now?: number;
}

interface MutableKeyHealthState {
  errorStreak: number;
  cooldownUntil: number;
  quotaExhaustedUntil: number;
  lastErrorCode?: number | string;
  lastErrorMessage?: string;
}

interface MutableEndpointState {
  activeRequests: number;
  dispatchInflight: number;
  dispatchWaiters: Array<() => void>;
  recentDispatchTimes: number[];
  totalRequests: number;
  totalSuccesses: number;
  totalFailures: number;
  errorStreak: number;
  cooldownUntil: number;
  quotaExhaustedUntil: number;
  quota5hUsedPct?: number;
  quotaWeekUsedPct?: number;
  quotaResetAt?: number;
  avgTtftMs?: number;
  avgTps?: number;
  lastErrorCode?: number | string;
  lastErrorMessage?: string;
  lastLatencyMs?: number;
  lastUsedAt: number;
  nextKeySlot: number;
  keyStates: Map<string, MutableKeyHealthState>;
  dailySpendUsd: number;
  dailySpendDayKey: string;
  monthlySpendUsd: number;
  monthlySpendMonthKey: string;
  reservedSpendUsd: number;
}

/**
 * Return the deduplicated ordered API key list for an endpoint, merging `apiKey`
 * and `apiKeys` while filtering empty strings.
 */
export function getEndpointApiKeys(endpoint: ModelEndpoint): readonly string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const addKey = (raw: string | undefined): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    result.push(trimmed);
  };

  addKey(endpoint.apiKey);
  if (endpoint.apiKeys) {
    for (const k of endpoint.apiKeys) {
      addKey(k);
    }
  }
  return result;
}

/**
 * Resolve the outbound wire model identifier sent to the upstream provider.
 * Supports exact overrides (`wireModel: "deepseek-chat"`) and `*` wildcard
 * templates (`wireModel: "accounts/fireworks/models/*"` -> replaces `*` with `endpoint.model`).
 */
export function resolveWireModel(endpoint: ModelEndpoint): string {
  const raw = endpoint.wireModel?.trim();
  if (!raw) {
    return endpoint.model;
  }
  return raw.includes("*") ? raw.replace(/\*/g, endpoint.model) : raw;
}

/**
 * Parse an HTTP `Retry-After` header value into a positive delay in milliseconds.
 *
 * Supports both delta-seconds (`"2"`, `"120"`) and RFC 7231 HTTP-date values.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  now: number = Date.now(),
): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  // Delta-seconds format (integer or fractional seconds).
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number.parseFloat(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
  }

  // HTTP-date format.
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - now);
  }

  return undefined;
}

function utcDayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function utcMonthKey(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

function roundUsd(value: number): number {
  return Math.round(Math.max(0, value) * 1_000_000) / 1_000_000;
}

/**
 * Manages named model endpoints, multi-key credentials, nested routing groups,
 * `auto/<model>` virtual pools, per-endpoint/per-key cooldown windows,
 * enforceable USD spend budgets, and EWMA latency telemetry.
 */
export class AccountPool {
  readonly budgetHardBlock: boolean;

  private readonly endpoints = new Map<string, ModelEndpoint>();
  private readonly groups = new Map<string, RoutingGroup>();
  private readonly states = new Map<string, MutableEndpointState>();
  private readonly sessionAffinity = new Map<
    string,
    { readonly endpointId: string; readonly expiresAt: number }
  >();
  private readonly internalPlanner = new StrategyPlanner();

  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly authFailureCooldownMs: number;
  private readonly clock: () => number;

  constructor(options?: AccountPoolOptions) {
    this.baseCooldownMs = Math.max(10, options?.baseCooldownMs ?? 1_000);
    this.maxCooldownMs = Math.max(this.baseCooldownMs, options?.maxCooldownMs ?? 60_000);
    this.authFailureCooldownMs = Math.max(
      this.baseCooldownMs,
      options?.authFailureCooldownMs ?? 300_000,
    );
    this.budgetHardBlock = options?.budgetHardBlock ?? true;
    this.clock = options?.now ?? (() => Date.now());

    if (options?.endpoints) {
      for (const endpoint of options.endpoints) {
        this.addEndpoint(endpoint);
      }
    }
    if (options?.groups) {
      for (const group of options.groups) {
        this.addGroup(group);
      }
    }
  }

  /** Register or update a named model endpoint. */
  addEndpoint(endpoint: ModelEndpoint): void {
    this.endpoints.set(endpoint.id, endpoint);
    const existing = this.states.get(endpoint.id);
    if (!existing) {
      const now = this.clock();
      this.states.set(endpoint.id, {
        activeRequests: 0,
        dispatchInflight: 0,
        dispatchWaiters: [],
        recentDispatchTimes: [],
        totalRequests: 0,
        totalSuccesses: 0,
        totalFailures: 0,
        errorStreak: 0,
        cooldownUntil: 0,
        quotaExhaustedUntil: 0,
        ...(endpoint.quotaUsedPct !== undefined ? { quota5hUsedPct: endpoint.quotaUsedPct } : {}),
        ...(endpoint.quotaWeekUsedPct !== undefined
          ? { quotaWeekUsedPct: endpoint.quotaWeekUsedPct }
          : {}),
        ...(endpoint.quotaResetAt !== undefined ? { quotaResetAt: endpoint.quotaResetAt } : {}),
        lastUsedAt: 0,
        nextKeySlot: 0,
        keyStates: new Map(),
        dailySpendUsd: 0,
        dailySpendDayKey: utcDayKey(now),
        monthlySpendUsd: 0,
        monthlySpendMonthKey: utcMonthKey(now),
        reservedSpendUsd: 0,
      });
    } else {
      if (existing.quota5hUsedPct === undefined && endpoint.quotaUsedPct !== undefined) {
        existing.quota5hUsedPct = endpoint.quotaUsedPct;
      }
      if (existing.quotaWeekUsedPct === undefined && endpoint.quotaWeekUsedPct !== undefined) {
        existing.quotaWeekUsedPct = endpoint.quotaWeekUsedPct;
      }
      if (existing.quotaResetAt === undefined && endpoint.quotaResetAt !== undefined) {
        existing.quotaResetAt = endpoint.quotaResetAt;
      }
    }
  }

  /** Remove an endpoint from the pool and detach its state. */
  removeEndpoint(endpointId: string): boolean {
    this.states.delete(endpointId);
    return this.endpoints.delete(endpointId);
  }

  /** Retrieve an endpoint definition by id. */
  getEndpoint(endpointId: string): ModelEndpoint | undefined {
    return this.endpoints.get(endpointId);
  }

  /** List all registered endpoints. */
  listEndpoints(): readonly ModelEndpoint[] {
    return [...this.endpoints.values()];
  }

  /** Register or update a named routing group (e.g. `"group/coding"`). */
  addGroup(group: RoutingGroup): void {
    this.groups.set(group.id, group);
  }

  /** Remove a routing group by id. */
  removeGroup(groupId: string): boolean {
    return this.groups.delete(groupId);
  }

  /** Retrieve a routing group definition by id. */
  getGroup(groupId: string): RoutingGroup | undefined {
    return this.groups.get(groupId);
  }

  /** Return true when `refId` resolves to a registered group (directly or via `group/<id>`). */
  hasGroupReference(refId: string): boolean {
    return this.findGroupByReference(refId) !== undefined;
  }

  /** Find a group matching `refId` directly or via `"group/<childId>"` prefix. */
  findGroupByReference(refId: string): RoutingGroup | undefined {
    const exact = this.groups.get(refId);
    if (exact) {
      return exact;
    }
    if (refId.startsWith("group/")) {
      const stripped = refId.slice("group/".length);
      return this.groups.get(stripped) ?? this.groups.get(`group/${stripped}`);
    }
    return undefined;
  }

  /** List all registered routing groups. */
  listGroups(): readonly RoutingGroup[] {
    return [...this.groups.values()];
  }

  /**
   * Expand `auto/<modelName>` to all enabled endpoints whose canonical `model`
   * matches `<modelName>` case-insensitively, ordered by ascending priority.
   */
  resolveAutoModelEndpoints(modelNameOrAutoId: string): readonly ModelEndpoint[] {
    const raw = modelNameOrAutoId.trim();
    const targetLower = (raw.toLowerCase().startsWith("auto/") ? raw.slice(5) : raw)
      .trim()
      .toLowerCase();
    if (!targetLower) {
      return [];
    }

    const matched: ModelEndpoint[] = [];
    for (const ep of this.endpoints.values()) {
      if (ep.enabled === false) {
        continue;
      }
      if (ep.model.trim().toLowerCase() === targetLower) {
        matched.push(ep);
      }
    }
    matched.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
    return matched;
  }

  /**
   * Resolve any member reference (concrete endpoint id, nested `group/<childId>`,
   * or `auto/<modelName>`) into concrete deduplicated `ModelEndpoint`s.
   */
  resolveTargetReference(
    refId: string,
    visited: Set<string> = new Set(),
    context?: ResolveGroupContext,
  ): readonly ModelEndpoint[] {
    const childGroup = this.findGroupByReference(refId);
    if (childGroup) {
      if (visited.has(childGroup.id)) {
        return [];
      }
      const nextVisited = new Set(visited);
      nextVisited.add(childGroup.id);
      const planner = context?.planner ?? this.internalPlanner;
      const now = context?.now ?? this.clock();
      const synthReq: GenerationRequest = context?.request ?? {
        model: childGroup.id,
        messages: [],
      };
      return planner.rankGroupForExpansion(
        childGroup,
        synthReq,
        this,
        now,
        context?.mutateState ?? false,
        nextVisited,
      );
    }

    if (refId.trim().toLowerCase().startsWith("auto/")) {
      return this.resolveAutoModelEndpoints(refId);
    }

    const ep = this.endpoints.get(refId);
    return ep ? [ep] : [];
  }

  /**
   * Resolve all endpoints belonging to a group, recursively expanding nested
   * `group/<childId>` references (with `visited` cycle protection and ordering
   * child candidates by each child group's own strategy) and `auto/<modelName>`
   * virtual pools.
   */
  resolveGroupEndpoints(
    groupId: string,
    visited: Set<string> = new Set(),
    context?: ResolveGroupContext,
  ): readonly ModelEndpoint[] {
    if (groupId.trim().toLowerCase().startsWith("auto/") && !this.groups.has(groupId)) {
      return this.resolveAutoModelEndpoints(groupId);
    }

    const group = this.findGroupByReference(groupId);
    if (!group) {
      return [];
    }
    if (visited.has(group.id)) {
      return [];
    }

    const rootVisited = new Set(visited);
    rootVisited.add(group.id);

    const resolved: ModelEndpoint[] = [];
    const seenEndpointIds = new Set<string>();

    for (const memberId of group.endpointIds) {
      const expanded = this.resolveTargetReference(memberId, rootVisited, context);
      for (const ep of expanded) {
        if (!seenEndpointIds.has(ep.id)) {
          seenEndpointIds.add(ep.id);
          resolved.push(ep);
        }
      }
    }

    return resolved;
  }

  /** Partition a group's enabled endpoints into healthy vs cooling-down lists. */
  partitionGroupEndpoints(
    groupId: string,
    now: number = this.clock(),
    options?: {
      readonly visited?: Set<string>;
      readonly context?: ResolveGroupContext;
    },
  ): {
    readonly healthy: readonly ModelEndpoint[];
    readonly coolingDown: readonly ModelEndpoint[];
  } {
    const healthy: ModelEndpoint[] = [];
    const coolingDown: ModelEndpoint[] = [];

    const resolved = this.resolveGroupEndpoints(groupId, options?.visited, {
      ...options?.context,
      now,
    });

    for (const ep of resolved) {
      if (ep.enabled === false) {
        continue;
      }
      if (this.isEndpointCoolingDown(ep, now)) {
        coolingDown.push(ep);
      } else {
        healthy.push(ep);
      }
    }

    // Sort cooling-down fallback nodes by earliest recovery timestamp.
    coolingDown.sort((a, b) => this.effectiveCooldownUntil(a, now) - this.effectiveCooldownUntil(b, now));

    return { healthy, coolingDown };
  }

  /** Check whether an endpoint is enabled and has at least one non-cooling-down key (or no cooldown). */
  isHealthy(endpointId: string, now: number = this.clock()): boolean {
    const ep = this.endpoints.get(endpointId);
    if (!ep || ep.enabled === false) {
      return false;
    }
    return !this.isEndpointCoolingDown(ep, now);
  }

  /**
   * Rotate across healthy keys for an endpoint, skipping keys in `excludedKeys`
   * and keys currently in per-key cooldown.
   */
  acquireApiKey(
    endpointId: string,
    now: number = this.clock(),
    excludedKeys?: ReadonlySet<string>,
  ): string | undefined {
    const ep = this.endpoints.get(endpointId);
    if (!ep) {
      return undefined;
    }
    const keys = getEndpointApiKeys(ep);
    if (keys.length === 0) {
      return undefined;
    }
    if (keys.length === 1) {
      const onlyKey = keys[0]!;
      if (excludedKeys?.has(onlyKey)) {
        return undefined;
      }
      return onlyKey;
    }

    const state = this.getOrCreateState(endpointId, now);
    const total = keys.length;
    const isStickyPrimary = ep.keySelectionMode === "sticky-primary";
    const startSlot = isStickyPrimary ? 0 : state.nextKeySlot % total;

    // 1. Scan in sticky-primary (slot 0 first) or round-robin order for a healthy key not in excludedKeys.
    for (let offset = 0; offset < total; offset += 1) {
      const idx = (startSlot + offset) % total;
      const candidateKey = keys[idx]!;
      if (excludedKeys?.has(candidateKey)) {
        continue;
      }
      const keyState = state.keyStates.get(candidateKey);
      if (!keyState || now >= keyState.cooldownUntil) {
        if (!isStickyPrimary) {
          state.nextKeySlot = (idx + 1) % total;
        }
        return candidateKey;
      }
    }

    // 2. If excludedKeys was passed (intra-request key rotation), no healthy untried key remains.
    if (excludedKeys && excludedKeys.size > 0) {
      return undefined;
    }

    // 3. All keys are cooling down on initial attempt: pick the soonest-recovering key.
    let bestIdx = startSlot;
    let bestUntil = Number.POSITIVE_INFINITY;
    for (let idx = 0; idx < total; idx += 1) {
      const k = keys[idx]!;
      const until = state.keyStates.get(k)?.cooldownUntil ?? 0;
      if (until < bestUntil) {
        bestUntil = until;
        bestIdx = idx;
      }
    }
    state.nextKeySlot = (bestIdx + 1) % total;
    return keys[bestIdx];
  }

  /** Side-effect-free preview of the next API key that `acquireApiKey` would pick. */
  peekApiKey(endpointId: string, now: number = this.clock()): string | undefined {
    const ep = this.endpoints.get(endpointId);
    if (!ep) return undefined;
    const keys = getEndpointApiKeys(ep);
    if (keys.length === 0) return undefined;
    if (keys.length === 1) return keys[0];

    const state = this.getOrCreateState(endpointId, now);
    const total = keys.length;
    const isStickyPrimary = ep.keySelectionMode === "sticky-primary";
    const startSlot = isStickyPrimary ? 0 : state.nextKeySlot % total;
    for (let offset = 0; offset < total; offset += 1) {
      const idx = (startSlot + offset) % total;
      const candidateKey = keys[idx]!;
      const keyState = state.keyStates.get(candidateKey);
      if (!keyState || now >= keyState.cooldownUntil) {
        return candidateKey;
      }
    }
    return keys[startSlot];
  }

  /** Return true when an endpoint has at least one healthy key not present in `triedKeys`. */
  hasHealthyUntriedKey(
    endpointId: string,
    triedKeys: ReadonlySet<string>,
    now: number = this.clock(),
  ): boolean {
    const ep = this.endpoints.get(endpointId);
    if (!ep || ep.enabled === false) return false;
    const keys = getEndpointApiKeys(ep);
    if (keys.length <= 1) return false;

    const state = this.getOrCreateState(endpointId, now);
    if (now < state.cooldownUntil) return false;

    for (const k of keys) {
      if (triedKeys.has(k)) continue;
      const ks = state.keyStates.get(k);
      if (!ks || now >= ks.cooldownUntil) {
        return true;
      }
    }
    return false;
  }

  /** Mark the start of an inflight request on an endpoint. */
  markRequestStart(endpointId: string, now: number = this.clock()): void {
    const state = this.getOrCreateState(endpointId, now);
    state.activeRequests += 1;
    state.totalRequests += 1;
    state.lastUsedAt = now;
  }

  /** Mark the completion (success or failure) of an inflight request on an endpoint. */
  markRequestEnd(endpointId: string): void {
    const state = this.getOrCreateState(endpointId);
    state.activeRequests = Math.max(0, state.activeRequests - 1);
  }

  /** Record a successful response on an endpoint, resetting error streaks and updating EWMA TTFT/TPS. */
  recordSuccess(
    endpointId: string,
    latencyMs: number,
    now: number = this.clock(),
    metrics?: SuccessRecordMetrics,
  ): void {
    const state = this.getOrCreateState(endpointId, now);
    const ep = this.endpoints.get(endpointId);
    const keys = ep ? getEndpointApiKeys(ep) : [];
    const alpha = 0.35;

    state.totalSuccesses += 1;
    state.errorStreak = 0;
    state.cooldownUntil = 0;
    state.quotaExhaustedUntil = 0;
    state.lastLatencyMs = Math.max(0, latencyMs);
    state.lastUsedAt = now;

    if (metrics?.apiKey && keys.length > 0) {
      const ks = state.keyStates.get(metrics.apiKey);
      if (ks) {
        ks.errorStreak = 0;
        ks.cooldownUntil = 0;
        ks.quotaExhaustedUntil = 0;
        ks.lastErrorCode = undefined;
        ks.lastErrorMessage = undefined;
      }
    } else if (keys.length <= 1) {
      state.keyStates.clear();
    }

    const sampleTtft = Math.max(0, metrics?.ttftMs ?? latencyMs);
    state.avgTtftMs =
      state.avgTtftMs === undefined
        ? sampleTtft
        : Math.round(state.avgTtftMs * (1 - alpha) + sampleTtft * alpha);

    if (
      !metrics?.isBuffered &&
      metrics?.outputTokens !== undefined &&
      metrics.outputTokens > 0
    ) {
      const rawGenWindowMs = latencyMs - sampleTtft;
      // Only update EWMA decode TPS from genuine streaming windows (avoid sub-250ms buffered spikes).
      if (rawGenWindowMs >= 250 && rawGenWindowMs >= latencyMs * 0.05) {
        const sampleTps = (metrics.outputTokens * 1000) / rawGenWindowMs;
        state.avgTps =
          state.avgTps === undefined
            ? Number(sampleTps.toFixed(1))
            : Number((state.avgTps * (1 - alpha) + sampleTps * alpha).toFixed(1));
      }
    }
  }

  /**
   * Record a failure on an endpoint (or a specific key in a multi-key pool) and
   * compute its cooldown window.
   *
   * Explicit upstream `retryAfterMs` values are honored up to 24 hours instead of
   * clamping to `maxCooldownMs` (60s), while synthetic exponential backoff still
   * caps at `maxCooldownMs`.
   */
  recordFailure(endpointId: string, input: FailureRecordInput): number {
    const now = input.now ?? this.clock();
    const state = this.getOrCreateState(endpointId, now);
    const ep = this.endpoints.get(endpointId);
    const keys = ep ? getEndpointApiKeys(ep) : [];

    state.totalFailures += 1;
    state.lastErrorCode = input.statusCode ?? input.code;
    state.lastErrorMessage = input.reason;

    const isKeyScopedMultiPool =
      keys.length > 1 && input.apiKey !== undefined && keys.includes(input.apiKey);

    let streakForBackoff: number;
    let targetKeyState: MutableKeyHealthState | undefined;
    if (isKeyScopedMultiPool && input.apiKey) {
      targetKeyState = state.keyStates.get(input.apiKey);
      if (!targetKeyState) {
        targetKeyState = {
          errorStreak: 0,
          cooldownUntil: 0,
          quotaExhaustedUntil: 0,
        };
        state.keyStates.set(input.apiKey, targetKeyState);
      }
      targetKeyState.errorStreak += 1;
      targetKeyState.lastErrorCode = input.statusCode ?? input.code;
      targetKeyState.lastErrorMessage = input.reason;
      streakForBackoff = targetKeyState.errorStreak;
    } else {
      state.errorStreak += 1;
      streakForBackoff = state.errorStreak;
    }

    let cooldownMs: number;
    if (input.retryAfterMs !== undefined && Number.isFinite(input.retryAfterMs) && input.retryAfterMs >= 0) {
      cooldownMs = Math.min(
        MAX_EXPLICIT_RETRY_AFTER_MS,
        Math.max(this.baseCooldownMs, Math.round(input.retryAfterMs)),
      );
    } else if (input.statusCode === 401 || input.statusCode === 403) {
      cooldownMs = this.authFailureCooldownMs;
    } else if (input.code === "QUOTA_EXHAUSTED" || input.statusCode === 402) {
      cooldownMs = Math.max(this.maxCooldownMs, this.authFailureCooldownMs);
    } else {
      const exp = Math.min(Math.max(0, streakForBackoff - 1), 10);
      cooldownMs = Math.min(this.maxCooldownMs, this.baseCooldownMs * 2 ** exp);
    }

    const isQuotaExhaustion = input.code === "QUOTA_EXHAUSTED" || input.statusCode === 402;

    if (targetKeyState) {
      targetKeyState.cooldownUntil = now + cooldownMs;
      if (isQuotaExhaustion) {
        targetKeyState.quotaExhaustedUntil = targetKeyState.cooldownUntil;
      }

      // Check whether at least one sibling key on this endpoint is still healthy!
      let anyHealthyKey = false;
      let earliestKeyRecovery = Number.POSITIVE_INFINITY;
      let allQuotaExhausted = true;

      for (const k of keys) {
        const ks = state.keyStates.get(k);
        const until = ks?.cooldownUntil ?? 0;
        if (now >= until) {
          anyHealthyKey = true;
          allQuotaExhausted = false;
          break;
        }
        if (until < earliestKeyRecovery) {
          earliestKeyRecovery = until;
        }
        if (!ks || ks.quotaExhaustedUntil <= now) {
          allQuotaExhausted = false;
        }
      }

      if (anyHealthyKey) {
        // Keep the endpoint healthy so traffic rotates immediately to healthy sibling keys.
        state.cooldownUntil = 0;
        state.quotaExhaustedUntil = 0;
      } else {
        state.errorStreak += 1;
        state.cooldownUntil = Number.isFinite(earliestKeyRecovery)
          ? earliestKeyRecovery
          : now + cooldownMs;
        if (allQuotaExhausted) {
          state.quotaExhaustedUntil = state.cooldownUntil;
        }
      }
    } else {
      state.cooldownUntil = now + cooldownMs;
      if (isQuotaExhaustion) {
        state.quotaExhaustedUntil = state.cooldownUntil;
      }
    }

    return cooldownMs;
  }

  /** Record live upstream 5-hour / 7-day quota utilization and reset window telemetry. */
  recordQuotaWindow(endpointId: string, quota: QuotaWindowTelemetry | undefined): void {
    if (!quota) return;
    const state = this.getOrCreateState(endpointId);
    if (quota.quota5hUsedPct !== undefined) {
      state.quota5hUsedPct = Math.max(0, Math.min(100, Math.round(quota.quota5hUsedPct)));
    }
    if (quota.quotaWeekUsedPct !== undefined) {
      state.quotaWeekUsedPct = Math.max(0, Math.min(100, Math.round(quota.quotaWeekUsedPct)));
    }
    if (quota.quotaResetAt !== undefined && quota.quotaResetAt > 0) {
      state.quotaResetAt = quota.quotaResetAt;
    }
  }

  /**
   * Reserve pre-request estimated USD spend on an endpoint before dispatching to upstream.
   * Reconcile with `reconcileBudget` once actual usage is known (or pass `0` on pre-commit failure).
   */
  reserveBudget(
    endpointId: string,
    estimatedUsd: number,
    now: number = this.clock(),
  ): number {
    const amount = roundUsd(Math.max(0, Number.isFinite(estimatedUsd) ? estimatedUsd : 0));
    if (amount <= 0) {
      return 0;
    }
    const state = this.getOrCreateState(endpointId, now);
    this.rolloverBudgetWindows(state, now);
    state.reservedSpendUsd = roundUsd(state.reservedSpendUsd + amount);
    return amount;
  }

  /**
   * Release a pre-request reservation and commit actual USD cost to daily & monthly spend counters.
   */
  reconcileBudget(
    endpointId: string,
    reservedUsd: number,
    actualCostUsd: number,
    now: number = this.clock(),
  ): void {
    const state = this.getOrCreateState(endpointId, now);
    this.rolloverBudgetWindows(state, now);
    const cleanReserved = roundUsd(Math.max(0, Number.isFinite(reservedUsd) ? reservedUsd : 0));
    const cleanActual = roundUsd(Math.max(0, Number.isFinite(actualCostUsd) ? actualCostUsd : 0));

    state.reservedSpendUsd = roundUsd(Math.max(0, state.reservedSpendUsd - cleanReserved));
    if (cleanActual > 0) {
      state.dailySpendUsd = roundUsd(state.dailySpendUsd + cleanActual);
      state.monthlySpendUsd = roundUsd(state.monthlySpendUsd + cleanActual);
    }
  }

  /** Directly record actual USD spend against an endpoint's daily & monthly budgets. */
  recordSpend(endpointId: string, costUsd: number, now: number = this.clock()): void {
    this.reconcileBudget(endpointId, 0, costUsd, now);
  }

  /** Inspect current UTC daily, monthly, and in-flight reserved USD spend for an endpoint. */
  getSpend(
    endpointId: string,
    now: number = this.clock(),
  ): {
    readonly dailySpendUsd: number;
    readonly monthlySpendUsd: number;
    readonly reservedSpendUsd: number;
  } {
    const state = this.getOrCreateState(endpointId, now);
    this.rolloverBudgetWindows(state, now);
    return {
      dailySpendUsd: state.dailySpendUsd,
      monthlySpendUsd: state.monthlySpendUsd,
      reservedSpendUsd: state.reservedSpendUsd,
    };
  }

  /** Reset tracked spend counters for one endpoint or all endpoints. */
  resetSpend(endpointId?: string, now: number = this.clock()): void {
    const day = utcDayKey(now);
    const month = utcMonthKey(now);
    const resetOne = (state: MutableEndpointState): void => {
      state.dailySpendUsd = 0;
      state.dailySpendDayKey = day;
      state.monthlySpendUsd = 0;
      state.monthlySpendMonthKey = month;
      state.reservedSpendUsd = 0;
    };

    if (endpointId !== undefined) {
      const state = this.states.get(endpointId);
      if (state) resetOne(state);
      return;
    }
    for (const state of this.states.values()) {
      resetOne(state);
    }
  }

  /**
   * Return human-readable budget exhaustion reason when an endpoint's daily or
   * monthly USD cap would be exceeded, or `undefined` if within budget.
   */
  describeBudgetExhaustion(
    endpointId: string,
    estimatedAdditionalUsd = 0,
    now: number = this.clock(),
  ): string | undefined {
    const ep = this.endpoints.get(endpointId);
    if (!ep) return undefined;
    if (ep.dailyBudgetUsd === undefined && ep.monthlyBudgetUsd === undefined) {
      return undefined;
    }

    const state = this.getOrCreateState(endpointId, now);
    this.rolloverBudgetWindows(state, now);
    const add = Math.max(0, Number.isFinite(estimatedAdditionalUsd) ? estimatedAdditionalUsd : 0);
    const effectiveDaily = state.dailySpendUsd + state.reservedSpendUsd;
    const effectiveMonthly = state.monthlySpendUsd + state.reservedSpendUsd;

    if (ep.dailyBudgetUsd !== undefined) {
      if (
        ep.dailyBudgetUsd <= 0 ||
        effectiveDaily >= ep.dailyBudgetUsd ||
        (add > 0 && effectiveDaily + add > ep.dailyBudgetUsd)
      ) {
        return `daily budget exhausted ($${effectiveDaily.toFixed(4)} + $${add.toFixed(4)} / $${ep.dailyBudgetUsd.toFixed(4)})`;
      }
    }

    if (ep.monthlyBudgetUsd !== undefined) {
      if (
        ep.monthlyBudgetUsd <= 0 ||
        effectiveMonthly >= ep.monthlyBudgetUsd ||
        (add > 0 && effectiveMonthly + add > ep.monthlyBudgetUsd)
      ) {
        return `monthly budget exhausted ($${effectiveMonthly.toFixed(4)} + $${add.toFixed(4)} / $${ep.monthlyBudgetUsd.toFixed(4)})`;
      }
    }

    return undefined;
  }

  /** Check whether an endpoint's daily or monthly USD budget cap is exhausted. */
  isBudgetExhausted(
    endpointId: string,
    estimatedAdditionalUsd = 0,
    now: number = this.clock(),
  ): boolean {
    return this.describeBudgetExhaustion(endpointId, estimatedAdditionalUsd, now) !== undefined;
  }

  /** Bind a session/cache key to a healthy endpoint to preserve KV prompt-cache warmth across turns. */
  recordSessionAffinity(
    sessionKey: string,
    endpointId: string,
    ttlMs = 300_000,
    now: number = this.clock(),
  ): void {
    const clean = sessionKey.trim();
    if (!clean || ttlMs <= 0) return;
    if (this.sessionAffinity.size > 512) {
      for (const [k, v] of this.sessionAffinity.entries()) {
        if (now >= v.expiresAt) this.sessionAffinity.delete(k);
      }
    }
    this.sessionAffinity.set(clean, {
      endpointId,
      expiresAt: now + ttlMs,
    });
  }

  /** Resolve sticky endpoint id for a session/cache key if unexpired and currently healthy. */
  getSessionAffinity(sessionKey: string, now: number = this.clock()): string | undefined {
    const clean = sessionKey.trim();
    if (!clean) return undefined;
    const hit = this.sessionAffinity.get(clean);
    if (!hit) return undefined;
    if (now >= hit.expiresAt) {
      this.sessionAffinity.delete(clean);
      return undefined;
    }
    return this.isHealthy(hit.endpointId, now) ? hit.endpointId : undefined;
  }

  /**
   * 1-click cooldown reset: clears endpoint-level and all per-key cooldown windows
   * and error streaks while preserving EWMA latency and spend telemetry.
   */
  clearCooldown(endpointId: string): void {
    const state = this.states.get(endpointId);
    if (!state) {
      return;
    }
    state.errorStreak = 0;
    state.cooldownUntil = 0;
    state.quotaExhaustedUntil = 0;
    for (const ks of state.keyStates.values()) {
      ks.errorStreak = 0;
      ks.cooldownUntil = 0;
      ks.quotaExhaustedUntil = 0;
    }
  }

  /** Manually reset health, cooldown, per-key cooldowns, and last error state for an endpoint. */
  resetHealth(endpointId: string): void {
    const state = this.states.get(endpointId);
    if (!state) {
      return;
    }
    this.clearCooldown(endpointId);
    state.lastErrorCode = undefined;
    state.lastErrorMessage = undefined;
    for (const ks of state.keyStates.values()) {
      ks.lastErrorCode = undefined;
      ks.lastErrorMessage = undefined;
    }
  }

  /**
   * Clear transient `errorStreak` and `cooldownUntil` windows across the pool
   * (preserving hard auth failures such as HTTP 401 / 403) so aborting a retry
   * storm does not leave endpoints poisoned when the user immediately continues.
   */
  resetTransientCooldowns(): number {
    const isHardAuthFailure = (code: number | string | undefined): boolean =>
      code === 401 || code === 403 || code === "AUTH_ERROR";

    let cleared = 0;
    for (const state of this.states.values()) {
      const endpointHardAuth = isHardAuthFailure(state.lastErrorCode);
      let clearedAnyKey = false;
      for (const ks of state.keyStates.values()) {
        if (isHardAuthFailure(ks.lastErrorCode)) continue;
        if (ks.errorStreak > 0 || ks.cooldownUntil > 0) {
          ks.errorStreak = 0;
          ks.cooldownUntil = 0;
          clearedAnyKey = true;
        }
      }
      if (!endpointHardAuth) {
        if (state.errorStreak > 0 || state.cooldownUntil > 0 || clearedAnyKey) {
          state.errorStreak = 0;
          state.cooldownUntil = 0;
          cleared += 1;
        }
      } else if (clearedAnyKey) {
        // A multi-key endpoint had at least one non-auth key cleared, so clear the aggregate gate.
        state.errorStreak = 0;
        state.cooldownUntil = 0;
        cleared += 1;
      }
    }
    return cleared;
  }

  /**
   * Export a JSON-serializable runtime health, EWMA latency, cooldown, and spend
   * snapshot suitable for desktop persistence across restarts (never exposes raw API keys).
   */
  exportHealthSnapshot(now: number = this.clock()): PoolHealthSnapshot {
    const endpointsRecord: Record<string, PersistedEndpointHealthState> = {};

    for (const [endpointId, ep] of this.endpoints.entries()) {
      const state = this.getOrCreateState(endpointId, now);
      this.rolloverBudgetWindows(state, now);

      const keys = getEndpointApiKeys(ep);
      const keyStatesByIndex: Record<string, PersistedKeyHealthState> = {};
      for (let idx = 0; idx < keys.length; idx += 1) {
        const ks = state.keyStates.get(keys[idx]!);
        if (ks && (ks.cooldownUntil > now || ks.errorStreak > 0)) {
          keyStatesByIndex[String(idx)] = {
            cooldownUntil: ks.cooldownUntil > now ? ks.cooldownUntil : 0,
            ...(ks.quotaExhaustedUntil > now
              ? { quotaExhaustedUntil: ks.quotaExhaustedUntil }
              : {}),
            ...(ks.errorStreak > 0 ? { errorStreak: ks.errorStreak } : {}),
          };
        }
      }

      endpointsRecord[endpointId] = {
        endpointId,
        totalRequests: state.totalRequests,
        totalSuccesses: state.totalSuccesses,
        totalFailures: state.totalFailures,
        errorStreak: state.errorStreak,
        cooldownUntil: state.cooldownUntil > now ? state.cooldownUntil : 0,
        ...(state.quotaExhaustedUntil > now
          ? { quotaExhaustedUntil: state.quotaExhaustedUntil }
          : {}),
        ...(state.quota5hUsedPct !== undefined ? { quota5hUsedPct: state.quota5hUsedPct } : {}),
        ...(state.quotaWeekUsedPct !== undefined
          ? { quotaWeekUsedPct: state.quotaWeekUsedPct }
          : {}),
        ...(state.quotaResetAt !== undefined ? { quotaResetAt: state.quotaResetAt } : {}),
        ...(state.avgTtftMs !== undefined ? { avgTtftMs: state.avgTtftMs } : {}),
        ...(state.avgTps !== undefined ? { avgTps: state.avgTps } : {}),
        ...(state.lastErrorCode !== undefined ? { lastErrorCode: state.lastErrorCode } : {}),
        ...(state.lastErrorMessage !== undefined
          ? { lastErrorMessage: state.lastErrorMessage }
          : {}),
        ...(state.lastLatencyMs !== undefined ? { lastLatencyMs: state.lastLatencyMs } : {}),
        lastUsedAt: state.lastUsedAt,
        dailySpendUsd: state.dailySpendUsd,
        dailySpendDayKey: state.dailySpendDayKey,
        monthlySpendUsd: state.monthlySpendUsd,
        monthlySpendMonthKey: state.monthlySpendMonthKey,
        ...(Object.keys(keyStatesByIndex).length > 0 ? { keyStatesByIndex } : {}),
      };
    }

    return {
      version: 1,
      exportedAt: now,
      endpoints: endpointsRecord,
    };
  }

  /**
   * Hydrate endpoint cooldowns, EWMA latency/TPS, quota windows, per-key cooldowns,
   * and UTC daily/monthly spend from a previously exported health snapshot.
   */
  importHealthSnapshot(
    snapshot:
      | PoolHealthSnapshot
      | readonly PersistedEndpointHealthState[]
      | Readonly<Record<string, PersistedEndpointHealthState>>,
    now: number = this.clock(),
  ): void {
    if (!snapshot || typeof snapshot !== "object") {
      return;
    }

    let entries: PersistedEndpointHealthState[] = [];
    if (Array.isArray(snapshot)) {
      entries = [...snapshot];
    } else if (
      "version" in snapshot &&
      typeof (snapshot as PoolHealthSnapshot).endpoints === "object" &&
      (snapshot as PoolHealthSnapshot).endpoints !== null
    ) {
      entries = Object.values((snapshot as PoolHealthSnapshot).endpoints);
    } else {
      entries = Object.values(
        snapshot as Readonly<Record<string, PersistedEndpointHealthState>>,
      );
    }

    for (const item of entries) {
      if (!item || typeof item.endpointId !== "string" || !item.endpointId) {
        continue;
      }
      const state = this.getOrCreateState(item.endpointId, now);
      if (typeof item.totalRequests === "number" && item.totalRequests >= 0) {
        state.totalRequests = Math.floor(item.totalRequests);
      }
      if (typeof item.totalSuccesses === "number" && item.totalSuccesses >= 0) {
        state.totalSuccesses = Math.floor(item.totalSuccesses);
      }
      if (typeof item.totalFailures === "number" && item.totalFailures >= 0) {
        state.totalFailures = Math.floor(item.totalFailures);
      }
      if (typeof item.errorStreak === "number" && item.errorStreak >= 0) {
        state.errorStreak = Math.floor(item.errorStreak);
      }
      if (typeof item.cooldownUntil === "number") {
        state.cooldownUntil = item.cooldownUntil > now ? item.cooldownUntil : 0;
        if (state.cooldownUntil === 0) {
          state.errorStreak = 0;
        }
      }
      if (typeof item.quotaExhaustedUntil === "number") {
        state.quotaExhaustedUntil =
          item.quotaExhaustedUntil > now ? item.quotaExhaustedUntil : 0;
      }
      if (typeof item.quota5hUsedPct === "number") {
        state.quota5hUsedPct = Math.max(0, Math.min(100, Math.round(item.quota5hUsedPct)));
      }
      if (typeof item.quotaWeekUsedPct === "number") {
        state.quotaWeekUsedPct = Math.max(0, Math.min(100, Math.round(item.quotaWeekUsedPct)));
      }
      if (typeof item.quotaResetAt === "number" && item.quotaResetAt > 0) {
        state.quotaResetAt = item.quotaResetAt;
      }
      if (typeof item.avgTtftMs === "number" && item.avgTtftMs >= 0) {
        state.avgTtftMs = item.avgTtftMs;
      }
      if (typeof item.avgTps === "number" && item.avgTps >= 0) {
        state.avgTps = item.avgTps;
      }
      if (item.lastErrorCode !== undefined) {
        state.lastErrorCode = item.lastErrorCode;
      }
      if (typeof item.lastErrorMessage === "string") {
        state.lastErrorMessage = item.lastErrorMessage;
      }
      if (typeof item.lastLatencyMs === "number" && item.lastLatencyMs >= 0) {
        state.lastLatencyMs = item.lastLatencyMs;
      }
      if (typeof item.lastUsedAt === "number" && item.lastUsedAt >= 0) {
        state.lastUsedAt = item.lastUsedAt;
      }

      const curDay = utcDayKey(now);
      if (
        typeof item.dailySpendUsd === "number" &&
        item.dailySpendUsd >= 0 &&
        (item.dailySpendDayKey === undefined || item.dailySpendDayKey === curDay)
      ) {
        state.dailySpendUsd = roundUsd(item.dailySpendUsd);
        state.dailySpendDayKey = curDay;
      } else {
        state.dailySpendUsd = 0;
        state.dailySpendDayKey = curDay;
      }

      const curMonth = utcMonthKey(now);
      if (
        typeof item.monthlySpendUsd === "number" &&
        item.monthlySpendUsd >= 0 &&
        (item.monthlySpendMonthKey === undefined || item.monthlySpendMonthKey === curMonth)
      ) {
        state.monthlySpendUsd = roundUsd(item.monthlySpendUsd);
        state.monthlySpendMonthKey = curMonth;
      } else {
        state.monthlySpendUsd = 0;
        state.monthlySpendMonthKey = curMonth;
      }

      const ep = this.endpoints.get(item.endpointId);
      if (ep && item.keyStatesByIndex) {
        const keys = getEndpointApiKeys(ep);
        for (const [idxStr, persistedKs] of Object.entries(item.keyStatesByIndex)) {
          const idx = Number.parseInt(idxStr, 10);
          if (!Number.isInteger(idx) || idx < 0 || idx >= keys.length) continue;
          const rawKey = keys[idx]!;
          const until = persistedKs.cooldownUntil > now ? persistedKs.cooldownUntil : 0;
          const qUntil =
            persistedKs.quotaExhaustedUntil && persistedKs.quotaExhaustedUntil > now
              ? persistedKs.quotaExhaustedUntil
              : 0;
          const streak = until > 0 ? Math.max(1, persistedKs.errorStreak ?? 1) : 0;
          if (until > 0 || streak > 0) {
            state.keyStates.set(rawKey, {
              cooldownUntil: until,
              quotaExhaustedUntil: qUntil,
              errorStreak: streak,
            });
          }
        }
      }
    }
  }

  /** Return a read-only runtime health snapshot for a single endpoint. */
  getHealth(endpointId: string, now: number = this.clock()): EndpointHealthSnapshot | undefined {
    const ep = this.endpoints.get(endpointId);
    if (!ep) {
      return undefined;
    }
    const state = this.getOrCreateState(endpointId, now);
    this.rolloverBudgetWindows(state, now);

    const keys = getEndpointApiKeys(ep);
    let healthyKeyCount = 0;
    for (const k of keys) {
      const ks = state.keyStates.get(k);
      if (!ks || now >= ks.cooldownUntil) {
        healthyKeyCount += 1;
      }
    }

    const effectiveCooldown = this.effectiveCooldownUntil(ep, now);
    let status: EndpointHealthStatus;
    if (ep.enabled === false) {
      status = "disabled";
    } else if (now < effectiveCooldown) {
      status = "cooldown";
    } else {
      status = "healthy";
    }

    const budgetExhausted = this.isBudgetExhausted(endpointId, 0, now);

    return {
      endpointId,
      status,
      activeRequests: state.activeRequests,
      totalRequests: state.totalRequests,
      totalSuccesses: state.totalSuccesses,
      totalFailures: state.totalFailures,
      errorStreak: state.errorStreak,
      cooldownUntil: effectiveCooldown,
      cooldownRemainingMs: status === "cooldown" ? Math.max(0, effectiveCooldown - now) : 0,
      ...(state.quotaExhaustedUntil > now
        ? { quotaExhaustedUntil: state.quotaExhaustedUntil }
        : {}),
      ...(state.quota5hUsedPct !== undefined ? { quota5hUsedPct: state.quota5hUsedPct } : {}),
      ...(state.quotaWeekUsedPct !== undefined
        ? { quotaWeekUsedPct: state.quotaWeekUsedPct }
        : {}),
      ...(state.quotaResetAt !== undefined ? { quotaResetAt: state.quotaResetAt } : {}),
      ...(state.avgTtftMs !== undefined ? { avgTtftMs: state.avgTtftMs } : {}),
      ...(state.avgTps !== undefined ? { avgTps: state.avgTps } : {}),
      ...(state.dailySpendUsd > 0 || ep.dailyBudgetUsd !== undefined
        ? { dailySpendUsd: state.dailySpendUsd }
        : {}),
      ...(state.monthlySpendUsd > 0 || ep.monthlyBudgetUsd !== undefined
        ? { monthlySpendUsd: state.monthlySpendUsd }
        : {}),
      ...(state.reservedSpendUsd > 0 ? { reservedSpendUsd: state.reservedSpendUsd } : {}),
      ...(ep.dailyBudgetUsd !== undefined || ep.monthlyBudgetUsd !== undefined
        ? { budgetExhausted }
        : {}),
      ...(keys.length > 0
        ? { healthyKeyCount: status === "cooldown" ? 0 : healthyKeyCount, totalKeyCount: keys.length }
        : {}),
      ...(state.lastErrorCode !== undefined ? { lastErrorCode: state.lastErrorCode } : {}),
      ...(state.lastErrorMessage !== undefined ? { lastErrorMessage: state.lastErrorMessage } : {}),
      ...(state.lastLatencyMs !== undefined ? { lastLatencyMs: state.lastLatencyMs } : {}),
      lastUsedAt: state.lastUsedAt,
    };
  }

  /** Return health snapshots for all endpoints in the pool. */
  getAllHealth(now: number = this.clock()): readonly EndpointHealthSnapshot[] {
    const snapshots: EndpointHealthSnapshot[] = [];
    for (const id of this.endpoints.keys()) {
      const snap = this.getHealth(id, now);
      if (snap) {
        snapshots.push(snap);
      }
    }
    return snapshots;
  }

  /** Current wall-clock timestamp according to the pool's clock. */
  now(): number {
    return this.clock();
  }

  private effectiveCooldownUntil(ep: ModelEndpoint, now: number): number {
    const state = this.getOrCreateState(ep.id, now);
    if (now < state.cooldownUntil) {
      return state.cooldownUntil;
    }
    const keys = getEndpointApiKeys(ep);
    if (keys.length <= 1) {
      return state.cooldownUntil;
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const k of keys) {
      const ks = state.keyStates.get(k);
      const until = ks?.cooldownUntil ?? 0;
      if (now >= until) {
        // At least one key is healthy, so the endpoint as a whole is not cooling down.
        return 0;
      }
      if (until < earliest) {
        earliest = until;
      }
    }
    return Number.isFinite(earliest) ? earliest : 0;
  }

  private isEndpointCoolingDown(ep: ModelEndpoint, now: number): boolean {
    return now < this.effectiveCooldownUntil(ep, now);
  }

  private rolloverBudgetWindows(state: MutableEndpointState, now: number): void {
    const curDay = utcDayKey(now);
    if (state.dailySpendDayKey !== curDay) {
      state.dailySpendUsd = 0;
      state.dailySpendDayKey = curDay;
    }
    const curMonth = utcMonthKey(now);
    if (state.monthlySpendMonthKey !== curMonth) {
      state.monthlySpendUsd = 0;
      state.monthlySpendMonthKey = curMonth;
    }
  }

  /**
   * Acquire an abort-aware per-endpoint concurrency / RPM pacing slot before
   * dispatching an upstream HTTP request. Returns a release callback, or `null`
   * when aborted while waiting. Zero overhead when no limits are configured.
   */
  async acquireDispatchSlot(
    endpointId: string,
    signal?: AbortSignal,
  ): Promise<(() => void) | null> {
    const ep = this.endpoints.get(endpointId);
    const maxConcurrency =
      ep?.maxConcurrency !== undefined && ep.maxConcurrency > 0
        ? Math.floor(ep.maxConcurrency)
        : 0;
    const rpmLimit =
      ep?.requestsPerMinute !== undefined && ep.requestsPerMinute > 0
        ? Math.floor(ep.requestsPerMinute)
        : 0;
    const minIntervalMs =
      ep?.minIntervalMs !== undefined && ep.minIntervalMs > 0
        ? Math.floor(ep.minIntervalMs)
        : rpmLimit > 0
          ? Math.ceil(60_000 / rpmLimit)
          : 0;

    if (maxConcurrency === 0 && rpmLimit === 0 && minIntervalMs === 0) {
      return () => undefined;
    }

    const state = this.getOrCreateState(endpointId);
    const waitAbortable = (ms: number): Promise<boolean> => {
      if (ms <= 0) return Promise.resolve(!signal?.aborted);
      if (signal?.aborted) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const onAbort = (): void => {
          clearTimeout(timer);
          resolve(false);
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve(true);
        }, Math.min(ms, 2_147_483_647)); // Longer delays overflow to 1 ms in Node.
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    };

    while (true) {
      if (signal?.aborted) return null;

      if (maxConcurrency > 0 && state.dispatchInflight >= maxConcurrency) {
        const gotSlot = await new Promise<boolean>((resolve) => {
          const wake = (): void => {
            signal?.removeEventListener("abort", onAbort);
            resolve(true);
          };
          const onAbort = (): void => {
            const idx = state.dispatchWaiters.indexOf(wake);
            if (idx >= 0) state.dispatchWaiters.splice(idx, 1);
            resolve(false);
          };
          state.dispatchWaiters.push(wake);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
        if (!gotSlot) return null;
        continue;
      }

      const now = this.clock();
      const times = state.recentDispatchTimes;
      const cutoff = now - 60_000;
      // Spacing can outlast the rolling minute. Keep the last start until we dispatch.
      const lastAt = times.at(-1);
      let delayMs = lastAt !== undefined && minIntervalMs > 0 ? lastAt + minIntervalMs - now : 0;
      // For a limit of N, the Nth most recent start must expire before we can
      // dispatch again, even if the endpoint's limit was just lowered.
      const quotaStart = rpmLimit > 0 ? times.at(-rpmLimit) : undefined;
      if (quotaStart !== undefined && quotaStart > cutoff) {
        delayMs = Math.max(delayMs, quotaStart + 60_000 - now + 15);
      }

      if (delayMs > 0) {
        const ok = await waitAbortable(delayMs);
        if (!ok) return null;
        continue;
      }

      state.dispatchInflight += 1;
      if (rpmLimit > 0 || minIntervalMs > 0) {
        // Preserve the last minute if RPM is enabled later. Reclaim expired
        // starts in batches so a busy endpoint need not shift the array per grant.
        const midpoint = times[Math.floor(times.length / 2)];
        if (midpoint !== undefined && midpoint <= cutoff) {
          state.recentDispatchTimes = times.filter((at) => at > cutoff);
        }
        state.recentDispatchTimes.push(now);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        state.dispatchInflight = Math.max(0, state.dispatchInflight - 1);
        const nextWaiter = state.dispatchWaiters.shift();
        if (nextWaiter) nextWaiter();
      };
    }
  }

  private getOrCreateState(endpointId: string, now: number = this.clock()): MutableEndpointState {
    let state = this.states.get(endpointId);
    if (!state) {
      state = {
        activeRequests: 0,
        dispatchInflight: 0,
        dispatchWaiters: [],
        recentDispatchTimes: [],
        totalRequests: 0,
        totalSuccesses: 0,
        totalFailures: 0,
        errorStreak: 0,
        cooldownUntil: 0,
        quotaExhaustedUntil: 0,
        lastUsedAt: 0,
        nextKeySlot: 0,
        keyStates: new Map(),
        dailySpendUsd: 0,
        dailySpendDayKey: utcDayKey(now),
        monthlySpendUsd: 0,
        monthlySpendMonthKey: utcMonthKey(now),
        reservedSpendUsd: 0,
      };
      this.states.set(endpointId, state);
    }
    return state;
  }
}
