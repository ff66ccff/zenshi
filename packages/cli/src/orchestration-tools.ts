import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ReasoningEffort } from "@zenshi/ai";
import {
  composeToolGuards,
  createLocalTrustGuard,
  ZenshiAgent,
  terminateProcessTree,
  type CoreTool,
  type StreamGeneratorFn,
  type ToolExecutionContext,
  type ToolGuard,
  type ToolResult,
  type ToolSchema,
} from "@zenshi/core";
import { SessionStore } from "@zenshi/session";

const currentDir = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Shared Telemetry & Bidirectional Callback Types
// ---------------------------------------------------------------------------

export interface SubagentUsageSnapshot {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostUsd?: number;
}

export interface SubagentTranscriptItem {
  readonly id: string;
  readonly role: "user" | "assistant" | "tool";
  readonly content: string;
  readonly thinking?: string;
  readonly toolName?: string;
  readonly isError?: boolean;
  readonly timestamp: number;
}

export interface SubagentTelemetrySnapshot {
  readonly id: string;
  readonly parentSessionId: string;
  readonly name: string;
  readonly role: string;
  readonly status: "running" | "waiting" | "done" | "error";
  readonly model: string;
  readonly tokenUsage: SubagentUsageSnapshot;
  readonly startedAt: number;
  readonly completedAt?: number;
  readonly summary: string;
  readonly transcript?: readonly SubagentTranscriptItem[];
}

export interface StructuredQuestionSpec {
  readonly id: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly multiSelect?: boolean;
}

export interface QuestionInteractionRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly questions: readonly StructuredQuestionSpec[];
}

export type QuestionInteractionCallback = (
  request: QuestionInteractionRequest,
) => Promise<Readonly<Record<string, readonly string[]>> | null>;

export interface BackgroundTaskSnapshot {
  readonly id: string;
  readonly title: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: "running" | "done" | "failed" | "stopped";
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly exitCode?: number;
  readonly logLines: readonly string[];
  readonly source: "command" | "scheduler";
}

export interface BrowserToolActionRequest {
  readonly action:
    | "navigate"
    | "click"
    | "fill"
    | "press"
    | "scroll"
    | "snapshot"
    | "newTab"
    | "switchTab"
    | "closeTab";
  readonly tabId?: string;
  readonly snapshotId?: string;
  readonly ref?: string;
  readonly url?: string;
  readonly elementIndex?: number;
  readonly selector?: string;
  readonly x?: number;
  readonly y?: number;
  readonly text?: string;
  readonly key?: string;
  readonly deltaY?: number;
}

export interface BrowserToolActionResponse {
  readonly activeTabId?: string;
  readonly snapshotId?: string;
  readonly url: string;
  readonly title: string;
  readonly elements: readonly {
    readonly index: number;
    readonly ref?: string;
    readonly tag: string;
    readonly label: string;
    readonly selector?: string;
    readonly x: number;
    readonly y: number;
    readonly highRisk?: boolean;
  }[];
  readonly consoleEntries: readonly {
    readonly level: string;
    readonly message: string;
  }[];
}

export type BrowserInteractionCallback = (
  request: BrowserToolActionRequest,
) => Promise<BrowserToolActionResponse>;

export type ComputerToolActionName =
  | "list_apps"
  | "list_windows"
  | "get_window"
  | "launch_app"
  | "activate_window"
  | "get_window_state"
  | "click"
  | "press_key"
  | "type_text"
  | "scroll"
  | "set_value"
  | "drag"
  | "perform_secondary_action"
  | "start_audio_recording"
  | "stop_audio_recording";

export interface ComputerToolActionRequest {
  readonly action: ComputerToolActionName;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly app?: string;
  readonly id?: number;
  readonly window?: {
    readonly app: string;
    readonly id: number;
    readonly title?: string;
  };
  readonly include_screenshot?: boolean;
  readonly include_text?: boolean;
  readonly element_index?: number;
  readonly x?: number;
  readonly y?: number;
  readonly from_x?: number;
  readonly from_y?: number;
  readonly to_x?: number;
  readonly to_y?: number;
  readonly scrollX?: number;
  readonly scrollY?: number;
  readonly screenshotId?: string;
  readonly mouse_button?: "left" | "right" | "middle" | "l" | "r" | "m";
  readonly click_count?: number;
  readonly key?: string;
  readonly text?: string;
  readonly value?: string;
  readonly secondary_action?: string;
  readonly max_duration_ms?: number;
}

export interface ComputerToolActionResponse {
  readonly ok: boolean;
  readonly action: ComputerToolActionName;
  readonly data?: unknown;
  readonly screenshotUrl?: string;
  readonly errorCode?: number;
  readonly error?: string;
  readonly riskTier?: "handoff" | "always_confirm" | "pre_approvable" | "always_allow";
  readonly requiresHandoff?: boolean;
}

export type ComputerInteractionCallback = (
  request: ComputerToolActionRequest,
) => Promise<ComputerToolActionResponse>;

export interface OrchestrationToolsetOptions {
  readonly parentSessionId: string;
  readonly cwd: string;
  readonly getModel: () => string;
  readonly getSubagentModel?: () => string | undefined;
  readonly getSwarmModel?: () => string | undefined;
  readonly getReasoningEffort?: () => ReasoningEffort | undefined;
  readonly getSubagentReasoningEffort?: () => ReasoningEffort | undefined;
  readonly maxConcurrentWorkers?: number;
  readonly streamFn: StreamGeneratorFn;
  readonly searchTools: readonly CoreTool[];
  readonly baseGuard?: ToolGuard;
  readonly onSubagentUpdate?: (snapshot: SubagentTelemetrySnapshot) => void;
  readonly onQuestionRequest?: QuestionInteractionCallback;
  readonly onBackgroundTaskUpdate?: (task: BackgroundTaskSnapshot) => void;
  readonly onSwarmUpdate?: (cwd: string) => void;
  readonly onBrowserRequest?: BrowserInteractionCallback;
  readonly onComputerRequest?: ComputerInteractionCallback;
}

export interface OrchestrationToolsetHandle {
  readonly tools: readonly CoreTool[];
  spawnTask(params: {
    readonly command: string;
    readonly cwd: string;
    readonly title?: string;
    readonly envOverrides?: Readonly<Record<string, string | undefined>>;
  }): Promise<{ readonly taskId: string; readonly status: string }>;
  listBackgroundTasks(): readonly BackgroundTaskSnapshot[];
  sendTaskInput(taskId: string, input: string): boolean;
  killTask(taskId: string): Promise<boolean>;
  bootstrapSwarmGoal(goal: string, workDir?: string): Promise<{
    readonly ok: boolean;
    readonly summary: string;
  }>;
  getSwarmStatus(workDir?: string): Promise<string>;
  setCoordinatorState(state: "working" | "waiting" | "stopped", workDir?: string): Promise<void>;
  dispose(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Subagent Profiles & Guards
// ---------------------------------------------------------------------------

const REASONING_EFFORTS: readonly ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh", "max"];

interface SubagentProfile {
  readonly name: string;
  readonly description: string;
  readonly systemPrompt: string;
  readonly readOnly: boolean;
}

const BUILTIN_SUBAGENT_PROFILES: readonly SubagentProfile[] = [
  {
    name: "explore",
    description:
      "Fast read-only codebase explorer with read, glob, and grep access. Use for parallel file surveys without bloating main context.",
    systemPrompt:
      "You are an isolated read-only exploration subagent. Inspect files and search patterns concisely, then return an evidence-backed summary with exact file paths and line numbers.",
    readOnly: true,
  },
  {
    name: "worker",
    description:
      "Full-capability coding subagent able to read, search, edit files, and run verification commands in an isolated context window.",
    systemPrompt:
      "You are an isolated implementation subagent. Complete your assigned task cleanly, verify your edits, and return a concise summary of modified files and verification output.",
    readOnly: false,
  },
  {
    name: "verifier",
    description:
      "Verification and quality-gate subagent specialized in running tests, typechecks, and auditing edge cases.",
    systemPrompt:
      "You are an isolated verification subagent. Run targeted checks, diagnose failures from first principles, and report pass/fail evidence clearly.",
    readOnly: false,
  },
];

function createReadOnlySubagentGuard(): ToolGuard {
  const blocked = new Set(["write", "edit", "bash"]);
  return {
    name: "subagent-read-only",
    beforeToolCall(ctx) {
      if (blocked.has(ctx.toolName)) {
        return {
          action: "deny",
          reason: `Tool "${ctx.toolName}" is disabled in read-only subagent profile.`,
        };
      }
      return { action: "allow" };
    },
  };
}

// ---------------------------------------------------------------------------
// Background Daemon Task Supervisor
// ---------------------------------------------------------------------------

interface ManagedBackgroundProcess {
  readonly id: string;
  readonly title: string;
  readonly command: string;
  readonly cwd: string;
  readonly child: ChildProcess;
  readonly startedAt: number;
  status: "running" | "done" | "failed" | "stopped";
  finishedAt?: number;
  exitCode?: number;
  readonly logLines: string[];
}

const MAX_TASK_LOG_LINES = 200;

// ---------------------------------------------------------------------------
// Lazy Swarm Bundle Bridge (`@zenshi/bundle-swarm`)
// ---------------------------------------------------------------------------

interface LazySwarmModule {
  SwarmRuntime: new (opts: {
    readonly repoRoot: string;
    readonly stateDir: string;
    readonly sessionId?: string;
    readonly title?: string;
    readonly defaultModel?: string;
    readonly maxConcurrentWorkers?: number;
    readonly onWorkerEnqueued?: (record: {
      readonly name: string;
      readonly brief?: string;
      readonly model?: string;
    }) => void;
    readonly onStateChange?: () => void;
    readonly workerExecutor?: (ctx: {
      readonly name: string;
      readonly brief: string;
      readonly workspacePath: string;
      readonly model?: string;
      readonly reasoningEffort?: ReasoningEffort;
      readonly signal: AbortSignal;
      postMessage(text: string): Promise<unknown>;
    }) => Promise<void>;
  }) => {
    init(): Promise<void>;
    setCoordinatorState?(state: "working" | "waiting" | "stopped"): Promise<void>;
    dispose(): Promise<void>;
  };
  createSwarmTools: (
    runtime: unknown,
    opts?: {
      readonly defaultAgent?: string;
    },
  ) => readonly {
    readonly schema: ToolSchema;
    execute(
      args: Record<string, unknown>,
      ctx: { readonly cwd: string; readonly signal?: AbortSignal; readonly agentName?: string },
    ): Promise<{
      readonly content: string;
      readonly isError: boolean;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }>;
  }[];
}

let lastSwarmBundleError: string | null = null;

async function loadSwarmBundle(): Promise<LazySwarmModule | null> {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    path.resolve(currentDir, "../../../../bundles/swarm/dist/index.js"),
    path.resolve(currentDir, "../../../bundles/swarm/dist/index.js"),
    path.resolve(currentDir, "../../bundles/swarm/dist/index.js"),
    ...(resourcesPath
      ? [
          path.resolve(resourcesPath, "bundles/swarm/dist/index.js"),
          path.resolve(resourcesPath, "app.asar.unpacked/bundles/swarm/dist/index.js"),
        ]
      : []),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try {
        lastSwarmBundleError = null;
        return (await import(pathToFileURL(candidate).href)) as LazySwarmModule;
      } catch (err) {
        lastSwarmBundleError = err instanceof Error ? err.message : String(err);
      }
    }
  }
  return null;
}

/**
 * Create the full suite of high-autonomy orchestration tools:
 * - `define_subagent` & `invoke_subagent` (parallel isolated subagents)
 * - `ask_question` (interactive structured single/multi-select UI card)
 * - `manage_background_task` (real background daemon processes with live logs)
 * - `swarm`, `post_message`, `read_board`, `swarm_wait` (Git-worktree multi-agent colony)
 * - `browser` (interactive built-in browser automation when connected to Desktop)
 */
export function createOrchestrationToolset(
  options: OrchestrationToolsetOptions,
): OrchestrationToolsetHandle {
  const profiles = new Map<string, SubagentProfile>(
    BUILTIN_SUBAGENT_PROFILES.map((p) => [p.name, p]),
  );
  const bgTasks = new Map<string, ManagedBackgroundProcess>();
  let nextSubSeq = 1;
  let nextTaskSeq = 1;

  const toTaskSnapshot = (proc: ManagedBackgroundProcess): BackgroundTaskSnapshot => ({
    id: proc.id,
    title: proc.title,
    command: proc.command,
    cwd: proc.cwd,
    status: proc.status,
    startedAt: proc.startedAt,
    ...(proc.finishedAt !== undefined ? { finishedAt: proc.finishedAt } : {}),
    ...(proc.exitCode !== undefined ? { exitCode: proc.exitCode } : {}),
    logLines: [...proc.logLines],
    source: "command",
  });

  const appendTaskLines = (proc: ManagedBackgroundProcess, raw: string): void => {
    const lines = raw.replace(/\r\n/g, "\n").split("\n");
    for (const line of lines) {
      if (line.length === 0) continue;
      proc.logLines.push(line);
      if (proc.logLines.length > MAX_TASK_LOG_LINES) {
        proc.logLines.splice(0, proc.logLines.length - MAX_TASK_LOG_LINES);
      }
    }
    options.onBackgroundTaskUpdate?.(toTaskSnapshot(proc));
  };

  // 1. define_subagent
  const defineSubagentTool: CoreTool = {
    schema: {
      name: "define_subagent",
      description:
        "Define a custom reusable subagent type for specialized exploration, implementation, or review tasks.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Unique lowercase identifier for the subagent profile.",
          },
          description: {
            type: "string",
            description: "When and how this subagent should be used.",
          },
          systemPrompt: {
            type: "string",
            description: "System instructions governing the subagent.",
          },
          readOnly: {
            type: "boolean",
            description: "If true, restricts the subagent strictly to read/glob/grep tools.",
          },
        },
        required: ["name", "description", "systemPrompt"],
        additionalProperties: false,
      },
    },
    concurrency: "parallel",
    async execute(args): Promise<ToolResult> {
      const rawName = typeof args["name"] === "string" ? args["name"].trim().toLowerCase() : "";
      const description = typeof args["description"] === "string" ? args["description"].trim() : "";
      const systemPrompt =
        typeof args["systemPrompt"] === "string" ? args["systemPrompt"].trim() : "";
      const readOnly = Boolean(args["readOnly"]);

      if (!rawName || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(rawName)) {
        return {
          content: "Invalid subagent name: use 1-32 lowercase alphanumeric, '-' or '_' chars.",
          isError: true,
        };
      }
      if (!description || !systemPrompt) {
        return {
          content: "Both 'description' and 'systemPrompt' must be non-empty strings.",
          isError: true,
        };
      }

      profiles.set(rawName, { name: rawName, description, systemPrompt, readOnly });
      return {
        content: `Registered subagent profile "${rawName}" (readOnly=${readOnly}). Invoke via invoke_subagent.`,
        isError: false,
      };
    },
  };

  // 2. invoke_subagent (parallel-capable!)
  const invokeSubagentTool: CoreTool = {
    schema: {
      name: "invoke_subagent",
      description:
        "Spawn an isolated subagent ('explore', 'worker', 'verifier', or custom defined type) in parallel without bloating main context.",
      parameters: {
        type: "object",
        properties: {
          typeName: {
            type: "string",
            description: "Subagent profile name (e.g. 'explore', 'worker', 'verifier').",
          },
          role: {
            type: "string",
            description: "Short 2-5 word role title differentiating this subagent instance.",
          },
          prompt: {
            type: "string",
            description: "Clear self-contained task brief and expected output format.",
          },
          model: {
            type: "string",
            description: "Optional model or routing group override (defaults to parent model).",
          },
          reasoningEffort: {
            type: "string",
            enum: REASONING_EFFORTS,
            description: "Optional reasoning effort override for this subagent.",
          },
        },
        required: ["typeName", "role", "prompt"],
        additionalProperties: false,
      },
    },
    concurrency: "parallel",
    async execute(args, ctx: ToolExecutionContext): Promise<ToolResult> {
      const typeName =
        typeof args["typeName"] === "string" ? args["typeName"].trim().toLowerCase() : "explore";
      const role = typeof args["role"] === "string" ? args["role"].trim() : typeName;
      const promptText = typeof args["prompt"] === "string" ? args["prompt"].trim() : "";
      const requestedModel =
        typeof args["model"] === "string" && args["model"].trim().length > 0
          ? args["model"].trim()
          : (options.getSubagentModel?.() || options.getModel());
      const rawEffort = typeof args["reasoningEffort"] === "string" ? args["reasoningEffort"].trim() : "";
      const requestedEffort =
        REASONING_EFFORTS.find((effort) => effort === rawEffort) ??
        options.getSubagentReasoningEffort?.() ??
        options.getReasoningEffort?.();

      if (!promptText) {
        return { content: "Subagent 'prompt' must be non-empty.", isError: true };
      }

      const profile = profiles.get(typeName) ?? BUILTIN_SUBAGENT_PROFILES[0]!;
      const subId = `sub_${Date.now().toString(36)}_${nextSubSeq++}`;
      const startedAt = Date.now();
      const transcript: SubagentTranscriptItem[] = [
        {
          id: `${subId}_u0`,
          role: "user",
          content: promptText,
          timestamp: startedAt,
        },
      ];

      const emitStatus = (
        status: SubagentTelemetrySnapshot["status"],
        summary: string,
        usage: SubagentUsageSnapshot,
        completedAt?: number,
      ): void => {
        options.onSubagentUpdate?.({
          id: subId,
          parentSessionId: options.parentSessionId,
          name: `${profile.name}#${subId.slice(-4)}`,
          role,
          status,
          model: requestedModel,
          tokenUsage: usage,
          startedAt,
          ...(completedAt !== undefined ? { completedAt } : {}),
          summary,
          transcript: [...transcript],
        });
      };

      const zeroUsage: SubagentUsageSnapshot = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
      };
      emitStatus("running", promptText.slice(0, 140), zeroUsage);

      const baseGuard = options.baseGuard ?? createLocalTrustGuard();
      const effectiveGuard = profile.readOnly
        ? composeToolGuards(baseGuard, createReadOnlySubagentGuard())
        : baseGuard;

      const childSession = SessionStore.inMemory({ cwd: ctx.cwd });
      const childAgent = new ZenshiAgent({
        cwd: ctx.cwd,
        model: requestedModel,
        ...(requestedEffort !== undefined ? { reasoningEffort: requestedEffort } : {}),
        session: childSession,
        streamFn: options.streamFn,
        extraTools: options.searchTools,
        toolGuard: effectiveGuard,
        staticInstructions: profile.systemPrompt,
        maxTurns: profile.readOnly ? 10 : 18,
        requestMetadata: {
          isSubagent: "true",
          role: "subagent",
          agentKind: "subagent",
          source: "subagent",
          subagentId: subId,
          subagentType: profile.name,
          parentSessionId: options.parentSessionId,
        },
      });

      let activeAssistantTurnIdx = -1;
      let subTurnSeq = 1;
      const currentUsageSnapshot = (): SubagentUsageSnapshot => {
        const s = childAgent.getStats();
        return {
          inputTokens: s.usage.input,
          outputTokens: s.usage.output,
          cacheReadTokens: s.usage.cacheRead,
          cacheWriteTokens: s.usage.cacheWrite,
          totalTokens: s.usage.input + s.usage.output,
          estimatedCostUsd: s.usage.estimatedCostUsd,
        };
      };
      const ensureAssistantTranscriptSlot = (): number => {
        if (activeAssistantTurnIdx >= 0 && transcript[activeAssistantTurnIdx]?.role === "assistant") {
          return activeAssistantTurnIdx;
        }
        const nextItem: SubagentTranscriptItem = {
          id: `${subId}_a${subTurnSeq++}`,
          role: "assistant",
          content: "",
          timestamp: Date.now(),
        };
        transcript.push(nextItem);
        activeAssistantTurnIdx = transcript.length - 1;
        return activeAssistantTurnIdx;
      };

      const unsubChild = childAgent.subscribe((ev) => {
        if (ev.type === "turn_start") {
          activeAssistantTurnIdx = -1;
          return;
        }
        if (ev.type === "thinking_delta") {
          const idx = ensureAssistantTranscriptSlot();
          const prev = transcript[idx]!;
          transcript[idx] = {
            ...prev,
            thinking: `${prev.thinking ?? ""}${ev.thinking}`,
          };
          return;
        }
        if (ev.type === "text_delta") {
          const idx = ensureAssistantTranscriptSlot();
          const prev = transcript[idx]!;
          transcript[idx] = {
            ...prev,
            content: `${prev.content}${ev.text}`,
          };
          return;
        }
        if (ev.type === "tool_execution_end") {
          activeAssistantTurnIdx = -1;
          transcript.push({
            id: ev.id,
            role: "tool",
            toolName: ev.name,
            content: ev.result.content.slice(0, 4000),
            isError: ev.result.isError,
            timestamp: Date.now(),
          });
          emitStatus(
            "running",
            `${ev.name}: ${ev.result.content.replace(/\s+/g, " ").trim().slice(0, 140)}`,
            currentUsageSnapshot(),
          );
          return;
        }
        if (ev.type === "turn_end") {
          const latestAssistant =
            activeAssistantTurnIdx >= 0 ? transcript[activeAssistantTurnIdx]?.content : "";
          const snippet = (latestAssistant || promptText).replace(/\s+/g, " ").trim().slice(0, 160);
          activeAssistantTurnIdx = -1;
          emitStatus("running", snippet, currentUsageSnapshot());
        }
      });

      try {
        const run = await childAgent.prompt(
          promptText,
          ctx.signal ? { signal: ctx.signal } : undefined,
        );
        unsubChild();
        const stats = childAgent.getStats();
        const usageSnap: SubagentUsageSnapshot = {
          inputTokens: stats.usage.input,
          outputTokens: stats.usage.output,
          cacheReadTokens: stats.usage.cacheRead,
          cacheWriteTokens: stats.usage.cacheWrite,
          totalTokens: stats.usage.input + stats.usage.output,
          estimatedCostUsd: stats.usage.estimatedCostUsd,
        };
        const finalReply = run.finalText.trim() || "(subagent completed with no text output)";
        emitStatus("done", finalReply.slice(0, 220), usageSnap, Date.now());
        await childSession.close();
        return {
          content: `[Subagent ${role} (${profile.name}) — ${stats.turns} turn(s), ${stats.toolCalls} tool call(s)]\n${finalReply}`,
          isError: false,
          metadata: { subagentId: subId, role, typeName: profile.name },
        };
      } catch (err) {
        unsubChild();
        const msg = err instanceof Error ? err.message : String(err);
        const stats = childAgent.getStats();
        emitStatus(
          "error",
          msg.slice(0, 200),
          {
            inputTokens: stats.usage.input,
            outputTokens: stats.usage.output,
            cacheReadTokens: stats.usage.cacheRead,
            cacheWriteTokens: stats.usage.cacheWrite,
            totalTokens: stats.usage.input + stats.usage.output,
            estimatedCostUsd: stats.usage.estimatedCostUsd,
          },
          Date.now(),
        );
        await childSession.close();
        return {
          content: `Subagent "${role}" failed: ${msg}`,
          isError: true,
        };
      }
    },
  };

  // 3. ask_question (Structured Single/Multi-Select UI Card)
  const askQuestionTool: CoreTool = {
    schema: {
      name: "ask_question",
      description:
        "Present structured single-choice or multi-choice questions to the user in an interactive card when requirements need clarification.",
      parameters: {
        type: "object",
        properties: {
          questions: {
            type: "array",
            description: "One to three concise multiple-choice questions.",
            items: {
              type: "object",
              properties: {
                question: { type: "string", description: "The question text." },
                options: {
                  type: "array",
                  items: { type: "string" },
                  description: "2-5 concise options (put recommended option first).",
                },
                multiSelect: {
                  type: "boolean",
                  description: "Allow selecting multiple options.",
                },
              },
              required: ["question", "options"],
              additionalProperties: false,
            },
          },
        },
        required: ["questions"],
        additionalProperties: false,
      },
    },
    concurrency: "sequential",
    async execute(args): Promise<ToolResult> {
      const rawQuestions = Array.isArray(args["questions"]) ? args["questions"] : [];
      const parsed: StructuredQuestionSpec[] = [];
      for (let i = 0; i < rawQuestions.length; i += 1) {
        const item = rawQuestions[i] as Record<string, unknown> | undefined;
        if (!item || typeof item["question"] !== "string" || !Array.isArray(item["options"])) {
          continue;
        }
        const opts = item["options"]
          .filter((o): o is string => typeof o === "string" && o.trim().length > 0)
          .map((o) => o.trim());
        if (opts.length > 0) {
          parsed.push({
            id: `q_${i + 1}`,
            question: item["question"].trim(),
            options: opts,
            multiSelect: Boolean(item["multiSelect"]),
          });
        }
      }

      if (parsed.length === 0) {
        return { content: "Invalid 'questions': provide at least one question with options.", isError: true };
      }

      if (!options.onQuestionRequest) {
        return {
          content:
            "Interactive question card is unavailable in headless mode. Ask the user directly in your assistant response.",
          isError: false,
        };
      }

      const requestId = `qreq_${crypto.randomBytes(6).toString("hex")}`;
      const answers = await options.onQuestionRequest({
        requestId,
        sessionId: options.parentSessionId,
        questions: parsed,
      });

      if (!answers || Object.keys(answers).length === 0) {
        return { content: "User skipped the clarification card.", isError: false };
      }

      const lines = parsed.map((q) => {
        const selected = answers[q.id] ?? [];
        return `- ${q.question}\n  Answer: ${selected.length > 0 ? selected.join(", ") : "(skipped)"}`;
      });
      return {
        content: `User answered:\n${lines.join("\n")}`,
        isError: false,
      };
    },
  };

  const spawnManagedBackgroundProcess = (params: {
    readonly command: string;
    readonly cwd: string;
    readonly title?: string;
    readonly envOverrides?: Readonly<Record<string, string | undefined>>;
  }): ManagedBackgroundProcess => {
    const title =
      params.title && params.title.trim().length > 0
        ? params.title.trim()
        : params.command.trim().slice(0, 48);
    const id = `task_${nextTaskSeq++}`;
    const isWin = process.platform === "win32";
    const shellCmd = isWin ? "powershell.exe" : "/bin/sh";
    const shellArgs = isWin
      ? ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", params.command]
      : ["-c", params.command];

    const childEnv: NodeJS.ProcessEnv = params.envOverrides ? { ...process.env } : process.env;
    if (params.envOverrides) {
      for (const [k, v] of Object.entries(params.envOverrides)) {
        if (v === undefined) delete childEnv[k];
        else childEnv[k] = v;
      }
    }

    const child = spawn(shellCmd, shellArgs, {
      cwd: params.cwd,
      env: childEnv,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const record: ManagedBackgroundProcess = {
      id,
      title,
      command: params.command,
      cwd: params.cwd,
      child,
      startedAt: Date.now(),
      status: "running",
      logLines: [],
    };
    bgTasks.set(id, record);
    options.onBackgroundTaskUpdate?.(toTaskSnapshot(record));

    const outDec = new StringDecoder("utf8");
    const errDec = new StringDecoder("utf8");
    child.stdout?.on("data", (c: Buffer) => appendTaskLines(record, outDec.write(c)));
    child.stderr?.on("data", (c: Buffer) => appendTaskLines(record, errDec.write(c)));
    child.on("close", (code) => {
      if (record.status === "running") {
        record.status = code === 0 ? "done" : "failed";
      }
      record.finishedAt = Date.now();
      if (code !== null) record.exitCode = code;
      options.onBackgroundTaskUpdate?.(toTaskSnapshot(record));
    });
    child.on("error", (err) => {
      record.status = "failed";
      record.finishedAt = Date.now();
      appendTaskLines(record, `[spawn error] ${err.message}`);
    });
    return record;
  };

  // 4. manage_background_task (Long-running dev servers, watchers, background builds)
  const manageBackgroundTaskTool: CoreTool = {
    schema: {
      name: "manage_background_task",
      description:
        "Start, inspect, send stdin to, or terminate long-running background commands (dev servers, watchers, tunnels).",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["start", "list", "status", "send_input", "kill"],
            description: "Lifecycle operation.",
          },
          command: {
            type: "string",
            description: "Shell command to start in background (for action='start').",
          },
          title: {
            type: "string",
            description: "Short human-readable task label (for action='start').",
          },
          taskId: {
            type: "string",
            description: "Target task ID (for 'status', 'send_input', 'kill').",
          },
          input: {
            type: "string",
            description: "Stdin line to send (for action='send_input').",
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
    concurrency: "sequential",
    async execute(args, ctx): Promise<ToolResult> {
      const action = typeof args["action"] === "string" ? args["action"] : "";

      if (action === "list") {
        if (bgTasks.size === 0) {
          return { content: "No background tasks exist in this session.", isError: false };
        }
        const summary = [...bgTasks.values()]
          .map((t) => `${t.id} [${t.status}] "${t.title}" — ${t.command}`)
          .join("\n");
        return { content: summary, isError: false };
      }

      if (action === "start") {
        const command = typeof args["command"] === "string" ? args["command"].trim() : "";
        if (!command) {
          return { content: "Parameter 'command' is required for action='start'.", isError: true };
        }
        const record = spawnManagedBackgroundProcess({
          command,
          cwd: ctx.cwd,
          ...(typeof args["title"] === "string" ? { title: args["title"] } : {}),
          ...(ctx.envOverrides ? { envOverrides: ctx.envOverrides } : {}),
        });

        // Wait briefly (350ms) so initial startup output or immediate port bindings are captured
        await new Promise((r) => setTimeout(r, 350));
        const tail = record.logLines.slice(-15).join("\n");
        return {
          content: `Task ${record.id} ("${record.title}") is ${record.status}.\n${tail ? `Initial output:\n${tail}` : "(no output yet)"}`,
          isError: record.status === "failed",
          metadata: { taskId: record.id },
        };
      }

      const taskId = typeof args["taskId"] === "string" ? args["taskId"].trim() : "";
      const target = bgTasks.get(taskId);
      if (!target) {
        return { content: `Unknown background taskId "${taskId}".`, isError: true };
      }

      if (action === "status") {
        const tail = target.logLines.slice(-30).join("\n");
        return {
          content: `Task ${target.id} [${target.status}] (${target.command})\n${tail || "(no log output)"}`,
          isError: false,
        };
      }

      if (action === "send_input") {
        const input = typeof args["input"] === "string" ? args["input"] : "";
        if (target.status !== "running" || !target.child.stdin) {
          return { content: `Task ${target.id} is not running.`, isError: true };
        }
        target.child.stdin.write(input.endsWith("\n") ? input : `${input}\n`, "utf8");
        appendTaskLines(target, `> ${input.trimEnd()}`);
        return { content: `Delivered input to ${target.id}.`, isError: false };
      }

      if (action === "kill") {
        target.status = "stopped";
        target.finishedAt = Date.now();
        await terminateProcessTree(target.child.pid);
        options.onBackgroundTaskUpdate?.(toTaskSnapshot(target));
        return { content: `Terminated background task ${target.id}.`, isError: false };
      }

      return { content: `Unsupported action "${action}".`, isError: true };
    },
  };

  // 5. Lazy Swarm Tools (`swarm`, `post_message`, `read_board`, `swarm_wait`)
  type InitializedSwarmEntry = {
    readonly runtime: {
      setCoordinatorState?(state: "working" | "waiting" | "stopped"): Promise<void>;
      dispose(): Promise<void>;
    };
    readonly byName: ReadonlyMap<
      string,
      {
        execute(
          args: Record<string, unknown>,
          ctx: { readonly cwd: string; readonly signal?: AbortSignal; readonly agentName?: string },
        ): Promise<{ content: string; isError: boolean }>;
      }
    >;
  };
  const swarmByDir = new Map<string, Promise<InitializedSwarmEntry | null>>();

  const ensureSwarmInitialized = (workDir: string) => {
    const resolvedDir = path.resolve(workDir);
    let existing = swarmByDir.get(resolvedDir);
    if (!existing) {
      existing = (async () => {
        const mod = await loadSwarmBundle();
        if (!mod) return null;
        const stateDir = path.join(resolvedDir, ".zenshi", "swarm");
        const enqueuedWorkers = new Map<
          string,
          {
            readonly id: string;
            readonly startedAt: number;
            readonly model: string;
            readonly brief: string;
          }
        >();
        const resolveWorkerModel = (rawModel?: string): string =>
          rawModel && rawModel !== "inherit" && rawModel !== "default"
            ? rawModel
            : (options.getSwarmModel?.() || options.getModel());
        const effectiveMaxConcurrentWorkers =
          options.maxConcurrentWorkers === 0
            ? Number.MAX_SAFE_INTEGER
            : Math.max(1, Math.min(100, Math.floor(options.maxConcurrentWorkers ?? 8)));
        const runtime = new mod.SwarmRuntime({
          repoRoot: resolvedDir,
          stateDir,
          sessionId: options.parentSessionId,
          title: "Zenshi Swarm Colony",
          defaultModel: options.getSwarmModel?.() || options.getModel(),
          maxConcurrentWorkers: effectiveMaxConcurrentWorkers,
          onWorkerEnqueued: (rec) => {
            const workerSubId = `swarm_${rec.name}_${Date.now().toString(36)}`;
            const startedAt = Date.now();
            const workerModel = resolveWorkerModel(rec.model);
            const brief = rec.brief ?? "";
            enqueuedWorkers.set(rec.name, {
              id: workerSubId,
              startedAt,
              model: workerModel,
              brief,
            });
            options.onSubagentUpdate?.({
              id: workerSubId,
              parentSessionId: options.parentSessionId,
              name: `@${rec.name}`,
              role: `Swarm Worker (@${rec.name})`,
              status: "waiting",
              model: workerModel,
              tokenUsage: {
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                totalTokens: 0,
              },
              startedAt,
              summary: brief.slice(0, 160),
              transcript: brief
                ? [
                    {
                      id: `${workerSubId}_u0`,
                      role: "user",
                      content: brief,
                      timestamp: startedAt,
                    },
                  ]
                : [],
            });
          },
          onStateChange: () => options.onSwarmUpdate?.(resolvedDir),
          workerExecutor: async (wctx) => {
            options.onSwarmUpdate?.(resolvedDir);
            const enqueued = enqueuedWorkers.get(wctx.name);
            const workerSubId = enqueued?.id ?? `swarm_${wctx.name}_${Date.now().toString(36)}`;
            const startedAt = enqueued?.startedAt ?? Date.now();
            const workerModel = resolveWorkerModel(wctx.model ?? enqueued?.model);
            const workerEffort =
              wctx.reasoningEffort ??
              options.getSubagentReasoningEffort?.() ??
              options.getReasoningEffort?.();
            const workerTranscript: SubagentTranscriptItem[] = [
              {
                id: `${workerSubId}_u0`,
                role: "user",
                content: wctx.brief,
                timestamp: startedAt,
              },
            ];
            const emitWorkerSubagent = (
              status: SubagentTelemetrySnapshot["status"],
              summary: string,
              usage: SubagentUsageSnapshot,
              completedAt?: number,
            ): void => {
              options.onSubagentUpdate?.({
                id: workerSubId,
                parentSessionId: options.parentSessionId,
                name: `@${wctx.name}`,
                role: `Swarm Worker (@${wctx.name})`,
                status,
                model: workerModel,
                tokenUsage: usage,
                startedAt,
                ...(completedAt !== undefined ? { completedAt } : {}),
                summary,
                transcript: [...workerTranscript],
              });
            };
            emitWorkerSubagent("running", wctx.brief.slice(0, 160), {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalTokens: 0,
            });

            const workerSession = SessionStore.inMemory({ cwd: wctx.workspacePath });
            const workerAgent = new ZenshiAgent({
              cwd: wctx.workspacePath,
              model: workerModel,
              ...(workerEffort !== undefined ? { reasoningEffort: workerEffort } : {}),
              session: workerSession,
              streamFn: options.streamFn,
              extraTools: options.searchTools,
              toolGuard: options.baseGuard ?? createLocalTrustGuard(),
              staticInstructions: `You are Swarm worker "@${wctx.name}" operating inside workspace "${wctx.workspacePath}". Complete your assigned brief cleanly and verify your changes.`,
              maxTurns: 24,
            });
            const readWorkerUsage = (): SubagentUsageSnapshot => {
              const s = workerAgent.getStats();
              return {
                inputTokens: s.usage.input,
                outputTokens: s.usage.output,
                cacheReadTokens: s.usage.cacheRead,
                cacheWriteTokens: s.usage.cacheWrite,
                totalTokens: s.usage.input + s.usage.output,
                estimatedCostUsd: s.usage.estimatedCostUsd,
              };
            };
            let activeAstIdx = -1;
            let turnSeq = 1;
            const unsubWorker = workerAgent.subscribe((ev) => {
              if (ev.type === "turn_start") {
                activeAstIdx = -1;
                return;
              }
              if (ev.type === "text_delta") {
                if (activeAstIdx < 0) {
                  workerTranscript.push({
                    id: `${workerSubId}_a${turnSeq++}`,
                    role: "assistant",
                    content: ev.text,
                    timestamp: Date.now(),
                  });
                  activeAstIdx = workerTranscript.length - 1;
                } else {
                  const prev = workerTranscript[activeAstIdx]!;
                  workerTranscript[activeAstIdx] = {
                    ...prev,
                    content: `${prev.content}${ev.text}`,
                  };
                }
                return;
              }
              if (ev.type === "tool_execution_end") {
                activeAstIdx = -1;
                workerTranscript.push({
                  id: ev.id,
                  role: "tool",
                  toolName: ev.name,
                  content: ev.result.content.slice(0, 3000),
                  isError: ev.result.isError,
                  timestamp: Date.now(),
                });
                emitWorkerSubagent(
                  "running",
                  `${ev.name}: ${ev.result.content.replace(/\s+/g, " ").trim().slice(0, 140)}`,
                  readWorkerUsage(),
                );
                options.onSwarmUpdate?.(resolvedDir);
                return;
              }
              if (ev.type === "turn_end") {
                activeAstIdx = -1;
                options.onSwarmUpdate?.(resolvedDir);
              }
            });
            try {
              const res = await workerAgent.prompt(wctx.brief, { signal: wctx.signal });
              const summary = res.finalText.trim().slice(0, 500) || "Completed assigned slice.";
              await wctx.postMessage(`@coordinator [done] ${summary}`);
              emitWorkerSubagent("done", summary.slice(0, 200), readWorkerUsage(), Date.now());
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              await wctx.postMessage(`@coordinator [stall] Worker encountered error: ${msg}`);
              emitWorkerSubagent("error", msg.slice(0, 200), readWorkerUsage(), Date.now());
            } finally {
              enqueuedWorkers.delete(wctx.name);
              unsubWorker();
              await workerSession.close();
              options.onSwarmUpdate?.(resolvedDir);
            }
          },
        });
        await runtime.init();
        const createdTools = mod.createSwarmTools(runtime, { defaultAgent: "coordinator" });
        const byName = new Map(createdTools.map((t) => [t.schema.name, t]));
        return { runtime, byName };
      })();
      swarmByDir.set(resolvedDir, existing);
    }
    return existing;
  };

  const makeLazySwarmTool = (schema: ToolSchema): CoreTool => ({
    schema,
    concurrency: "sequential",
    async execute(args, ctx): Promise<ToolResult> {
      const initialized = await ensureSwarmInitialized(ctx.cwd);
      if (!initialized) {
        return {
          content: lastSwarmBundleError
            ? `Swarm bundle failed to load: ${lastSwarmBundleError}`
            : "Swarm bundle is not available in this installation.",
          isError: true,
        };
      }
      const impl = initialized.byName.get(schema.name);
      if (!impl) {
        return { content: `Swarm tool "${schema.name}" not found.`, isError: true };
      }
      const res = await impl.execute(args, {
        cwd: ctx.cwd,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      options.onSwarmUpdate?.(ctx.cwd);
      return { content: res.content, isError: res.isError };
    },
  });

  const swarmToolProxy = makeLazySwarmTool({
    name: "swarm",
    description:
      "Manage multi-agent swarm colony: spawn isolated Git worktree workers ('add'), inspect 'status', 'models', switch 'model', 'kill' & merge worktree, or set 'title'.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "models", "add", "model", "kill", "title"],
          description: "Swarm lifecycle action.",
        },
        name: { type: "string", description: "Worker roster name." },
        brief: { type: "string", description: "Task brief posted on the shared board." },
        workspace: {
          type: "string",
          enum: ["inherit", "share", "branch"],
          description: "Workspace isolation ('share' uses git worktree, 'branch' uses local clone).",
        },
        model: { type: "string", description: "Optional model override." },
        reasoningEffort: {
          type: "string",
          enum: REASONING_EFFORTS,
          description: "Optional reasoning effort for all workers created by this 'add' action.",
        },
        n: { type: "integer", description: "Number of homogeneous workers to spawn." },
        tasks: {
          type: "array",
          items: { type: "string" },
          description: "Per-worker task slices when spawning a sharded worker group.",
        },
        title: { type: "string", description: "Swarm colony goal/title." },
        merge_back: {
          type: "string",
          enum: ["none", "merge", "cherry-pick"],
          description: "Merge strategy when retiring an isolated worker via action='kill'.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  });

  const postMessageProxy = makeLazySwarmTool({
    name: "post_message",
    description: "Post a message or @mention on the shared swarm message board.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Message text (supports @worker, @all, [done], [stall])." },
        channel: { type: "string", description: "Optional channel name." },
        reply_to: { type: "integer", description: "Optional sequence number replied to." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  });

  const readBoardProxy = makeLazySwarmTool({
    name: "read_board",
    description: "Read messages from the shared swarm message board.",
    parameters: {
      type: "object",
      properties: {
        since: { type: "integer", description: "Return messages with seq > since." },
        limit: { type: "integer", description: "Max messages to read (default 20)." },
      },
      additionalProperties: false,
    },
  });

  const swarmWaitProxy = makeLazySwarmTool({
    name: "swarm_wait",
    description:
      "Block and wait until any swarm worker posts a message/completion or all running workers settle, avoiding busy-polling.",
    parameters: {
      type: "object",
      properties: {
        since: {
          type: "integer",
          description:
            "Last seen message sequence number; returns immediately if newer messages already exist.",
        },
        timeout_ms: {
          type: "integer",
          description:
            "Maximum milliseconds to wait before returning current status (default 30000, max 120000).",
        },
      },
      additionalProperties: false,
    },
  });

  const tools: CoreTool[] = [
    defineSubagentTool,
    invokeSubagentTool,
    askQuestionTool,
    manageBackgroundTaskTool,
    swarmToolProxy,
    postMessageProxy,
    readBoardProxy,
    swarmWaitProxy,
  ];

  // 6. Optional Built-in Interactive Browser Tool (mounted when Desktop host connects `onBrowserRequest`)
  if (options.onBrowserRequest) {
    const browserCallback = options.onBrowserRequest;
    const browserTool: CoreTool = {
      schema: {
        name: "browser",
        description:
          "Operate the built-in multi-tab browser with Set-of-Mark @eN refs: navigate, click (@eN or selector), fill, press keys, scroll, manage tabs, and inspect DOM & console.",
        parameters: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: [
                "navigate",
                "click",
                "fill",
                "press",
                "scroll",
                "snapshot",
                "newTab",
                "switchTab",
                "closeTab",
              ],
              description: "Browser interaction command.",
            },
            tabId: { type: "string", description: "Optional target tab ID." },
            snapshotId: {
              type: "string",
              description: "Optional snapshotId returned by previous snapshot to guard against stale page refs.",
            },
            ref: {
              type: "string",
              description: "Set-of-Mark element ref such as '@e1' or '@e2' for 'click' or 'fill'.",
            },
            url: { type: "string", description: "Target URL for 'navigate' or 'newTab'." },
            elementIndex: {
              type: "integer",
              description: "Numeric element index fallback for 'click' or 'fill'.",
            },
            selector: {
              type: "string",
              description: "Optional CSS selector fallback for 'click' or 'fill'.",
            },
            x: { type: "number", description: "Optional viewport X coordinate." },
            y: { type: "number", description: "Optional viewport Y coordinate." },
            text: { type: "string", description: "Input text for action='fill'." },
            key: {
              type: "string",
              description: "Keyboard key name (e.g. 'Enter', 'Escape', 'Tab') for action='press'.",
            },
            deltaY: { type: "number", description: "Vertical scroll pixels for action='scroll'." },
          },
          required: ["action"],
          additionalProperties: false,
        },
      },
      concurrency: "sequential",
      async execute(args): Promise<ToolResult> {
        const action = args["action"] as BrowserToolActionRequest["action"];
        try {
          const snap = await browserCallback({
            action,
            ...(typeof args["tabId"] === "string" ? { tabId: args["tabId"] } : {}),
            ...(typeof args["snapshotId"] === "string" ? { snapshotId: args["snapshotId"] } : {}),
            ...(typeof args["ref"] === "string" ? { ref: args["ref"] } : {}),
            ...(typeof args["url"] === "string" ? { url: args["url"] } : {}),
            ...(typeof args["elementIndex"] === "number"
              ? { elementIndex: args["elementIndex"] }
              : {}),
            ...(typeof args["selector"] === "string" ? { selector: args["selector"] } : {}),
            ...(typeof args["x"] === "number" ? { x: args["x"] } : {}),
            ...(typeof args["y"] === "number" ? { y: args["y"] } : {}),
            ...(typeof args["text"] === "string" ? { text: args["text"] } : {}),
            ...(typeof args["key"] === "string" ? { key: args["key"] } : {}),
            ...(typeof args["deltaY"] === "number" ? { deltaY: args["deltaY"] } : {}),
          });
          const elSummary = snap.elements
            .slice(0, 40)
            .map(
              (e) =>
                `${e.ref ?? `[${e.index}]`} <${e.tag}> "${e.label}"${e.highRisk ? " [HIGH-RISK]" : ""} @(${Math.round(e.x)},${Math.round(e.y)})`,
            )
            .join("\n");
          const isLocalUrl =
            /^(?:file:|https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[^/]+\.localhost)(?:[:/]|$))/i.test(
              snap.url || "",
            );
          const errSummary = snap.consoleEntries
            .filter((c) => {
              if (c.level !== "error" && !(isLocalUrl && c.level === "warn")) return false;
              if (/Error with Permissions-Policy header/i.test(c.message)) return false;
              if (/ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)/i.test(c.message)) return false;
              if (/net::ERR_BLOCKED_BY_CLIENT/i.test(c.message)) return false;
              return true;
            })
            .slice(-5)
            .map((c) => `[${c.level}] ${c.message}`)
            .join("\n");
          return {
            content: [
              `Page: ${snap.title || "(untitled)"} (${snap.url})`,
              snap.snapshotId ? `SnapshotId: ${snap.snapshotId} (Tab: ${snap.activeTabId ?? "default"})` : "",
              elSummary ? `Set-of-Mark Elements:\n${elSummary}` : "Set-of-Mark Elements: (none detected)",
              errSummary ? `Console Warnings/Errors:\n${errSummary}` : "",
            ]
              .filter(Boolean)
              .join("\n\n"),
            isError: false,
          };
        } catch (err) {
          return {
            content: `Browser action "${action}" failed: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      },
    };
    tools.push(browserTool);
  }

  // 7. Optional Computer Use Tool (mounted when Desktop host connects `onComputerRequest`)
  if (options.onComputerRequest) {
    const computerCallback = options.onComputerRequest;
    const computerTool: CoreTool = {
      schema: {
        name: "computer",
        description:
          "Inspect and interact with desktop applications and windows via observe-act-refresh workflows.",
        parameters: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: [
                "list_apps",
                "list_windows",
                "get_window",
                "launch_app",
                "activate_window",
                "get_window_state",
                "click",
                "press_key",
                "type_text",
                "scroll",
                "set_value",
                "drag",
                "perform_secondary_action",
                "start_audio_recording",
                "stop_audio_recording",
              ],
              description: "Desktop control action.",
            },
            app: { type: "string", description: "Target application name or identifier." },
            id: { type: "integer", description: "Target window handle or numeric identifier." },
            window: {
              type: "object",
              properties: {
                app: { type: "string" },
                id: { type: "integer" },
                title: { type: "string" },
              },
              required: ["app", "id"],
              additionalProperties: false,
            },
            include_screenshot: {
              type: "boolean",
              description: "Whether get_window_state captures a screenshot.",
            },
            include_text: {
              type: "boolean",
              description: "Whether get_window_state extracts accessibility text/tree.",
            },
            element_index: {
              type: "integer",
              description: "Accessibility element index from the latest get_window_state.",
            },
            x: { type: "number", description: "Target screen X coordinate." },
            y: { type: "number", description: "Target screen Y coordinate." },
            from_x: { type: "number", description: "Drag start X coordinate." },
            from_y: { type: "number", description: "Drag start Y coordinate." },
            to_x: { type: "number", description: "Drag end X coordinate." },
            to_y: { type: "number", description: "Drag end Y coordinate." },
            scrollX: { type: "number", description: "Horizontal scroll delta." },
            scrollY: { type: "number", description: "Vertical scroll delta." },
            screenshotId: {
              type: "string",
              description: "Freshness token returned by the latest get_window_state.",
            },
            mouse_button: {
              type: "string",
              enum: ["left", "right", "middle", "l", "r", "m"],
              description: "Mouse button for click actions.",
            },
            click_count: {
              type: "integer",
              description: "Click count (1=single, 2=double, 3=triple).",
            },
            key: {
              type: "string",
              description: "X11 keysym combination (e.g. 'Control+c', 'Return', 'KP_Enter').",
            },
            text: { type: "string", description: "Text payload for type_text." },
            value: { type: "string", description: "Value payload for set_value." },
            secondary_action: {
              type: "string",
              description: "Accessibility action name (invoke, toggle, expand, collapse, select).",
            },
            max_duration_ms: {
              type: "integer",
              description: "Maximum audio recording duration in milliseconds.",
            },
          },
          required: ["action"],
          additionalProperties: false,
        },
      },
      concurrency: "sequential",
      async execute(args): Promise<ToolResult> {
        const action = args["action"] as ComputerToolActionName;
        const winArg =
          args["window"] && typeof args["window"] === "object"
            ? (args["window"] as { app: string; id: number; title?: string })
            : undefined;
        try {
          const res = await computerCallback({
            action,
            sessionId: options.parentSessionId,
            ...(typeof args["app"] === "string" ? { app: args["app"] } : {}),
            ...(typeof args["id"] === "number" ? { id: args["id"] } : {}),
            ...(winArg ? { window: winArg } : {}),
            ...(typeof args["include_screenshot"] === "boolean"
              ? { include_screenshot: args["include_screenshot"] }
              : {}),
            ...(typeof args["include_text"] === "boolean"
              ? { include_text: args["include_text"] }
              : {}),
            ...(typeof args["element_index"] === "number"
              ? { element_index: args["element_index"] }
              : {}),
            ...(typeof args["x"] === "number" ? { x: args["x"] } : {}),
            ...(typeof args["y"] === "number" ? { y: args["y"] } : {}),
            ...(typeof args["from_x"] === "number" ? { from_x: args["from_x"] } : {}),
            ...(typeof args["from_y"] === "number" ? { from_y: args["from_y"] } : {}),
            ...(typeof args["to_x"] === "number" ? { to_x: args["to_x"] } : {}),
            ...(typeof args["to_y"] === "number" ? { to_y: args["to_y"] } : {}),
            ...(typeof args["scrollX"] === "number" ? { scrollX: args["scrollX"] } : {}),
            ...(typeof args["scrollY"] === "number" ? { scrollY: args["scrollY"] } : {}),
            ...(typeof args["screenshotId"] === "string"
              ? { screenshotId: args["screenshotId"] }
              : {}),
            ...(typeof args["mouse_button"] === "string"
              ? { mouse_button: args["mouse_button"] as ComputerToolActionRequest["mouse_button"] }
              : {}),
            ...(typeof args["click_count"] === "number"
              ? { click_count: args["click_count"] }
              : {}),
            ...(typeof args["key"] === "string" ? { key: args["key"] } : {}),
            ...(typeof args["text"] === "string" ? { text: args["text"] } : {}),
            ...(typeof args["value"] === "string" ? { value: args["value"] } : {}),
            ...(typeof args["secondary_action"] === "string"
              ? { secondary_action: args["secondary_action"] }
              : {}),
            ...(typeof args["max_duration_ms"] === "number"
              ? { max_duration_ms: args["max_duration_ms"] }
              : {}),
          });

          if (!res.ok) {
            return {
              content: [
                `Computer action "${action}" failed${res.errorCode !== undefined ? ` [${res.errorCode}]` : ""}: ${res.error ?? "Unknown error"}`,
                res.requiresHandoff ? "Manual user handoff is required." : "",
              ]
                .filter(Boolean)
                .join("\n"),
              isError: true,
            };
          }

          const payloadText =
            res.data !== undefined ? JSON.stringify(res.data, null, 2).slice(0, 12_000) : "ok";
          return {
            content: [
              `Computer action "${action}" succeeded.`,
              res.screenshotUrl ? `Screenshot captured (${res.screenshotUrl.length} chars data URL).` : "",
              payloadText,
            ]
              .filter(Boolean)
              .join("\n\n"),
            isError: false,
          };
        } catch (err) {
          return {
            content: `Computer action "${action}" failed: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      },
    };
    tools.push(computerTool);
  }

  return {
    tools,
    spawnTask: async (params) => {
      const record = spawnManagedBackgroundProcess(params);
      await new Promise((r) => setTimeout(r, 150));
      return { taskId: record.id, status: record.status };
    },
    listBackgroundTasks: () => [...bgTasks.values()].map(toTaskSnapshot),
    sendTaskInput: (taskId, input) => {
      const target = bgTasks.get(taskId);
      if (!target || target.status !== "running" || !target.child.stdin) return false;
      target.child.stdin.write(input.endsWith("\n") ? input : `${input}\n`, "utf8");
      appendTaskLines(target, `> ${input.trimEnd()}`);
      return true;
    },
    killTask: async (taskId) => {
      const target = bgTasks.get(taskId);
      if (!target) return false;
      target.status = "stopped";
      target.finishedAt = Date.now();
      await terminateProcessTree(target.child.pid);
      options.onBackgroundTaskUpdate?.(toTaskSnapshot(target));
      return true;
    },
    bootstrapSwarmGoal: async (goal, workDir = options.cwd) => {
      const initialized = await ensureSwarmInitialized(workDir);
      if (!initialized) {
        return {
          ok: false,
          summary: lastSwarmBundleError
            ? `Swarm bundle failed to load: ${lastSwarmBundleError}`
            : "Swarm bundle is not available in this installation.",
        };
      }
      const swarmImpl = initialized.byName.get("swarm");
      const cleanTitle = goal.trim().slice(0, 120) || "Swarm Session";
      if (swarmImpl) {
        await swarmImpl.execute({ action: "title", title: cleanTitle }, { cwd: workDir });
      }
      options.onSwarmUpdate?.(workDir);
      const statusRes = swarmImpl
        ? await swarmImpl.execute({ action: "status" }, { cwd: workDir })
        : { content: `Initialized Swarm for: ${cleanTitle}` };
      return { ok: true, summary: statusRes.content };
    },
    getSwarmStatus: async (workDir = options.cwd) => {
      const initialized = await ensureSwarmInitialized(workDir);
      if (!initialized) {
        return lastSwarmBundleError
          ? `Swarm bundle failed to load: ${lastSwarmBundleError}`
          : "Swarm bundle is not available in this installation.";
      }
      const swarmImpl = initialized.byName.get("swarm");
      if (!swarmImpl) {
        return "Swarm tool is not registered.";
      }
      const res = await swarmImpl.execute({ action: "status" }, { cwd: workDir });
      return res.content;
    },
    setCoordinatorState: async (state, workDir = options.cwd) => {
      const resolvedDir = path.resolve(workDir);
      const existing = swarmByDir.get(resolvedDir);
      if (!existing) return;
      const sw = await existing.catch(() => null);
      await sw?.runtime.setCoordinatorState?.(state).catch(() => undefined);
    },
    dispose: async () => {
      await Promise.all(
        [...bgTasks.values()].map(async (proc) => {
          if (proc.status === "running") {
            proc.status = "stopped";
            await terminateProcessTree(proc.child.pid);
          }
        }),
      );
      for (const swPromise of swarmByDir.values()) {
        const sw = await swPromise.catch(() => null);
        if (sw) await sw.runtime.dispose();
      }
      swarmByDir.clear();
    },
  };
}
