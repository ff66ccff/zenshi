import { describe, expect, it } from "vitest";
import { buildSessionContext } from "@zenshi/session";
import { ZenshiAgent, type AgentEvent, type ZenshiAgentOptions } from "../src/index.js";

function createAgent(options: Pick<ZenshiAgentOptions, "maxTurns" | "onStopGate">) {
  const requests: string[] = [];
  const events: AgentEvent[] = [];
  const errors: string[] = [];
  const agent = new ZenshiAgent({
    cwd: process.cwd(),
    model: "mock/model",
    ...options,
    streamFn: async function* (request) {
      const part = request.messages.at(-1)?.content[0];
      if (part?.type !== "text") throw new Error("Expected a text prompt");
      requests.push(part.text);
      yield { type: "text_delta", text: "answer" };
      yield { type: "done", stopReason: "end_turn" };
    },
  });
  agent.subscribe((event) => {
    if (event.type === "error") errors.push(event.error.code);
    if (event.type === "followup_started" || event.type === "steering_injected") {
      events.push(event);
    }
  });
  return { agent, requests, events, errors };
}

describe("turn queues at settlement", () => {
  it("keeps unstarted follow-ups in FIFO order across a turn limit", async () => {
    const { agent, requests, events } = createAgent({ maxTurns: 2 });
    agent.followUp("first");
    agent.followUp("second");
    agent.followUp("third");

    const summary = await agent.prompt("start");

    expect(summary.stopReason).toBe("end_turn");
    expect(requests).toEqual(["start", "first"]);
    expect(agent.listQueuedTurns().followUp).toEqual(["second", "third"]);
    expect(events).toEqual([{ type: "followup_started", text: "first" }]);
    expect(buildSessionContext(agent.session).messages.map((m) => m.role)).toEqual([
      "user", "assistant", "user", "assistant",
    ]);

    await agent.prompt("resume");
    expect(requests).toEqual(["start", "first", "resume", "second"]);
    expect(agent.listQueuedTurns().followUp).toEqual(["third"]);
  });

  it.each(["text_delta", "turn_end"] as const)(
    "keeps steering received at the final %s out of the session",
    async (boundary) => {
      const { agent, requests, events, errors } = createAgent({ maxTurns: 1 });
      agent.subscribe((event) => {
        if (event.type === boundary) agent.steer("redirect", { interrupt: true });
      });

      const summary = await agent.prompt("start");

      expect(agent.listQueuedTurns().steering).toEqual(["redirect"]);
      expect(requests).toEqual(["start"]);
      expect(events).toEqual([]);
      const roles = buildSessionContext(agent.session).messages.map((m) => m.role);
      expect(roles).toEqual(boundary === "text_delta" ? ["user"] : ["user", "assistant"]);
      expect(errors).toEqual(boundary === "text_delta" ? ["MAX_TURNS_EXCEEDED"] : []);
      expect(summary.stopReason).toBe(boundary === "text_delta" ? "error" : "end_turn");
    },
  );

  it("finishes the last tool exchange before leaving steering pending", async () => {
    const agent = new ZenshiAgent({
      cwd: process.cwd(),
      model: "mock/model",
      maxTurns: 1,
      streamFn: async function* () {
        yield {
          type: "tool_call_end",
          id: "read-1",
          name: "read",
          argumentsJson: "{}",
          arguments: {},
        };
        yield { type: "done", stopReason: "tool_use" };
      },
    });
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end") agent.steer("redirect");
    });

    const summary = await agent.prompt("start");

    expect(summary.stopReason).toBe("error");
    expect(agent.listQueuedTurns().steering).toEqual(["redirect"]);
    expect(agent.session.getBranch()).toMatchObject([
      { role: "user" },
      { role: "assistant", toolCalls: [{ id: "read-1" }] },
      { role: "tool_result", toolCallId: "read-1" },
    ]);
  });

  it("runs follow-ups arriving during a stop gate before going idle", async () => {
    const gates: number[] = [];
    const { agent, requests, events } = createAgent({
      onStopGate: async ({ totalTurns }) => {
        gates.push(totalTurns);
        if (totalTurns === 1) {
          await Promise.resolve();
          agent.followUp("first");
          agent.followUp("second");
        }
      },
    });

    await agent.prompt("start");

    expect(requests).toEqual(["start", "first", "second"]);
    expect(events).toEqual([
      { type: "followup_started", text: "first" },
      { type: "followup_started", text: "second" },
    ]);
    expect(gates).toEqual([1, 3]);
    expect(agent.pendingFollowUpCount).toBe(0);
  });

  it("prioritizes late steering and leaves a follow-up pending at the cap", async () => {
    const { agent, requests, events } = createAgent({
      maxTurns: 2,
      onStopGate: async () => {
        agent.followUp("later");
        agent.steer("redirect");
        return { continueTurn: false };
      },
    });

    await agent.prompt("start");

    expect(requests).toEqual(["start", "redirect"]);
    expect(agent.listQueuedTurns()).toEqual({ steering: [], followUp: ["later"] });
    expect(events).toEqual([{ type: "steering_injected", text: "redirect", texts: ["redirect"] }]);
  });

  it("keeps a requested gate continuation ahead of late follow-ups", async () => {
    const { agent, requests } = createAgent({
      onStopGate: async ({ totalTurns }) => {
        if (totalTurns === 1) {
          agent.followUp("later");
          return { continueTurn: true, continuePrompt: " verify " };
        }
      },
    });

    await agent.prompt("start");

    expect(requests).toEqual(["start", "verify", "later"]);
    expect(agent.pendingFollowUpCount).toBe(0);
  });

  it("does not consume queued input after external cancellation during a stop gate", async () => {
    const controller = new AbortController();
    const { agent, requests, events } = createAgent({
      onStopGate: async () => {
        agent.followUp("later");
        agent.steer("redirect");
        controller.abort();
        return { continueTurn: true, continuePrompt: "verify" };
      },
    });

    const summary = await agent.prompt("start", { signal: controller.signal });

    expect(summary.stopReason).toBe("cancelled");
    expect(requests).toEqual(["start"]);
    expect(events).toEqual([]);
    expect(agent.listQueuedTurns()).toEqual({ steering: ["redirect"], followUp: ["later"] });
  });
});
