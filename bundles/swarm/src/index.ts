/**
 * `@zenshi/bundle-swarm` — Multi-agent append-only message board, overview
 * state stores (`members.json` & `plan.json`), Git worktree isolator, stall
 * monitor, coordinator runtime, and plugin tool suite.
 */

export {
  DEFAULT_BOARD_CHANNEL,
  DEFAULT_READ_LIMIT,
  MAX_READ_LIMIT,
  SwarmBoard,
  isDoneMessage,
  isStallMessage,
  matchesMemberMention,
  parseMentions,
  type AppendBoardMessageInput,
  type BoardMention,
  type BoardMentionType,
  type BoardMessage,
  type BoardMessageKind,
  type ReadBoardOptions,
  type ReadBoardResult,
  type SwarmBoardOptions,
  type WaitForMentionOptions,
} from "./board.js";

export {
  MemberRosterStore,
  validateWorkerName,
  type MemberState,
  type SwarmChannelRecord,
  type SwarmMemberRecord,
  type SwarmMembersFile,
  type SwarmReasoningEffort,
  type UpdateMemberStateOptions,
  type UpsertMemberInput,
  type WorkspaceMode,
} from "./members.js";

export {
  PlanStateStore,
  createEmptyPlanState,
  validatePlanState,
  type AddScreenshotInput,
  type PlanGoal,
  type PlanScreenshot,
  type PlanTask,
  type PlanTaskStatus,
  type PlanThread,
  type SavePlanInput,
  type SwarmPlanState,
} from "./plan-state.js";

export {
  DEFAULT_BRANCH_PREFIX,
  GitWorktreeIsolator,
  WORKTREE_INCLUDE_FILENAME,
  applyWorktreeInclude,
  isPathWithinRoot,
  parseWorktreeListPorcelain,
  validateIncludePattern,
  type CleanupWorkspaceOptions,
  type CleanupWorkspaceResult,
  type GitCommandResult,
  type GitWorktreeInfo,
  type GitWorktreeIsolatorOptions,
  type MergeBackStrategy,
  type ProvisionWorkspaceOptions,
  type ProvisionedWorkspace,
  type WorktreeDiffSummary,
  type WorktreeIncludeResult,
} from "./worktree.js";

export {
  StallMonitor,
  type StallCheckResult,
  type StallDiagnosisKind,
  type StallMonitorOptions,
} from "./monitor.js";

export {
  SwarmRuntime,
  type AddMemberOptions,
  type KillMemberOptions,
  type SwarmRuntimeOptions,
  type SwarmStatusSnapshot,
  type WorkerContext,
  type WorkerExecutor,
} from "./coordinator.js";

export {
  POST_MESSAGE_TOOL_SCHEMA,
  READ_BOARD_TOOL_SCHEMA,
  SWARM_BUNDLE_MANIFEST,
  SWARM_TOOL_SCHEMA,
  SWARM_WAIT_TOOL_SCHEMA,
  createPostMessageTool,
  createReadBoardTool,
  createSwarmTool,
  createSwarmTools,
  createSwarmWaitTool,
  type CreateSwarmToolsOptions,
  type SwarmBundleManifest,
  type SwarmJsonSchemaProperty,
  type SwarmToolDefinition,
  type SwarmToolExecutionContext,
  type SwarmToolParameterSchema,
  type SwarmToolResult,
  type SwarmToolSchema,
} from "./tools.js";
