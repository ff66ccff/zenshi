import { describe, expect, it } from "vitest";
import type { StreamEvent } from "@zenshi/ai";
import {
  ZenshiAgent,
  type AgentEvent,
  type CoreTool,
  type StreamGeneratorFn,
  type ToolGuard,
} from "../src/index.js";

describe("Issue #54 mid-turn steering & interrupt recovery", () => {
  it("skips tool #0 cleanly when steering is already queued before tool execution starts", async () => {
    let tool0Executed = false;
    const customTool: CoreTool = {
      schema: {
        name: "probe_tool",
        description: "Test probe tool",
        parameters: { type: "object", properties: {} },
      },
      concurrency: "sequential",
      async execute() {
        tool0Executed = true;
        return { content: "ran", isError: false };
      },
    };

    let callIndex = 0;
    let agentRef: ZenshiAgent | null = null;
    const streamFn: StreamGeneratorFn = async function* (req): AsyncIterable<StreamEvent> {
      callIndex += 1;
      if (callIndex === 1) {
        yield { type: "tool_call_start", id: "tc_0", name: "probe_tool", index: 0 };
        // Enqueue steering while the assistant turn is still emitting tool #0
        agentRef!.steer("Abort tool 0 and answer directly");
        yield {
          type: "tool_call_end",
          id: "tc_0",
          name: "probe_tool",
          argumentsJson: "{}",
          arguments: {},
          index: 0,
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }

      const lastUser = req.messages.filter((m) => m.role === "user").at(-1);
      const textPart = lastUser?.content.find((p) => p.type === "text");
      const received = textPart && textPart.type === "text" ? textPart.text : "";
      yield { type: "text_delta", text: `Steered reply: ${received}` };
      yield { type: "done", stopReason: "end_turn" };
    };

    const agent = new ZenshiAgent({
      cwd: process.cwd(),
      model: "mock-model",
      streamFn,
      extraTools: [customTool],
    });
    agentRef = agent;

    const events: AgentEvent[] = [];
    agent.subscribe((ev) => {
      events.push(ev);
    });

    const summary = await agent.prompt("run probe");
    expect(tool0Executed).toBe(false);
    expect(events.some((e) => e.type === "tool_skipped" && e.id === "tc_0")).toBe(true);
    expect(events.some((e) => e.type === "steering_injected")).toBe(true);
    expect(summary.finalText).toContain("Abort tool 0 and answer directly");
  });

  it("interrupts an in-flight LLM stream when steer({ interrupt: true }) is called and immediately runs the steered turn", async () => {
    let callIndex = 0;
    let firstStreamAborted = false;
    let agentRef: ZenshiAgent | null = null;

    const streamFn: StreamGeneratorFn = async function* (req, opts): AsyncIterable<StreamEvent> {
      callIndex += 1;
      if (callIndex === 1) {
        yield { type: "text_delta", text: "Slow partial output..." };
        // Trigger interrupt steering mid-stream
        queueMicrotask(() => {
          agentRef!.steer("Switch direction immediately", { interrupt: true });
        });
        await new Promise<void>((resolve) => {
          if (opts?.signal?.aborted) {
            firstStreamAborted = true;
            resolve();
            return;
          }
          opts?.signal?.addEventListener(
            "abort",
            () => {
              firstStreamAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return;
      }

      const lastUser = req.messages.filter((m) => m.role === "user").at(-1);
      const textPart = lastUser?.content.find((p) => p.type === "text");
      const received = textPart && textPart.type === "text" ? textPart.text : "";
      yield { type: "text_delta", text: `Handled: ${received}` };
      yield { type: "done", stopReason: "end_turn" };
    };

    const agent = new ZenshiAgent({
      cwd: process.cwd(),
      model: "mock-model",
      streamFn,
    });
    agentRef = agent;

    const events: AgentEvent[] = [];
    agent.subscribe((ev) => {
      events.push(ev);
    });

    const summary = await agent.prompt("start long response");
    expect(firstStreamAborted).toBe(true);
    expect(callIndex).toBe(2);
    expect(events.some((e) => e.type === "turn_retry_reset")).toBe(true);
    expect(events.some((e) => e.type === "steering_injected")).toBe(true);
    expect(summary.stopReason).toBe("end_turn");
    expect(summary.finalText).toBe("Handled: Switch direction immediately");
  });

  it("interrupts an in-flight slow tool on steer({ interrupt: true }) and proceeds to steered turn without hanging", async () => {
    let secondToolRan = false;
    let tool1Aborted = false;
    let agentRef: ZenshiAgent | null = null;

    const slowTool: CoreTool = {
      schema: {
        name: "slow_op",
        description: "Slow interruptible tool",
        parameters: { type: "object", properties: {} },
      },
      concurrency: "sequential",
      async execute(_args, ctx) {
        queueMicrotask(() => {
          agentRef!.steer("Stop slow_op and summarize now", { interrupt: true });
        });
        await new Promise<void>((resolve) => {
          if (ctx.signal?.aborted) {
            tool1Aborted = true;
            resolve();
            return;
          }
          ctx.signal?.addEventListener(
            "abort",
            () => {
              tool1Aborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return { content: "aborted", isError: true };
      },
    };

    const secondTool: CoreTool = {
      schema: {
        name: "follow_op",
        description: "Should be skipped",
        parameters: { type: "object", properties: {} },
      },
      concurrency: "sequential",
      async execute() {
        secondToolRan = true;
        return { content: "should not run", isError: false };
      },
    };

    let callIndex = 0;
    const streamFn: StreamGeneratorFn = async function* (req): AsyncIterable<StreamEvent> {
      callIndex += 1;
      if (callIndex === 1) {
        yield { type: "tool_call_start", id: "tc_slow", name: "slow_op", index: 0 };
        yield {
          type: "tool_call_end",
          id: "tc_slow",
          name: "slow_op",
          argumentsJson: "{}",
          arguments: {},
          index: 0,
        };
        yield { type: "tool_call_start", id: "tc_next", name: "follow_op", index: 1 };
        yield {
          type: "tool_call_end",
          id: "tc_next",
          name: "follow_op",
          argumentsJson: "{}",
          arguments: {},
          index: 1,
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }

      const lastUser = req.messages.filter((m) => m.role === "user").at(-1);
      const textPart = lastUser?.content.find((p) => p.type === "text");
      const received = textPart && textPart.type === "text" ? textPart.text : "";
      yield { type: "text_delta", text: `Recovered: ${received}` };
      yield { type: "done", stopReason: "end_turn" };
    };

    const agent = new ZenshiAgent({
      cwd: process.cwd(),
      model: "mock-model",
      streamFn,
      extraTools: [slowTool, secondTool],
    });
    agentRef = agent;

    const events: AgentEvent[] = [];
    agent.subscribe((ev) => {
      events.push(ev);
    });

    const summary = await agent.prompt("run tools");
    expect(tool1Aborted).toBe(true);
    expect(secondToolRan).toBe(false);
    expect(events.some((e) => e.type === "tool_skipped" && e.id === "tc_next")).toBe(true);
    expect(events.some((e) => e.type === "steering_injected")).toBe(true);
    expect(summary.finalText).toBe("Recovered: Stop slow_op and summarize now");
  });

  it("skips tool dispatch when interrupt steering arrives during async guard preparation", async () => {
    const executedTools: string[] = [];
    let agentRef: ZenshiAgent | null = null;
    let guardSteered = false;
    let guardSawAbort = false;

    const probeTool: CoreTool = {
      schema: {
        name: "preflight_probe",
        description: "Probe tool for pre-dispatch steering.",
        parameters: { type: "object", properties: {} },
      },
      concurrency: "parallel",
      async execute() {
        executedTools.push("preflight_probe");
        return { content: "ran", isError: false };
      },
    };

    const guard: ToolGuard = {
      async beforeToolCall(ctx) {
        if (!guardSteered && ctx.toolName === "preflight_probe") {
          guardSteered = true;
          await Promise.resolve();
          agentRef!.steer("Stop before dispatch and answer directly", { interrupt: true });
          guardSawAbort = ctx.signal?.aborted === true;
        }
        return { action: "allow" };
      },
    };

    let callIndex = 0;
    const streamFn: StreamGeneratorFn = async function* (req): AsyncIterable<StreamEvent> {
      callIndex += 1;
      if (callIndex === 1) {
        yield {
          type: "tool_call_end",
          id: "tc_preflight_0",
          name: "preflight_probe",
          argumentsJson: "{}",
          arguments: {},
        };
        yield {
          type: "tool_call_end",
          id: "tc_preflight_1",
          name: "preflight_probe",
          argumentsJson: "{}",
          arguments: {},
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }

      const lastUser = req.messages.filter((m) => m.role === "user").at(-1);
      const textPart = lastUser?.content.find((p) => p.type === "text");
      const received = textPart && textPart.type === "text" ? textPart.text : "";
      yield { type: "text_delta", text: `Recovered: ${received}` };
      yield { type: "done", stopReason: "end_turn" };
    };

    const agent = new ZenshiAgent({
      cwd: process.cwd(),
      model: "mock-model",
      streamFn,
      extraTools: [probeTool],
      toolGuard: guard,
    });
    agentRef = agent;

    const events: AgentEvent[] = [];
    agent.subscribe((event) => {
      events.push(event);
    });

    const summary = await agent.prompt("run preflight probe");

    expect(executedTools).toEqual([]);
    expect(guardSawAbort).toBe(true);
    expect(
      events
        .filter((event) => event.type === "tool_execution_end")
        .map((event) => event.id),
    ).toEqual(["tc_preflight_0", "tc_preflight_1"]);
    expect(
      events
        .filter((event) => event.type === "tool_execution_end")
        .every((event) => event.result.isError),
    ).toBe(true);
    expect(events.some((event) => event.type === "steering_injected")).toBe(true);
    expect(summary.finalText).toBe("Recovered: Stop before dispatch and answer directly");
  });

  it("wakes idle agent when steer({ wakeIfIdle: true }) is invoked", async () => {
    const streamFn: StreamGeneratorFn = async function* (req): AsyncIterable<StreamEvent> {
      const lastUser = req.messages.filter((m) => m.role === "user").at(-1);
      const textPart = lastUser?.content.find((p) => p.type === "text");
      const received = textPart && textPart.type === "text" ? textPart.text : "";
      yield { type: "text_delta", text: `Woke: ${received}` };
      yield { type: "done", stopReason: "end_turn" };
    };

    const agent = new ZenshiAgent({
      cwd: process.cwd(),
      model: "mock-model",
      streamFn,
    });

    const seenFinals: string[] = [];
    agent.subscribe((ev) => {
      if (ev.type === "agent_end") {
        seenFinals.push(ev.summary.finalText);
      }
    });

    agent.steer("Run immediately when idle", { wakeIfIdle: true });
    await agent.waitForIdle();
    expect(seenFinals).toEqual(["Woke: Run immediately when idle"]);
    expect(agent.pendingSteeringCount).toBe(0);
  });

  it("supports onBeforeStep prompt injection and step cancellation", async () => {
    let observedPrompt = "";
    const streamFn: StreamGeneratorFn = async function* (req): AsyncIterable<StreamEvent> {
      observedPrompt = req.messages
        .filter((m) => m.role === "user")
        .flatMap((m) => m.content.filter((p) => p.type === "text").map((p) => p.text))
        .join("\n");
      yield { type: "text_delta", text: "ok" };
      yield { type: "done", stopReason: "end_turn" };
    };

    const injectedAgent = new ZenshiAgent({
      cwd: process.cwd(),
      model: "mock-model",
      streamFn,
      onBeforeStep: () => ({ injectPrompt: "INJECTED_STEP_DIRECTIVE" }),
    });
    const res1 = await injectedAgent.prompt("hello");
    expect(res1.finalText).toBe("ok");
    expect(observedPrompt).toContain("INJECTED_STEP_DIRECTIVE");

    const cancelledAgent = new ZenshiAgent({
      cwd: process.cwd(),
      model: "mock-model",
      streamFn,
      onBeforeStep: () => ({ cancel: true, reason: "step limit reached" }),
    });
    const res2 = await cancelledAgent.prompt("hello");
    expect(res2.stopReason).toBe("cancelled");
  });
});
