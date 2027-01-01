import { once } from "node:events";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SwarmRuntime } from "../src/coordinator.js";

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { ready, open };
}

describe("Swarm worker cancellation", () => {
  let dir: string;
  let runtime: SwarmRuntime;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zenshi-swarm-cancel-"));
    runtime = new SwarmRuntime({
      repoRoot: dir,
      stateDir: path.join(dir, "state"),
      maxConcurrentWorkers: 2,
    });
    await runtime.init();
  });

  afterEach(async () => {
    await runtime.dispose();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it("kills a group without dispatching its queued workers or blocking other work", async () => {
    const active = gate();
    const started: string[] = [];
    await runtime.addMember({
      name: "build",
      brief: "Build a slice",
      n: 4,
      executor: async ({ name, signal }) => {
        started.push(name);
        if (started.length === 2) active.open();
        if (!signal.aborted) await once(signal, "abort");
      },
    });
    await active.ready;
    const other = vi.fn(async () => {});
    await runtime.addMember({ name: "review", brief: "Review", executor: other });
    expect(other).not.toHaveBeenCalled();

    const settled = runtime.waitForAllWorkers();
    const cleanup = await runtime.killMember("build");
    await settled;

    expect(started.sort()).toEqual(["build-1", "build-2"]);
    expect(other).toHaveBeenCalledOnce();
    expect(cleanup?.name).toBe("build-4");
    const members = (await runtime.roster.listMembers()).filter((m) => m.group === "build");
    expect(members.map((m) => m.state)).toEqual(["killed", "killed", "killed", "killed"]);
    for (const member of members) {
      expect(runtime.getWorkspaceHandle(member.name)).toBeUndefined();
    }
  });

  it("validates ownership before aborting all active group members together", async () => {
    const active = gate();
    const signals: AbortSignal[] = [];
    const abortedCounts: number[] = [];
    for (const [name, addedBy] of [["scan-1", "builder"], ["scan-2", "reviewer"]] as const) {
      await runtime.addMember({
        name,
        addedBy,
        brief: "Scan",
        executor: async ({ signal }) => {
          signals.push(signal);
          if (signals.length === 2) active.open();
          if (!signal.aborted) await once(signal, "abort");
          abortedCounts.push(signals.filter((s) => s.aborted).length);
        },
      });
    }
    await active.ready;
    await expect(runtime.killMember("scan", { caller: "builder" })).rejects.toThrow(
      "may only kill helpers it added",
    );
    expect(signals.every((s) => !s.aborted)).toBe(true);

    await runtime.killMember("scan");
    expect(abortedCounts).toEqual([2, 2]);
  });

  it("skips the executor when disposed during the transition to working", async () => {
    const writing = gate();
    const resume = gate();
    const update = runtime.roster.updateState.bind(runtime.roster);
    vi.spyOn(runtime.roster, "updateState").mockImplementationOnce(async (...args) => {
      writing.open();
      await resume.ready;
      return update(...args);
    });
    const executor = vi.fn(async () => {});
    await runtime.addMember({ name: "scan", brief: "Scan", executor });
    await writing.ready;

    const disposing = runtime.dispose();
    resume.open();
    await disposing;
    expect(executor).not.toHaveBeenCalled();
    expect((await runtime.roster.getMember("scan"))?.state).toBe("waiting");
  });
});
