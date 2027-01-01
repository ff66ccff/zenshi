import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SwarmRuntime } from "../src/coordinator.js";
import { SWARM_BUNDLE_MANIFEST, createSwarmTools } from "../src/tools.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zenshi-swarm-tools-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe("Swarm plugin tool suite", () => {
  it("keeps a group's reasoning effort through queueing and roster reload", async () => {
    const cwd = await makeTempDir();
    const stateDir = path.join(cwd, "state");
    const started: Array<[string, string | undefined]> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = new SwarmRuntime({
      repoRoot: cwd,
      stateDir,
      maxConcurrentWorkers: 1,
      workerExecutor: async (ctx) => {
        started.push([ctx.name, ctx.reasoningEffort]);
        await gate;
      },
    });
    try {
      const swarm = createSwarmTools(runtime).find((t) => t.schema.name === "swarm")!;
      const result = await swarm.execute(
        { action: "add", name: "review", brief: "Review", tasks: ["a", "b"], reasoningEffort: "xhigh" },
        { cwd },
      );
      expect(result.isError).toBe(false);
      const settled = runtime.waitForAllWorkers();
      release();
      await settled;
      expect(started).toEqual([
        ["review-1", "xhigh"],
        ["review-2", "xhigh"],
      ]);
      expect(swarm.schema.parameters.properties.reasoningEffort?.enum).toEqual([
        "none", "low", "medium", "high", "xhigh", "max",
      ]);
    } finally {
      release();
      await runtime.dispose();
    }

    const restored = new SwarmRuntime({ repoRoot: cwd, stateDir });
    try {
      const { members } = await restored.getStatus();
      const group = members.filter((m) => m.group === "review");
      expect(group.map((m) => m.reasoningEffort)).toEqual(["xhigh", "xhigh"]);
      expect(members.find((m) => m.name === "coordinator")).not.toHaveProperty("reasoningEffort");
    } finally {
      await restored.dispose();
    }
  });

  it("rejects invalid reasoning effort before adding any workers", async () => {
    const cwd = await makeTempDir();
    const runtime = new SwarmRuntime({ repoRoot: cwd, stateDir: path.join(cwd, "state") });
    try {
      const swarm = createSwarmTools(runtime).find((t) => t.schema.name === "swarm")!;
      for (const reasoningEffort of ["urgent", "", 1, null]) {
        const result = await swarm.execute(
          { action: "add", name: "review", brief: "Review", reasoningEffort },
          { cwd },
        );
        expect(result.isError).toBe(true);
        expect(result.content).toContain("reasoningEffort");
      }
      expect((await runtime.getStatus()).members.map((m) => m.name)).toEqual(["coordinator"]);
      const switchResult = await swarm.execute(
        { action: "model", name: "coordinator", model: "other", reasoningEffort: "low" },
        { cwd },
      );
      expect(switchResult.isError).toBe(true);
      expect(switchResult.content).toContain("reasoningEffort");
    } finally {
      await runtime.dispose();
    }
  });

  it("exposes manifest and executes swarm, post_message, read_board, and swarm_wait tools", async () => {
    const dir = await makeTempDir();
    const runtime = new SwarmRuntime({
      repoRoot: dir,
      stateDir: path.join(dir, "state"),
      defaultModel: "model-alpha",
      availableModels: ["model-alpha", "model-beta"],
      boardPollIntervalMs: 25,
    });
    await runtime.init();

    expect(SWARM_BUNDLE_MANIFEST.id).toBe("@zenshi/bundle-swarm");
    expect(SWARM_BUNDLE_MANIFEST.apiVersion).toBe("1.0");

    const tools = createSwarmTools(runtime);
    const byName = new Map(tools.map((t) => [t.schema.name, t]));
    expect([...byName.keys()]).toEqual(["swarm", "post_message", "read_board", "swarm_wait"]);

    const swarmTool = byName.get("swarm")!;
    const postTool = byName.get("post_message")!;
    const readTool = byName.get("read_board")!;
    const waitTool = byName.get("swarm_wait")!;

    const ctx = { cwd: dir, agentName: "coordinator" };

    const titleRes = await swarmTool.execute({ action: "title", title: "Tool Suite Run" }, ctx);
    expect(titleRes.isError).toBe(false);

    const modelsRes = await swarmTool.execute({ action: "models" }, ctx);
    expect(JSON.parse(modelsRes.content)).toEqual({ models: ["model-alpha", "model-beta"] });

    // Spawn sharded worker group (builder-1, builder-2)
    const addRes = await swarmTool.execute(
      {
        action: "add",
        name: "builder",
        brief: "Implement assigned slice",
        workspace: "inherit",
        tasks: ["slice-a", "slice-b"],
      },
      ctx,
    );
    expect(addRes.isError).toBe(false);
    expect(addRes.metadata?.added).toEqual(["builder-1", "builder-2"]);

    // Switch model across group by base name
    const switchRes = await swarmTool.execute(
      { action: "model", name: "builder", model: "model-beta" },
      ctx,
    );
    expect(switchRes.isError).toBe(false);
    expect(switchRes.metadata?.updated).toEqual(["builder-1", "builder-2"]);

    // Start swarm_wait for builder-1, then post a mention to wake it
    const readBefore = await readTool.execute({}, { cwd: dir, agentName: "builder-1" });
    const headBefore = Number(readBefore.metadata?.head ?? 0);

    const waitPromise = waitTool.execute(
      { since: headBefore, mentions_only: true },
      { cwd: dir, agentName: "builder-1" },
    );

    const postRes = await postTool.execute(
      { text: "@builder-1 please verify your build" },
      ctx,
    );
    expect(postRes.isError).toBe(false);

    const waited = await waitPromise;
    expect(waited.isError).toBe(false);
    const parsedWait = JSON.parse(waited.content) as { messages: Array<{ text: string }> };
    expect(parsedWait.messages.some((m) => m.text.includes("please verify your build"))).toBe(true);

    // Status and kill
    const statusRes = await swarmTool.execute({ action: "status" }, ctx);
    expect(statusRes.isError).toBe(false);
    expect(JSON.parse(statusRes.content).title).toBe("Tool Suite Run");

    const killRes = await swarmTool.execute({ action: "kill", name: "builder-2" }, ctx);
    expect(killRes.isError).toBe(false);

    // Enforce hierarchical ownership: builder-1 cannot change swarm title or kill coordinator-added sibling,
    // but CAN spawn, switch model on, and kill its own helper, and subscribe to topic channels.
    const workerCtx = { cwd: dir, agentName: "builder-1" };
    const unauthorizedTitle = await swarmTool.execute(
      { action: "title", title: "Hijacked" },
      workerCtx,
    );
    expect(unauthorizedTitle.isError).toBe(true);

    // Spawn helper seeded with builder-1 context subscribed to #api-sync
    const helperAdd = await swarmTool.execute(
      {
        action: "add",
        name: "sub-helper",
        brief: "Check types",
        fork: "builder-1",
        channels: ["api-sync"],
      },
      workerCtx,
    );
    expect(helperAdd.isError).toBe(false);
    const parsedHelpers = JSON.parse(helperAdd.content) as Array<{
      name: string;
      forkedFrom?: string;
      channels?: string[];
    }>;
    expect(parsedHelpers[0]?.forkedFrom).toBe("builder-1");
    expect(parsedHelpers[0]?.channels).toEqual(["api-sync"]);

    // Refuse @#main channel broadcast, allow @#api-sync wakeup
    const badBroadcast = await postTool.execute({ text: "@#main wake everyone" }, ctx);
    expect(badBroadcast.isError).toBe(true);

    const headBeforeChan = (await runtime.board.getHead());
    const chanWait = waitTool.execute(
      { since: headBeforeChan, mentions_only: true },
      { cwd: dir, agentName: "sub-helper" },
    );
    const chanPost = await postTool.execute(
      { text: "@#api-sync schema updated", channel: "api-sync" },
      ctx,
    );
    expect(chanPost.isError).toBe(false);
    const chanWoke = await chanWait;
    expect(chanWoke.isError).toBe(false);
    expect(chanWoke.content).toContain("schema updated");

    // Coordinator cannot be killed by helper, and builder-1 cannot be killed by sub-helper
    const unauthorizedKill = await swarmTool.execute(
      { action: "kill", name: "builder-1" },
      { cwd: dir, agentName: "sub-helper" },
    );
    expect(unauthorizedKill.isError).toBe(true);

    // Owner builder-1 CAN switch model and kill its own helper
    const helperModel = await swarmTool.execute(
      { action: "model", name: "sub-helper", model: "model-beta" },
      workerCtx,
    );
    expect(helperModel.isError).toBe(false);

    const helperKill = await swarmTool.execute(
      { action: "kill", name: "sub-helper" },
      workerCtx,
    );
    expect(helperKill.isError).toBe(false);

    // Group base-name kill from coordinator kills remaining active group members (builder-1)
    const groupKill = await swarmTool.execute({ action: "kill", name: "builder" }, ctx);
    expect(groupKill.isError).toBe(false);

    await runtime.dispose();
  });

  it("Issue #49: tracks 3 working and 5 waiting accurately when spawning 8 workers with maxConcurrentWorkers=3 and persists sessionId", async () => {
    const dir = await makeTempDir();
    const stateDir = path.join(dir, "state-concurrency");

    let activeCount = 0;
    let peakActive = 0;
    const releaseGates: Array<() => void> = [];
    const startedNames: string[] = [];
    const enqueuedNames: string[] = [];
    const subagentStatusByName = new Map<string, string>();

    const runtime = new SwarmRuntime({
      repoRoot: dir,
      stateDir,
      sessionId: "sess-issue-49",
      defaultModel: "model-alpha",
      maxConcurrentWorkers: 3,
      onWorkerEnqueued: (rec) => {
        enqueuedNames.push(rec.name);
        subagentStatusByName.set(rec.name, "waiting");
      },
      workerExecutor: async (ctx) => {
        activeCount += 1;
        peakActive = Math.max(peakActive, activeCount);
        startedNames.push(ctx.name);
        subagentStatusByName.set(ctx.name, "running");
        await new Promise<void>((resolve) => {
          releaseGates.push(resolve);
        });
        activeCount -= 1;
        subagentStatusByName.set(ctx.name, "done");
      },
    });
    await runtime.init("Issue 49 Test");

    await runtime.addMember({
      name: "worker",
      brief: "Execute sharded slice",
      workspace: "inherit",
      n: 8,
    });

    // Wait until the 3 semaphore-admitted workers have acquired slots and persisted state="working"
    const deadline = Date.now() + 3000;
    while (startedNames.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    // Give roster.updateState a tick to flush members.json
    await new Promise((r) => setTimeout(r, 40));

    expect(enqueuedNames).toHaveLength(8);
    expect(startedNames).toHaveLength(3);
    expect(peakActive).toBe(3);

    const rosterFile = await runtime.roster.load();
    expect(rosterFile.sessionId).toBe("sess-issue-49");
    const planFile = await runtime.plan.load();
    expect(planFile.sessionId).toBe("sess-issue-49");

    const workerRecords = Object.values(rosterFile.members).filter((m) => m.name !== "coordinator");
    expect(workerRecords).toHaveLength(8);
    const workingInDisk = workerRecords.filter((m) => m.state === "working");
    const waitingInDisk = workerRecords.filter((m) => m.state === "waiting");
    expect(workingInDisk).toHaveLength(3);
    expect(waitingInDisk).toHaveLength(5);

    // Subagent panel parity: 3 running + 5 waiting = 8 total
    expect([...subagentStatusByName.values()].filter((s) => s === "running")).toHaveLength(3);
    expect([...subagentStatusByName.values()].filter((s) => s === "waiting")).toHaveLength(5);

    // Release all waves until all 8 workers finish
    while (subagentStatusByName.size > 0 && [...subagentStatusByName.values()].some((s) => s !== "done")) {
      const next = releaseGates.shift();
      if (next) {
        next();
      } else {
        await new Promise((r) => setTimeout(r, 15));
      }
    }

    await runtime.waitForAllWorkers();
    expect(peakActive).toBe(3);
    expect([...subagentStatusByName.values()].every((s) => s === "done")).toBe(true);
    await runtime.dispose();
  });
});
