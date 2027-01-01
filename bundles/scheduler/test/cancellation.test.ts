import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskScheduler, type TaskExecutor } from "../src/scheduler.js";

const cron = { name: "recurring", cron: "* * * * *", utc: true, exactTiming: true };
let dir: string;
let scheduler: TaskScheduler;

async function setup(executor: TaskExecutor): Promise<void> {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zenshi-cancel-"));
  vi.useFakeTimers({ now: new Date("2026-06-01T12:00:00Z") });
  scheduler = new TaskScheduler({ storePath: path.join(dir, "tasks.json"), executor });
  await scheduler.load();
}

afterEach(async () => {
  scheduler.dispose();
  vi.useRealTimers();
  await fsp.rm(dir, { recursive: true, force: true });
});

describe("TaskScheduler cancellation", () => {
  it.each(["cancel", "remove", "stop"] as const)(
    "%s signals all overlapping runs and isolates their late results",
    async (action) => {
      const signals: AbortSignal[] = [];
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      await setup(({ signal }) => {
        signals.push(signal);
        return pending;
      });
      await scheduler.start();
      await scheduler.addTask({ ...cron, id: "a" });
      await scheduler.addTask({ id: "b", name: "other", delayMs: 120_000 });
      vi.advanceTimersByTime(60_000);
      const manual = scheduler.runNow("a");
      const other = scheduler.runNow("b");

      if (action === "stop") {
        scheduler.stop();
      } else if (action === "remove") {
        await scheduler.removeTask("a");
        await scheduler.addTask({ id: "a", name: "replacement", delayMs: 90_000 });
      } else {
        await scheduler.cancel("a");
      }
      const aborted = signals.map((signal) => signal.aborted);
      release();
      const [run, unrelated] = await Promise.all([manual, other]);
      await scheduler.flush();

      expect(aborted).toEqual([true, true, action === "stop"]);
      expect(run).toMatchObject({ status: "cancelled", exitCode: 130 });
      expect(unrelated.status).toBe(action === "stop" ? "cancelled" : "success");
      const task = scheduler.getTask("a");
      expect(await scheduler.store.get("a")).toEqual(task);
      if (action === "remove") {
        expect(task).toMatchObject({ name: "replacement", status: "enabled", history: [] });
        expect(scheduler.getActiveTimerCount()).toBe(1);
      } else {
        expect(task?.status).toBe(action === "stop" ? "enabled" : "cancelled");
        expect(task?.iterationCount).toBe(2);
        expect(task?.history.map((entry) => entry.status)).toEqual(["cancelled", "cancelled"]);
        expect(scheduler.getActiveTimerCount()).toBe(0);
      }
    },
  );

  it("honors cancellation from run-start before invoking the executor", async () => {
    const execute = vi.fn();
    await setup(execute);
    await scheduler.addTask({ ...cron, id: "a" });
    let cancellation: Promise<unknown> | undefined;
    scheduler.onEvent((event) => {
      if (event.type === "task:run-start") cancellation = scheduler.cancel(event.taskId);
    });
    const run = await scheduler.runNow("a");
    await cancellation;
    expect(execute).not.toHaveBeenCalled();
    expect(run).toMatchObject({ status: "cancelled", exitCode: 130 });
    expect(await scheduler.store.get("a")).toMatchObject({ status: "cancelled", history: [run] });
  });

  it.each(["task:scheduled", "task:run-complete"] as const)(
    "does not arm a cancelled task after a %s listener returns",
    async (eventType) => {
      const execute = vi.fn();
      await setup(execute);
      await scheduler.addTask({ ...cron, id: "a" });
      let cancellation: Promise<unknown> | undefined;
      scheduler.onEvent((event) => {
        if (event.type === eventType) cancellation = scheduler.cancel("a");
      });
      await scheduler.start();
      if (eventType === "task:run-complete") {
        vi.advanceTimersByTime(60_000);
        await scheduler.flush();
      }
      await cancellation;
      expect(scheduler.getActiveTimerCount()).toBe(0);
      vi.advanceTimersByTime(60_000);
      await scheduler.flush();
      expect(execute).toHaveBeenCalledTimes(eventType === "task:scheduled" ? 0 : 1);
      expect(scheduler.getTask("a")?.status).toBe("cancelled");
      expect(await scheduler.store.get("a")).toEqual(scheduler.getTask("a"));
    },
  );

  it("keeps cancellation authoritative while start is persisting the first timer", async () => {
    await setup(vi.fn());
    await scheduler.addTask({ ...cron, id: "a" });
    await Promise.all([scheduler.start(), scheduler.cancel("a")]);
    expect(scheduler.getActiveTimerCount()).toBe(0);
    expect(scheduler.getTask("a")?.status).toBe("cancelled");
    expect(await scheduler.store.get("a")).toEqual(scheduler.getTask("a"));
  });

  it("retains the finished run when cancellation races its history write", async () => {
    await setup(() => ({ summary: "finished" }));
    await scheduler.start();
    await scheduler.addTask({ ...cron, id: "a" });
    const upsert = scheduler.store.upsert.bind(scheduler.store);
    let cancellation: Promise<unknown> | undefined;
    vi.spyOn(scheduler.store, "upsert").mockImplementationOnce((task) => {
      const write = upsert(task);
      cancellation = scheduler.cancel(task.id);
      return write;
    });
    vi.advanceTimersByTime(60_000);
    await scheduler.flush();
    await cancellation;
    expect(scheduler.getTask("a")).toMatchObject({
      status: "cancelled",
      history: [{ status: "success", summary: "finished" }],
    });
    expect(scheduler.getActiveTimerCount()).toBe(0);
    expect(await scheduler.store.get("a")).toEqual(scheduler.getTask("a"));
  });

  it("does not restore a task removed by a synchronous abort listener", async () => {
    let removal: Promise<boolean> | undefined;
    await setup(({ signal }) => {
      return new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          removal = scheduler.removeTask("a");
          resolve();
        }, { once: true });
      });
    });
    await scheduler.addTask({ ...cron, id: "a" });
    const run = scheduler.runNow("a");
    await scheduler.cancel("a");
    expect(await removal).toBe(true);
    expect((await run).status).toBe("cancelled");
    expect(scheduler.getTask("a")).toBeUndefined();
    expect(await scheduler.store.get("a")).toBeUndefined();
  });
});
