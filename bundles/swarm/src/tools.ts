import type { SwarmRuntime } from "./coordinator.js";
import { isSwarmReasoningEffort, SWARM_REASONING_EFFORTS, type WorkspaceMode } from "./members.js";
import type { MergeBackStrategy } from "./worktree.js";

/**
 * Compact JSON Schema property definition structurally compatible with
 * `@zenshi/core` and `@zenshi/plugin-host` tool registrations.
 */
export interface SwarmJsonSchemaProperty {
  readonly type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  readonly description?: string;
  readonly enum?: readonly (string | number | boolean)[];
  readonly items?: SwarmJsonSchemaProperty;
  readonly properties?: Readonly<Record<string, SwarmJsonSchemaProperty>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly default?: string | number | boolean | null;
}

export interface SwarmToolParameterSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, SwarmJsonSchemaProperty>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
}

export interface SwarmToolSchema {
  readonly name: string;
  readonly description: string;
  readonly parameters: SwarmToolParameterSchema;
}

export interface SwarmToolExecutionContext {
  readonly cwd: string;
  readonly signal?: AbortSignal;
  readonly agentName?: string;
}

export interface SwarmToolResult {
  readonly content: string;
  readonly isError: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface SwarmToolDefinition<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly schema: SwarmToolSchema;
  execute(args: TArgs, ctx: SwarmToolExecutionContext): Promise<SwarmToolResult>;
}

export interface SwarmBundleManifest {
  readonly id: "@zenshi/bundle-swarm";
  readonly version: string;
  readonly apiVersion: `${number}.${number}`;
  readonly capabilities: {
    readonly optional: readonly string[];
  };
}

export const SWARM_BUNDLE_MANIFEST: SwarmBundleManifest = {
  id: "@zenshi/bundle-swarm",
  version: "0.1.0",
  apiVersion: "1.0",
  capabilities: {
    optional: ["tools", "git-worktree", "swarm-overview"],
  },
};

export const SWARM_TOOL_SCHEMA: SwarmToolSchema = {
  name: "swarm",
  description:
    "Manage swarm members, worktree workspaces, models, topic channels, status, and title on the shared message board.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["status", "models", "add", "model", "kill", "title", "channel"],
        description: "Swarm lifecycle action to execute.",
      },
      name: {
        type: "string",
        description: "Roster member name (or base group name for add/model/kill).",
      },
      brief: {
        type: "string",
        description: "Assignment posted publicly on the board for action='add'.",
      },
      fork: {
        type: "string",
        description: "Optional member (or 'coordinator') whose context history the new worker forks from.",
      },
      channels: {
        type: "array",
        items: { type: "string" },
        description: "Optional initial topic channels to subscribe the added worker(s) to.",
      },
      workspace: {
        type: "string",
        enum: ["inherit", "share", "branch"],
        description: "Workspace isolation mode for action='add'.",
      },
      model: {
        type: "string",
        description: "Model identifier for action='add' or action='model'.",
      },
      reasoningEffort: {
        type: "string",
        enum: SWARM_REASONING_EFFORTS,
        description: "Optional reasoning effort for all workers created by this 'add' action.",
      },
      all: {
        type: "boolean",
        description: "For action='models': list all accepted models.",
      },
      n: {
        type: "integer",
        description: "Number of homogeneous worker copies to spawn for action='add'.",
      },
      tasks: {
        type: "array",
        items: { type: "string" },
        description: "Sharded per-worker targets for action='add'.",
      },
      title: {
        type: "string",
        description: "Short swarm title for action='title' (coordinator only).",
      },
      op: {
        type: "string",
        enum: ["create", "subscribe", "unsubscribe", "list", "archive"],
        description: "Channel operation for action='channel'.",
      },
      channel: {
        type: "string",
        description: "Topic channel name (without leading @) for action='channel'.",
      },
      topic: {
        type: "string",
        description: "Optional channel purpose summary when op='create'.",
      },
      merge_back: {
        type: "string",
        enum: ["none", "merge", "cherry-pick"],
        description: "Optional merge-back strategy before action='kill' removes a worktree.",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

export const POST_MESSAGE_TOOL_SCHEMA: SwarmToolSchema = {
  name: "post_message",
  description: "Append a message to the shared swarm message board (`board.jsonl`).",
  parameters: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "Message text (use @name, @prefix, @all, or @#channel to wake peers).",
      },
      channel: {
        type: "string",
        description: "Optional board channel (defaults to 'main').",
      },
      reply_to: {
        type: "integer",
        description: "Optional sequence number this post responds to.",
      },
    },
    required: ["text"],
    additionalProperties: false,
  },
};

export const READ_BOARD_TOOL_SCHEMA: SwarmToolSchema = {
  name: "read_board",
  description: "Read messages from the shared swarm board oldest-first.",
  parameters: {
    type: "object",
    properties: {
      since: {
        type: "integer",
        description: "Return messages with seq strictly greater than this number.",
      },
      seqs: {
        type: "array",
        items: { type: "integer" },
        description: "Return exact messages by sequence number, ignoring since and limit.",
      },
      channel: {
        type: "string",
        description: "Filter messages to a single board channel.",
      },
      limit: {
        type: "integer",
        description: "Maximum number of messages to return (default 20).",
      },
    },
    additionalProperties: false,
  },
};

export const SWARM_WAIT_TOOL_SCHEMA: SwarmToolSchema = {
  name: "swarm_wait",
  description: "Sleep reactively until a matching board message arrives after `since`.",
  parameters: {
    type: "object",
    properties: {
      since: {
        type: "integer",
        description: "Highest sequence number already read by the caller.",
      },
      mentions_only: {
        type: "boolean",
        description: "Wake only for @mentions of caller or @all (default true).",
      },
      timeout_ms: {
        type: "integer",
        description: "Optional maximum milliseconds to wait before returning empty.",
      },
    },
    required: ["since"],
    additionalProperties: false,
  },
};

export interface CreateSwarmToolsOptions {
  readonly defaultAgent?: string;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asOptionalInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function asOptionalStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((item) => typeof item === "string") ? value : undefined;
}

function asOptionalIntegerArray(value: unknown): readonly number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((item) => typeof item === "number" && Number.isInteger(item))
    ? value
    : undefined;
}

export function createSwarmTool(
  runtime: SwarmRuntime,
  options: CreateSwarmToolsOptions = {},
): SwarmToolDefinition {
  const defaultAgent = options.defaultAgent ?? "coordinator";

  return {
    schema: SWARM_TOOL_SCHEMA,
    async execute(args, ctx): Promise<SwarmToolResult> {
      const action = asOptionalString(args.action);
      const caller = ctx.agentName ?? defaultAgent;
      const { reasoningEffort } = args;
      if (reasoningEffort !== undefined && action !== "add") {
        return { content: "reasoningEffort is only supported for action='add'.", isError: true };
      }

      try {
        switch (action) {
          case "status": {
            const status = await runtime.getStatus();
            return {
              content: JSON.stringify(status, null, 2),
              isError: false,
              metadata: { head: status.head, memberCount: status.members.length },
            };
          }
          case "models": {
            return {
              content: JSON.stringify({ models: runtime.availableModels }, null, 2),
              isError: false,
              metadata: { models: runtime.availableModels },
            };
          }
          case "title": {
            const title = asOptionalString(args.title);
            if (!title) {
              return { content: "Action 'title' requires a non-empty 'title'.", isError: true };
            }
            await runtime.setTitle(title, caller);
            return {
              content: `Swarm title set to "${title}".`,
              isError: false,
              metadata: { title },
            };
          }
          case "add": {
            const name = asOptionalString(args.name);
            const brief = asOptionalString(args.brief);
            if (!name || !brief) {
              return {
                content: "Action 'add' requires non-empty 'name' and 'brief'.",
                isError: true,
              };
            }
            if (reasoningEffort !== undefined && !isSwarmReasoningEffort(reasoningEffort)) {
              return {
                content: `Expected reasoningEffort to be one of: ${SWARM_REASONING_EFFORTS.join(", ")}.`,
                isError: true,
              };
            }
            const workspaceRaw = asOptionalString(args.workspace);
            const workspace: WorkspaceMode =
              workspaceRaw === "share" || workspaceRaw === "branch" || workspaceRaw === "inherit"
                ? workspaceRaw
                : "inherit";
            const members = await runtime.addMember({
              name,
              brief,
              workspace,
              model: asOptionalString(args.model),
              reasoningEffort,
              fork: asOptionalString(args.fork),
              channels: asOptionalStringArray(args.channels),
              n: asOptionalInteger(args.n),
              tasks: asOptionalStringArray(args.tasks),
              addedBy: caller,
            });
            return {
              content: JSON.stringify(members, null, 2),
              isError: false,
              metadata: { added: members.map((m) => m.name) },
            };
          }
          case "model": {
            const model = asOptionalString(args.model);
            if (!model) {
              return { content: "Action 'model' requires a non-empty 'model'.", isError: true };
            }
            const updated = await runtime.switchModel(
              asOptionalString(args.name),
              model,
              undefined,
              caller,
            );
            return {
              content: JSON.stringify(updated, null, 2),
              isError: false,
              metadata: { updated: updated.map((m) => m.name), model },
            };
          }
          case "kill": {
            const name = asOptionalString(args.name);
            if (!name) {
              return { content: "Action 'kill' requires a non-empty 'name'.", isError: true };
            }
            const mergeRaw = asOptionalString(args.merge_back);
            const mergeBack: MergeBackStrategy =
              mergeRaw === "merge" || mergeRaw === "cherry-pick" ? mergeRaw : "none";
            const result = await runtime.killMember(name, { mergeBack, caller });
            return {
              content: JSON.stringify(result ?? { name, killed: true }, null, 2),
              isError: false,
              metadata: { killed: name },
            };
          }
          case "channel": {
            const opRaw = asOptionalString(args.op) ?? "list";
            if (
              opRaw !== "create" &&
              opRaw !== "subscribe" &&
              opRaw !== "unsubscribe" &&
              opRaw !== "list" &&
              opRaw !== "archive"
            ) {
              return {
                content: `Unsupported channel op "${opRaw}".`,
                isError: true,
              };
            }
            const res = await runtime.manageChannel({
              op: opRaw,
              channel: asOptionalString(args.channel),
              topic: asOptionalString(args.topic),
              targetMember: asOptionalString(args.name),
              caller,
            });
            return {
              content: JSON.stringify(res, null, 2),
              isError: false,
              metadata: { op: opRaw },
            };
          }
          default:
            return {
              content: `Unknown swarm action "${String(args.action)}".`,
              isError: true,
            };
        }
      } catch (err) {
        return {
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  };
}

export function createPostMessageTool(
  runtime: SwarmRuntime,
  options: CreateSwarmToolsOptions = {},
): SwarmToolDefinition {
  const defaultAgent = options.defaultAgent ?? "coordinator";
  return {
    schema: POST_MESSAGE_TOOL_SCHEMA,
    async execute(args, ctx): Promise<SwarmToolResult> {
      const text = asOptionalString(args.text);
      if (!text) {
        return { content: "post_message requires a non-empty 'text' string.", isError: true };
      }
      try {
        const message = await runtime.postMessage(ctx.agentName ?? defaultAgent, text, {
          channel: asOptionalString(args.channel),
          replyTo: asOptionalInteger(args.reply_to),
        });
        return {
          content: JSON.stringify(message),
          isError: false,
          metadata: { seq: message.seq, kind: message.kind },
        };
      } catch (err) {
        return {
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  };
}

export function createReadBoardTool(
  runtime: SwarmRuntime,
  options: CreateSwarmToolsOptions = {},
): SwarmToolDefinition {
  const defaultAgent = options.defaultAgent ?? "coordinator";
  return {
    schema: READ_BOARD_TOOL_SCHEMA,
    async execute(args, ctx): Promise<SwarmToolResult> {
      try {
        const result = await runtime.readBoard(ctx.agentName ?? defaultAgent, {
          since: asOptionalInteger(args.since),
          seqs: asOptionalIntegerArray(args.seqs),
          channel: asOptionalString(args.channel),
          limit: asOptionalInteger(args.limit),
        });
        return {
          content: JSON.stringify(result, null, 2),
          isError: false,
          metadata: { head: result.head, count: result.messages.length },
        };
      } catch (err) {
        return {
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  };
}

export function createSwarmWaitTool(
  runtime: SwarmRuntime,
  options: CreateSwarmToolsOptions = {},
): SwarmToolDefinition {
  const defaultAgent = options.defaultAgent ?? "coordinator";
  return {
    schema: SWARM_WAIT_TOOL_SCHEMA,
    async execute(args, ctx): Promise<SwarmToolResult> {
      const rawSince = args.since === undefined ? 0 : asOptionalInteger(args.since);
      if (rawSince === undefined || rawSince < 0) {
        return {
          content: "swarm_wait requires a non-negative integer 'since' sequence number.",
          isError: true,
        };
      }
      const since = rawSince;
      const mentionsOnly = typeof args.mentions_only === "boolean" ? args.mentions_only : true;
      const timeoutMs = asOptionalInteger(args.timeout_ms);
      try {
        const messages = await runtime.waitForMention(ctx.agentName ?? defaultAgent, since, {
          signal: ctx.signal,
          mentionsOnly,
          timeoutMs,
        });
        return {
          content: JSON.stringify({ messages }, null, 2),
          isError: false,
          metadata: { count: messages.length },
        };
      } catch (err) {
        return {
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  };
}

/**
 * Create the complete suite of 4 swarm plugin tools (`swarm`, `post_message`,
 * `read_board`, `swarm_wait`) ready for registration into `@zenshi/plugin-host`.
 */
export function createSwarmTools(
  runtime: SwarmRuntime,
  options: CreateSwarmToolsOptions = {},
): readonly SwarmToolDefinition[] {
  return [
    createSwarmTool(runtime, options),
    createPostMessageTool(runtime, options),
    createReadBoardTool(runtime, options),
    createSwarmWaitTool(runtime, options),
  ];
}
