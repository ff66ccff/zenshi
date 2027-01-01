import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SwarmRuntime } from "../src/coordinator.js";

describe("Swarm model cooldown wakes", () => {
  let dir: string;
  let runtime: SwarmRuntime;
  let started: string[];

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zenshi-swarm-cooldown-"));
    started = [];
    runtime = new SwarmRuntime({
      repoRoot: dir,
      stateDir: path.join(dir, "state"),
      workerExecutor: async ({ name }) => {
        started.push(name);
      },
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  });

  afterEach(async () => {
    try {
      await runtime.dispose();
    } finally {
      vi.useRealTimers();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  async function cool(model: string, seconds: number): Promise<number> {
    const name = `limit-${model}`;
    await runtime.addMember({
      name,
      model,
      brief: "trigger backoff",
      executor: async () => {
        throw new Error(`HTTP 429 retry-after: ${seconds}`);
      },
    });
    await runtime.waitForWorker(name);
    // Use the actual deadline so the random retry jitter cannot affect the test.
    return runtime.getModelThrottle(model)!.cooldownUntil;
  }

  it("dispatches a due worker when another model queues before the timer fires", async () => {
    const early = await cool("short", 1);
    const late = await cool("long", 20);
    await runtime.addMember({ name: "first", model: "short", brief: "ready first" });

    // Advance wall time without delivering the pending timer, as on a busy event loop.
    vi.setSystemTime(early);
    await runtime.addMember({ name: "second", model: "long", brief: "still cooling" });
    await runtime.waitForWorker("first");
    expect(started).toEqual(["first"]);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(late - Date.now());
    await runtime.waitForAllWorkers();
    expect(started).toEqual(["first", "second"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives the queued worker the first recovered slot before a new arrival", async () => {
    const deadline = await cool("busy", 1);
    await runtime.addMember({ name: "queued", model: "busy", brief: "older" });
    vi.setSystemTime(deadline);
    await runtime.addMember({ name: "arrival", model: "busy", brief: "newer" });

    await runtime.waitForAllWorkers();
    expect(started).toEqual(["queued", "arrival"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets other models run and retargets the wake when the earliest waiter is killed", async () => {
    await cool("short", 1);
    const late = await cool("long", 20);
    await runtime.addMember({ name: "skip", model: "short", brief: "cancel me" });
    await runtime.addMember({ name: "keep", model: "long", brief: "still cooling" });
    await runtime.addMember({ name: "free", model: "other", brief: "ready now" });
    await runtime.waitForWorker("free");
    expect(started).toEqual(["free"]);

    await runtime.killMember("skip");
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersToNextTimer();
    expect(Date.now()).toBe(late);
    await runtime.waitForAllWorkers();
    expect(started).toEqual(["free", "keep"]);
  });

  it("removes the wake when the last waiter is killed without clearing backoff", async () => {
    const deadline = await cool("busy", 1);
    await runtime.addMember({ name: "cancelled", model: "busy", brief: "cancel me" });
    expect(vi.getTimerCount()).toBe(1);
    await runtime.killMember("cancelled");
    expect(vi.getTimerCount()).toBe(0);

    await runtime.addMember({ name: "replacement", model: "busy", brief: "retry" });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(deadline - Date.now());
    await runtime.waitForAllWorkers();
    expect(started).toEqual(["replacement"]);
  });
});
