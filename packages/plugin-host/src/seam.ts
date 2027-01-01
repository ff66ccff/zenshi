/**
 * Micro-Seam Registry & Reactive Coeffects Dependency Graph.
 *
 * Implements:
 * - Definition (`SeamToken<T>`) / Provider / Consumer tri-separation.
 * - Reactive dependency cascade: when Provider A is hot-swapped or disposed, dependent
 *   Consumers B -> C automatically suspend in strict reverse dependency order (C -> B)
 *   before A tears down, and re-activate in forward order (B -> C) when the replacement
 *   Provider mounts.
 * - Cycle detection across nested consume -> provide chains.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import {
  isDisposable,
  isSeamToken,
  type Disposable,
  type SeamConsumerHandler,
  type SeamToken,
} from "@zenshi/plugin-sdk";
import { HostEffectScope } from "./effects.js";

export class SeamAlreadyProvidedError extends Error {
  readonly code = "SEAM_ALREADY_PROVIDED" as const;
  readonly seamId: string;

  constructor(seamId: string) {
    super(`Seam "${seamId}" already has an active provider.`);
    this.name = "SeamAlreadyProvidedError";
    this.seamId = seamId;
  }
}

export class SeamCycleError extends Error {
  readonly code = "SEAM_CYCLE_DETECTED" as const;
  readonly cycle: readonly string[];

  constructor(cycle: readonly string[]) {
    super(`Circular seam dependency detected: ${cycle.join(" -> ")}`);
    this.name = "SeamCycleError";
    this.cycle = cycle;
  }
}

export interface SeamRegistryOptions {
  readonly onConsumerError?: (pluginId: string, seamId: string, error: unknown) => void;
}

interface ProviderRecord {
  readonly seamId: string;
  readonly token: SeamToken<unknown>;
  impl: unknown;
  ownerScope: HostEffectScope;
  readonly ownerPluginId: string;
  readonly preDisposeHandle: Disposable;
  active: boolean;
}

interface ConsumerActivation {
  readonly subscription: ConsumerSubscription;
  readonly scope: HostEffectScope;
  readonly providedSeams: Set<string>;
  readonly consumedChain: readonly string[];
  suspended: boolean;
}

interface ConsumerSubscription {
  readonly id: number;
  readonly seamId: string;
  readonly pluginId: string;
  readonly ownerScope: HostEffectScope;
  readonly handler: SeamConsumerHandler<unknown>;
  activation: ConsumerActivation | null;
  active: boolean;
}

function registrationScope(
  operation: "provide" | "consume",
  seamId: string,
  fallback: HostEffectScope,
  consumer: ConsumerActivation | undefined,
): HostEffectScope {
  if (consumer?.consumedChain.includes(seamId)) {
    throw new SeamCycleError([...consumer.consumedChain, seamId]);
  }

  // Async continuations retain their activation even after withdrawal. Never
  // promote a stale registration to the longer-lived plugin scope.
  const owner = consumer?.scope ?? fallback;
  if (consumer?.suspended || owner.invalidated || fallback.invalidated) {
    throw new Error(`Cannot ${operation} seam "${seamId}" on an invalidated or disposed scope.`);
  }
  return owner;
}

export interface SeamGraphEdge {
  readonly seamId: string;
  readonly providerPluginId: string;
  readonly consumerPluginId: string;
}

/**
 * Reactive seam dependency engine tracking live providers, consumer subscriptions,
 * active consumer scopes, and reverse-topological suspension cascades.
 */
export class SeamRegistry {
  private readonly providers = new Map<string, ProviderRecord>();
  private readonly subscriptions = new Map<string, ConsumerSubscription[]>();
  private readonly ownedSeamsByScope = new Map<HostEffectScope, Set<string>>();
  private readonly activationContext = new AsyncLocalStorage<ConsumerActivation>();
  private readonly pendingWork = new Set<Promise<void>>();
  private readonly onConsumerError?: (pluginId: string, seamId: string, error: unknown) => void;
  private nextSubscriptionId = 1;

  constructor(options: SeamRegistryOptions = {}) {
    if (options.onConsumerError) {
      this.onConsumerError = options.onConsumerError;
    }
  }

  get size(): number {
    return this.providers.size;
  }

  get subscriptionCount(): number {
    let count = 0;
    for (const list of this.subscriptions.values()) {
      count += list.length;
    }
    return count;
  }

  has<T>(seam: SeamToken<T>): boolean {
    return this.providers.has(seam.id);
  }

  get<T>(seam: SeamToken<T>): T | undefined {
    const record = this.providers.get(seam.id);
    return record ? (record.impl as T) : undefined;
  }

  listSeamIds(): readonly string[] {
    return Array.from(this.providers.keys());
  }

  getDependencyEdges(): readonly SeamGraphEdge[] {
    const edges: SeamGraphEdge[] = [];
    for (const [seamId, provider] of this.providers.entries()) {
      const subs = this.subscriptions.get(seamId) ?? [];
      for (const sub of subs) {
        if (sub.active) {
          edges.push({
            seamId,
            providerPluginId: provider.ownerPluginId,
            consumerPluginId: sub.pluginId,
          });
        }
      }
    }
    return edges;
  }

  /**
   * Wait until all currently triggered reactive consumer activations have settled.
   */
  async whenIdle(): Promise<void> {
    while (this.pendingWork.size > 0) {
      const batch = Array.from(this.pendingWork);
      await Promise.allSettled(batch);
    }
  }

  /**
   * Register a provider implementation for a SeamToken within `ownerScope`.
   * If called inside an active `consume()` callback (sync or async), automatically binds
   * ownership to that consumer activation's scope so upstream withdrawal cascades cleanly.
   */
  provide<T>(
    seam: SeamToken<T>,
    impl: T,
    fallbackOwnerScope: HostEffectScope,
    ownerPluginId: string,
  ): Disposable {
    if (!isSeamToken(seam)) {
      throw new TypeError("provide() requires a valid SeamToken created with defineSeam().");
    }

    const activeConsumer = this.activationContext.getStore();
    const ownerScope = registrationScope("provide", seam.id, fallbackOwnerScope, activeConsumer);

    if (this.providers.has(seam.id)) {
      throw new SeamAlreadyProvidedError(seam.id);
    }

    // Ensure downstream consumers of this seam suspend BEFORE ownerScope's own disposers run!
    const preDisposeHandle = ownerScope.addPreDisposeHook(async () => {
      await this.withdrawProvider(seam.id, record);
    });

    const record: ProviderRecord = {
      seamId: seam.id,
      token: seam as SeamToken<unknown>,
      impl,
      ownerScope,
      ownerPluginId,
      preDisposeHandle,
      active: true,
    };

    this.providers.set(seam.id, record);

    let scopeSet = this.ownedSeamsByScope.get(ownerScope);
    if (!scopeSet) {
      scopeSet = new Set();
      this.ownedSeamsByScope.set(ownerScope, scopeSet);
    }
    scopeSet.add(seam.id);

    activeConsumer?.providedSeams.add(seam.id);

    // Trigger all existing subscriptions for this seam in registration order.
    const subs = this.subscriptions.get(seam.id);
    if (subs && subs.length > 0) {
      for (const sub of [...subs]) {
        if (sub.active) {
          this.scheduleActivation(sub, impl, seam.id);
        }
      }
    }

    const disposer = ownerScope.onDispose(async () => {
      await this.withdrawProvider(seam.id, record);
    });

    return {
      dispose: async (): Promise<void> => {
        await disposer.dispose();
      },
    };
  }

  /**
   * Atomically hot-swap an existing seam provider:
   * 1. Cascades suspension to all transitive downstream consumers in reverse order (C -> B).
   * 2. Replaces the stored implementation for `seam`.
   * 3. Re-activates consumers in forward dependency order (B -> C) and waits until settled.
   */
  async replaceProvider<T>(seam: SeamToken<T>, nextImpl: T): Promise<void> {
    const existing = this.providers.get(seam.id);
    if (!existing || !existing.active) {
      throw new Error(`Cannot replace provider for seam "${seam.id}": no active provider exists.`);
    }

    // Suspend all downstream activations in reverse dependency order without removing subscriptions.
    await this.suspendConsumersOfSeam(seam.id);

    if (!existing.active || this.providers.get(seam.id) !== existing) {
      return;
    }

    existing.impl = nextImpl;

    const subs = this.subscriptions.get(seam.id);
    if (subs && subs.length > 0) {
      for (const sub of [...subs]) {
        if (sub.active) {
          this.scheduleActivation(sub, nextImpl, seam.id);
        }
      }
    }

    await this.whenIdle();
  }

  /**
   * Subscribe a consumer to `seam`. Immediately activates if a provider is already live;
   * automatically suspends and re-activates whenever the provider is withdrawn or hot-swapped.
   * Nested subscriptions live only for the activation that registered them.
   */
  consume<T>(
    seam: SeamToken<T>,
    handler: SeamConsumerHandler<T>,
    fallbackOwnerScope: HostEffectScope,
    pluginId: string,
  ): Disposable {
    if (!isSeamToken(seam)) {
      throw new TypeError("consume() requires a valid SeamToken created with defineSeam().");
    }
    const ownerScope = registrationScope(
      "consume",
      seam.id,
      fallbackOwnerScope,
      this.activationContext.getStore(),
    );

    const sub: ConsumerSubscription = {
      id: this.nextSubscriptionId++,
      seamId: seam.id,
      pluginId,
      ownerScope,
      handler: handler as SeamConsumerHandler<unknown>,
      activation: null,
      active: true,
    };

    let list = this.subscriptions.get(seam.id);
    if (!list) {
      list = [];
      this.subscriptions.set(seam.id, list);
    }
    list.push(sub);

    // Ensure downstream seams provided by this consumer's activation suspend BEFORE ownerScope cleanup.
    const preDispose = ownerScope.addPreDisposeHook(async () => {
      await this.unsubscribe(sub);
    });

    const disposer = ownerScope.onDispose(async () => {
      preDispose.dispose();
      await this.unsubscribe(sub);
    });

    const liveProvider = this.providers.get(seam.id);
    if (liveProvider && liveProvider.active) {
      this.scheduleActivation(sub, liveProvider.impl, seam.id);
    }

    return {
      dispose: async (): Promise<void> => {
        await disposer.dispose();
      },
    };
  }

  private scheduleActivation(sub: ConsumerSubscription, impl: unknown, seamId: string): void {
    const parentActivation = this.activationContext.getStore();
    const chain = parentActivation ? [...parentActivation.consumedChain, seamId] : [seamId];

    const work = this.runActivation(sub, impl, chain);
    this.pendingWork.add(work);
    // Match whenIdle's all-settled semantics. A detached finally() would
    // create a second, unhandled rejection when the activation fails.
    const removePending = (): void => {
      this.pendingWork.delete(work);
    };
    void work.then(removePending, removePending);
  }

  private async runActivation(
    sub: ConsumerSubscription,
    impl: unknown,
    chain: readonly string[],
  ): Promise<void> {
    if (!sub.active || sub.ownerScope.invalidated || sub.ownerScope.disposed) {
      return;
    }

    if (sub.activation) {
      await this.suspendActivation(sub.activation);
      sub.activation = null;
    }

    const actScope = new HostEffectScope({
      label: `consumer:${sub.pluginId}:${sub.seamId}`,
      ...(this.onConsumerError
        ? {
            onError: (err: unknown) => {
              this.onConsumerError?.(sub.pluginId, sub.seamId, err);
            },
          }
        : {}),
    });

    const activation: ConsumerActivation = {
      subscription: sub,
      scope: actScope,
      providedSeams: new Set<string>(),
      consumedChain: chain,
      suspended: false,
    };
    sub.activation = activation;

    try {
      const result = await this.activationContext.run(activation, () =>
        sub.handler(impl, actScope),
      );

      // Guard against race where the provider withdrew while handler was awaiting.
      if (activation.suspended || actScope.disposed || !sub.active) {
        if (typeof result === "function") {
          await result();
        } else if (isDisposable(result)) {
          await result.dispose();
        }
        await this.suspendActivation(activation);
        return;
      }

      if (typeof result === "function") {
        actScope.onDispose(result);
      } else if (isDisposable(result)) {
        actScope.onDispose(() => result.dispose());
      }
    } catch (err: unknown) {
      await this.suspendActivation(activation);
      if (sub.activation === activation) {
        sub.activation = null;
      }
      if (this.onConsumerError) {
        this.onConsumerError(sub.pluginId, sub.seamId, err);
      } else {
        throw err;
      }
    }
  }

  private async suspendActivation(activation: ConsumerActivation): Promise<void> {
    if (activation.suspended) {
      return;
    }
    activation.suspended = true;

    // 1. First withdraw any seams provided by THIS activation (cascades deepest consumers C first!).
    const derivedSeams = Array.from(activation.providedSeams).reverse();
    activation.providedSeams.clear();
    for (const seamId of derivedSeams) {
      const provider = this.providers.get(seamId);
      if (provider && provider.ownerScope === activation.scope) {
        await this.withdrawProvider(seamId, provider);
      }
    }

    // 2. Now run THIS activation's own LIFO disposers (B after C!).
    await activation.scope.dispose();
  }

  private async suspendConsumersOfSeam(seamId: string): Promise<void> {
    const subs = this.subscriptions.get(seamId);
    if (!subs || subs.length === 0) {
      return;
    }
    // Reverse subscription order (LIFO relative to activation order).
    for (const sub of [...subs].reverse()) {
      if (sub.activation) {
        const target = sub.activation;
        sub.activation = null;
        await this.suspendActivation(target);
      }
    }
  }

  private async withdrawProvider(seamId: string, expected: ProviderRecord): Promise<void> {
    if (!expected.active) {
      return;
    }
    expected.active = false;
    expected.preDisposeHandle.dispose();

    // Cascade suspend all downstream consumers BEFORE clearing provider entry or running owner disposers.
    await this.suspendConsumersOfSeam(seamId);

    if (this.providers.get(seamId) === expected) {
      this.providers.delete(seamId);
    }

    const scopeSet = this.ownedSeamsByScope.get(expected.ownerScope);
    if (scopeSet) {
      scopeSet.delete(seamId);
      if (scopeSet.size === 0) {
        this.ownedSeamsByScope.delete(expected.ownerScope);
      }
    }
  }

  private async unsubscribe(sub: ConsumerSubscription): Promise<void> {
    if (!sub.active) {
      return;
    }
    sub.active = false;

    if (sub.activation) {
      const target = sub.activation;
      sub.activation = null;
      await this.suspendActivation(target);
    }

    const list = this.subscriptions.get(sub.seamId);
    if (list) {
      const idx = list.indexOf(sub);
      if (idx !== -1) {
        list.splice(idx, 1);
      }
      if (list.length === 0) {
        this.subscriptions.delete(sub.seamId);
      }
    }
  }
}
