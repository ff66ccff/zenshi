import crypto from "node:crypto";
import { nextRunAt, parseCronExpression } from "./cron.js";
import {
  SchedulerStore,
  type ScheduledTaskRecord,
  type TaskRunRecord,
  type TaskRunStatus,
  type TaskSchedule,
  type TaskStatus,
  type TaskTriggerSource,
} from "./store.js";

/** Maximum delay accepted safely by Node's 32-bit signed timer implementation (~24.8 days). */
export const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_CRON_JITTER_MS = 30_000;
export const DEFAULT_MAX_HISTORY_ENTRIES = 50;

export interface TaskExecutionResult {
  readonly exitCode?: number;
  readonly summary?: string;
}

export interface TaskExecutionContext {
  readonly task: ScheduledTaskRecord;
  readonly runId: string;
  readonly triggeredBy: TaskTriggerSource;
  readonly signal: AbortSignal;
}

export type TaskExecutor = (
  ctx: TaskExecutionContext,
) => Promise<TaskExecutionResult | void> | TaskExecutionResult | void;

export type SchedulerEvent =
  | { readonly type: "task:added"; readonly task: ScheduledTaskRecord }
  | {
      readonly type: "task:scheduled";
      readonly taskId: string;
      readonly targetAt: string;
      readonly appliedJitterMs: number;
    }
  | { readonly type: "task:run-start"; readonly taskId: string; readonly runId: string }
  | {
      readonly type: "task:run-complete";
      readonly task: ScheduledTaskRecord;
      readonly run: TaskRunRecord;
    }
  | { readonly type: "task:paused"; readonly task: ScheduledTaskRecord }
  | { readonly type: "task:resumed"; readonly task: ScheduledTaskRecord }
  | { readonly type: "task:cancelled"; readonly task: ScheduledTaskRecord }
  | { readonly type: "task:completed"; readonly task: ScheduledTaskRecord };

export type SchedulerEventListener = (event: SchedulerEvent) => void;

export interface AddCronTaskInput {
  readonly id?: string;
  readonly name: string;
  readonly description?: string;
  readonly cron: string;
  readonly utc?: boolean;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly exactTiming?: boolean;
  readonly jitterMs?: number;
  readonly maxIterations?: number;
  readonly maxHistoryEntries?: number;
  readonly paused?: boolean;
}

export interface AddOneShotTaskInput {
  readonly id?: string;
  readonly name: string;
  readonly description?: string;
  readonly runAt?: Date | string;
  readonly delayMs?: number;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly exactTiming?: boolean;
  readonly jitterMs?: number;
  readonly maxHistoryEntries?: number;
  readonly paused?: boolean;
}

export type AddScheduledTaskInput = AddCronTaskInput | AddOneShotTaskInput;

export interface TaskSchedulerOptions {
  readonly storePath: string;
  readonly executor: TaskExecutor;
  readonly defaultJitterMs?: number;
  readonly defaultMaxHistoryEntries?: number;
  readonly now?: () => Date;
  readonly random?: () => number;
}

function isCronInput(input: AddScheduledTaskInput): input is AddCronTaskInput {
  return "cron" in input && typeof input.cron === "string";
}

/**
 * Persistent task scheduler engine supporting 5-field cron schedules, one-shot
 * timers, bounded jitter vs exact timing, `maxIterations` auto-completion,
 * pause/resume/cancel/runNow controls, run history logging, and zero timer leaks.
 */
export class TaskScheduler {
  public readonly store: SchedulerStore;

  private readonly executor: TaskExecutor;
  private readonly defaultJitterMs: number;
  private readonly defaultMaxHistoryEntries: number;
  private readonly now: () => Date;
  private readonly random: () => number;

  private readonly tasks = new Map<string, ScheduledTaskRecord>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly inFlightControllers = new Map<string, Set<AbortController>>();
  private readonly inFlightRuns = new Set<Promise<unknown>>();
  private readonly listeners = new Set<SchedulerEventListener>();

  private loaded = false;
  private running = false;

  public constructor(options: TaskSchedulerOptions) {
    this.store = new SchedulerStore(options.storePath);
    this.executor = options.executor;
    this.defaultJitterMs = Math.max(0, options.defaultJitterMs ?? DEFAULT_CRON_JITTER_MS);
    this.defaultMaxHistoryEntries = Math.max(
      1,
      options.defaultMaxHistoryEntries ?? DEFAULT_MAX_HISTORY_ENTRIES,
    );
    this.now = options.now ?? (() => new Date());
    this.random = options.random ?? (() => Math.random());
  }

  public isRunning(): boolean {
    return this.running;
  }

  public getActiveTimerCount(): number {
    return this.timers.size;
  }

  /**
   * Wait for all currently in-flight task executions (including store
   * persistence and next-run re-arming) to settle.
   */
  public async flush(): Promise<void> {
    while (this.inFlightRuns.size > 0) {
      await Promise.allSettled([...this.inFlightRuns]);
    }
  }

  public onEvent(listener: SchedulerEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: SchedulerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate observer callback errors from scheduler execution.
      }
    }
  }

  public async load(): Promise<readonly ScheduledTaskRecord[]> {
    const persisted = await this.store.load();
    this.tasks.clear();
    for (const task of persisted) {
      this.tasks.set(task.id, task);
    }
    this.loaded = true;
    return persisted;
  }

  public async start(): Promise<void> {
    if (!this.loaded) {
      await this.load();
    }
    if (this.running) {
      return;
    }
    this.running = true;

    for (const task of this.tasks.values()) {
      if (task.status === "enabled") {
        await this.armTask(task);
      }
    }
  }

  public stop(): void {
    this.running = false;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();

    for (const id of [...this.inFlightControllers.keys()]) {
      this.abortRuns(id);
    }
  }

  public dispose(): void {
    this.stop();
    this.listeners.clear();
  }

  public listTasks(): readonly ScheduledTaskRecord[] {
    return [...this.tasks.values()];
  }

  public getTask(id: string): ScheduledTaskRecord | undefined {
    return this.tasks.get(id);
  }

  public async addTask(input: AddScheduledTaskInput): Promise<ScheduledTaskRecord> {
    if (!this.loaded) {
      await this.load();
    }

    const name = input.name.trim();
    if (name.length === 0) {
      throw new Error("Scheduled task requires a non-empty name.");
    }

    const id = input.id?.trim() || `task-${crypto.randomBytes(6).toString("hex")}`;
    if (this.tasks.has(id)) {
      throw new Error(`Scheduled task "${id}" already exists.`);
    }

    const createdAt = this.now().toISOString();
    let schedule: TaskSchedule;
    let exactTiming: boolean;
    let jitterMs: number;
    let maxIterations: number | undefined;
    let initialNextRunAt: string | undefined;

    if (isCronInput(input)) {
      const parsed = parseCronExpression(input.cron);
      // Verify at least one reachable calendar run date at creation time.
      const firstRun = parsed.nextRunAt(this.now(), { utc: input.utc ?? false });
      schedule = {
        kind: "cron",
        expression: parsed.expression,
        ...(input.utc !== undefined ? { utc: input.utc } : {}),
      };
      exactTiming = input.exactTiming ?? false;
      jitterMs = exactTiming ? 0 : Math.max(0, input.jitterMs ?? this.defaultJitterMs);
      if (input.maxIterations !== undefined) {
        if (!Number.isInteger(input.maxIterations) || input.maxIterations <= 0) {
          throw new Error("maxIterations must be a positive integer.");
        }
        maxIterations = input.maxIterations;
      }
      initialNextRunAt = firstRun.toISOString();
    } else {
      let targetDate: Date;
      if (input.runAt !== undefined) {
        targetDate = input.runAt instanceof Date ? input.runAt : new Date(input.runAt);
      } else if (input.delayMs !== undefined) {
        if (!Number.isFinite(input.delayMs) || input.delayMs < 0) {
          throw new Error("One-shot task delayMs must be a non-negative finite number.");
        }
        targetDate = new Date(this.now().getTime() + input.delayMs);
      } else {
        throw new Error("One-shot task requires either 'runAt' or 'delayMs'.");
      }

      if (Number.isNaN(targetDate.getTime())) {
        throw new Error("One-shot task 'runAt' is an invalid Date.");
      }

      schedule = { kind: "once", runAt: targetDate.toISOString() };
      exactTiming = input.exactTiming ?? true;
      jitterMs = exactTiming ? 0 : Math.max(0, input.jitterMs ?? this.defaultJitterMs);
      maxIterations = 1;
      initialNextRunAt = targetDate.toISOString();
    }

    const status: TaskStatus = input.paused ? "paused" : "enabled";
    const record: ScheduledTaskRecord = {
      id,
      name,
      ...(input.description !== undefined ? { description: input.description } : {}),
      schedule,
      payload: input.payload ? { ...input.payload } : {},
      status,
      exactTiming,
      jitterMs,
      ...(maxIterations !== undefined ? { maxIterations } : {}),
      iterationCount: 0,
      maxHistoryEntries: Math.max(
        1,
        input.maxHistoryEntries ?? this.defaultMaxHistoryEntries,
      ),
      createdAt,
      updatedAt: createdAt,
      ...(status === "enabled" && initialNextRunAt !== undefined
        ? { nextRunAt: initialNextRunAt }
        : {}),
      history: [],
    };

    this.tasks.set(id, record);
    await this.store.upsert(record);
    this.emit({ type: "task:added", task: record });

    if (this.running && record.status === "enabled") {
      await this.armTask(record);
    }

    return this.tasks.get(id) ?? record;
  }

  public async pause(id: string): Promise<ScheduledTaskRecord> {
    const task = this.requireTask(id);
    if (task.status === "completed" || task.status === "cancelled") {
      throw new Error(`Cannot pause task "${id}" with status "${task.status}".`);
    }
    this.clearTaskTimer(id);
    const { nextRunAt: _omitted, ...rest } = task;
    const updated: ScheduledTaskRecord = {
      ...rest,
      status: "paused",
      updatedAt: this.now().toISOString(),
    };
    this.tasks.set(id, updated);
    await this.store.upsert(updated);
    this.emit({ type: "task:paused", task: updated });
    return updated;
  }

  public async resume(id: string): Promise<ScheduledTaskRecord> {
    const task = this.requireTask(id);
    if (task.status === "completed" || task.status === "cancelled") {
      throw new Error(`Cannot resume task "${id}" with status "${task.status}".`);
    }
    const updated: ScheduledTaskRecord = {
      ...task,
      status: "enabled",
      updatedAt: this.now().toISOString(),
    };
    this.tasks.set(id, updated);
    await this.store.upsert(updated);
    this.emit({ type: "task:resumed", task: updated });

    if (this.running) {
      await this.armTask(updated);
    }
    return this.tasks.get(id) ?? updated;
  }

  public async cancel(id: string): Promise<ScheduledTaskRecord> {
    const task = this.requireTask(id);
    this.clearTaskTimer(id);

    const { nextRunAt: _omitted, ...rest } = task;
    const updated: ScheduledTaskRecord = {
      ...rest,
      status: "cancelled",
      updatedAt: this.now().toISOString(),
    };
    this.tasks.set(id, updated);
    // Publish and queue the change before synchronous abort listeners can re-enter.
    const saved = this.store.upsert(updated);
    this.abortRuns(id);
    await saved;
    if (this.currentTask(updated)) {
      this.emit({ type: "task:cancelled", task: updated });
    }
    return updated;
  }

  public async removeTask(id: string): Promise<boolean> {
    this.clearTaskTimer(id);
    if (!this.tasks.delete(id)) return false;
    const removed = this.store.remove(id);
    this.abortRuns(id);
    await removed;
    return true;
  }

  /**
   * Immediately invoke a task on demand (even if paused or before its next
   * scheduled window), recording execution status, exit code, and duration.
   */
  public async runNow(id: string): Promise<TaskRunRecord> {
    if (!this.loaded) {
      await this.load();
    }
    const task = this.requireTask(id);
    return await this.executeTask(task.id, "manual");
  }

  private requireTask(id: string): ScheduledTaskRecord {
    const task = this.tasks.get(id);
    if (!task) {
      throw new Error(`Unknown scheduled task "${id}".`);
    }
    return task;
  }

  private abortRuns(id: string): void {
    const controllers = this.inFlightControllers.get(id);
    if (!controllers) return;
    this.inFlightControllers.delete(id);
    for (const controller of controllers) controller.abort();
  }

  private currentTask(snapshot: ScheduledTaskRecord): ScheduledTaskRecord | undefined {
    const current = this.tasks.get(snapshot.id);
    // Updates share the immutable schedule. A new task with the same id gets
    // its own schedule object, even when created in the same millisecond.
    return current?.schedule === snapshot.schedule ? current : undefined;
  }

  private clearTaskTimer(id: string): void {
    const existing = this.timers.get(id);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(id);
    }
  }

  private computeAppliedJitterMs(task: ScheduledTaskRecord): number {
    if (task.exactTiming || task.jitterMs <= 0) {
      return 0;
    }
    const sample = this.random();
    const clamped = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0;
    return Math.floor(clamped * task.jitterMs);
  }

  private computeTargetTime(task: ScheduledTaskRecord, baseDate: Date): Date | undefined {
    if (task.maxIterations !== undefined && task.iterationCount >= task.maxIterations) {
      return undefined;
    }
    if (task.schedule.kind === "once") {
      return new Date(task.schedule.runAt);
    }
    return nextRunAt(task.schedule.expression, baseDate, {
      utc: task.schedule.utc ?? false,
    });
  }

  private async armTask(snapshot: ScheduledTaskRecord): Promise<void> {
    const task = this.currentTask(snapshot);
    if (!this.running || task?.status !== "enabled") {
      return;
    }
    this.clearTaskTimer(task.id);

    const baseNow = this.now();
    const baseTarget = this.computeTargetTime(task, baseNow);
    if (baseTarget === undefined) {
      await this.markCompleted(task.id);
      return;
    }

    const appliedJitterMs = this.computeAppliedJitterMs(task);
    const targetMs = baseTarget.getTime() + appliedJitterMs;
    const targetIso = new Date(targetMs).toISOString();

    const updated: ScheduledTaskRecord = {
      ...task,
      nextRunAt: targetIso,
      updatedAt: baseNow.toISOString(),
    };
    this.tasks.set(task.id, updated);
    await this.store.upsert(updated);

    const current = this.currentTask(updated);
    if (!this.running || current?.status !== "enabled" || current.nextRunAt !== targetIso) {
      return;
    }
    this.scheduleTimerForTarget(task.id, targetMs);
    this.emit({
      type: "task:scheduled",
      taskId: task.id,
      targetAt: targetIso,
      appliedJitterMs,
    });
  }

  private scheduleTimerForTarget(taskId: string, targetMs: number): void {
    this.clearTaskTimer(taskId);
    if (!this.running) {
      return;
    }

    const remainingMs = Math.max(0, targetMs - this.now().getTime());
    if (remainingMs > MAX_SAFE_TIMEOUT_MS) {
      const intermediate = setTimeout(() => {
        this.timers.delete(taskId);
        if (!this.running) return;
        const current = this.tasks.get(taskId);
        if (!current || current.status !== "enabled") return;
        this.scheduleTimerForTarget(taskId, targetMs);
      }, MAX_SAFE_TIMEOUT_MS);
      this.timers.set(taskId, intermediate);
      return;
    }

    const timer = setTimeout(() => {
      this.timers.delete(taskId);
      if (!this.running || this.tasks.get(taskId)?.status !== "enabled") return;
      const runPromise = this.executeTask(taskId, "schedule").finally(() => {
        this.inFlightRuns.delete(runPromise);
      });
      this.inFlightRuns.add(runPromise);
    }, remainingMs);
    this.timers.set(taskId, timer);
  }

  private async markCompleted(taskId: string): Promise<ScheduledTaskRecord | undefined> {
    this.clearTaskTimer(taskId);
    const current = this.tasks.get(taskId);
    if (!current) return undefined;

    const { nextRunAt: _omitted, ...rest } = current;
    const completed: ScheduledTaskRecord = {
      ...rest,
      status: "completed",
      updatedAt: this.now().toISOString(),
    };
    this.tasks.set(taskId, completed);
    await this.store.upsert(completed);
    if (this.tasks.get(taskId) === completed) {
      this.emit({ type: "task:completed", task: completed });
    }
    return completed;
  }

  private async executeTask(
    taskId: string,
    triggeredBy: TaskTriggerSource,
  ): Promise<TaskRunRecord> {
    const task = this.requireTask(taskId);
    const runId = `run-${crypto.randomBytes(6).toString("hex")}`;
    const controller = new AbortController();
    const controllers = this.inFlightControllers.get(taskId) ?? new Set<AbortController>();
    controllers.add(controller);
    this.inFlightControllers.set(taskId, controllers);

    const startWall = this.now();
    const startPerf = performance.now();
    this.emit({ type: "task:run-start", taskId, runId });

    let status: TaskRunStatus = "success";
    let exitCode = 0;
    let summary: string | undefined;
    let errorMessage: string | undefined;

    try {
      controller.signal.throwIfAborted();
      const result = await this.executor({
        task,
        runId,
        triggeredBy,
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        status = "cancelled";
        exitCode = 130;
      } else if (result) {
        exitCode = result.exitCode ?? 0;
        summary = result.summary;
        if (exitCode !== 0) {
          status = "error";
        }
      }
    } catch (err) {
      if (controller.signal.aborted) {
        status = "cancelled";
        exitCode = 130;
        errorMessage = "Task run cancelled.";
      } else {
        status = "error";
        exitCode = 1;
        errorMessage = err instanceof Error ? err.message : String(err);
      }
    } finally {
      controllers.delete(controller);
      if (controllers.size === 0 && this.inFlightControllers.get(taskId) === controllers) {
        this.inFlightControllers.delete(taskId);
      }
    }

    const endWall = this.now();
    const durationMs = Math.max(0, Math.round(performance.now() - startPerf));
    const runRecord: TaskRunRecord = {
      runId,
      taskId,
      startedAt: startWall.toISOString(),
      finishedAt: endWall.toISOString(),
      durationMs,
      status,
      exitCode,
      ...(summary !== undefined ? { summary } : {}),
      ...(errorMessage !== undefined ? { error: errorMessage } : {}),
      triggeredBy,
    };

    const latest = this.currentTask(task);
    if (!latest) {
      return runRecord;
    }

    const nextIterationCount = latest.iterationCount + 1;
    const reachedMax =
      latest.maxIterations !== undefined && nextIterationCount >= latest.maxIterations;
    const nextHistory = [...latest.history, runRecord].slice(-latest.maxHistoryEntries);

    const baseNextStatus: TaskStatus =
      latest.status === "cancelled"
        ? "cancelled"
        : reachedMax || latest.schedule.kind === "once"
          ? "completed"
          : latest.status;

    const preserveNextRunAt =
      triggeredBy === "manual" &&
      baseNextStatus === "enabled" &&
      latest.nextRunAt !== undefined
        ? latest.nextRunAt
        : undefined;

    const { nextRunAt: _prevNextRunAt, ...latestWithoutNext } = latest;
    const updatedTask: ScheduledTaskRecord = {
      ...latestWithoutNext,
      status: baseNextStatus,
      iterationCount: nextIterationCount,
      lastRunAt: endWall.toISOString(),
      updatedAt: endWall.toISOString(),
      ...(preserveNextRunAt !== undefined ? { nextRunAt: preserveNextRunAt } : {}),
      history: nextHistory,
    };

    // Store writes are queued in call order. Publish before yielding so a
    // concurrent completion or cancellation also includes this run.
    this.tasks.set(taskId, updatedTask);
    await this.store.upsert(updatedTask);
    if (!this.currentTask(updatedTask)) return runRecord;
    this.emit({ type: "task:run-complete", task: updatedTask, run: runRecord });

    if (
      baseNextStatus === "completed" &&
      latest.status !== "completed" &&
      this.currentTask(updatedTask)?.status === "completed"
    ) {
      this.clearTaskTimer(taskId);
      this.emit({ type: "task:completed", task: updatedTask });
    } else if (this.running && baseNextStatus === "enabled" && triggeredBy === "schedule") {
      await this.armTask(updatedTask);
    }

    return runRecord;
  }
}
