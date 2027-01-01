import { describe, expect, it } from "vitest";
import {
  AccountPool,
  collectStreamResponse,
  formatSseEvent,
  SmartRouter,
  userMessage,
  type StreamEvent,
} from "../src/index.js";

const message = (...parts: string[]) => ({
  type: "message",
  content: parts.map((text) => ({ type: "output_text", text })),
});
const reasoning = (...parts: string[]) => ({
  type: "reasoning",
  summary: parts.map((text) => ({ type: "summary_text", text })),
});
const call = (id: string, args: string) => ({
  type: "function_call",
  id: `item_${id}`,
  call_id: id,
  name: "lookup",
  arguments: args,
});

async function resume(frames: object[], output: object[], terminal: object = {}) {
  const pool = new AccountPool({
    endpoints: [
      { id: "ep", dialect: "openai-responses", baseUrl: "https://mock.invalid/v1", model: "gpt-5" },
    ],
    groups: [{ id: "group/test", strategy: "sequential", endpointIds: ["ep"] }],
  });
  const methods: string[] = [];
  const router = new SmartRouter({
    pool,
    fetch: async (_url, init) => {
      methods.push(init?.method ?? "GET");
      if (init?.method === "POST") {
        const data = [
          { type: "response.in_progress", response: { id: "resp_1" } },
          ...frames,
        ].map((frame) => formatSseEvent({ data: JSON.stringify(frame) })).join("");
        return new Response(data, { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({
        id: "resp_1", status: "completed", output,
        usage: { input_tokens: 11, output_tokens: 7 },
        ...terminal,
      });
    },
  });
  const events: StreamEvent[] = [];
  const stream = router.stream({
    model: "group/test",
    messages: [userMessage("Check")],
    persistentReasoning: true,
  });
  async function* record() {
    for await (const event of stream) {
      events.push(event);
      yield event;
    }
  }
  const result = await collectStreamResponse(record());
  expect(methods).toEqual(["POST", "GET"]);
  return { events, result };
}

describe("persistent Responses SSE followed by a terminal snapshot", () => {
  it("resumes across different chunk boundaries, including repeated text and later messages", async () => {
    const { events, result } = await resume([
      { type: "response.output_text.delta", delta: "雨" },
      { type: "response.output_text.delta", delta: "天☔" },
    ], [message("雨天", "☔雨天"), message("。")]);
    expect(events.filter((e) => e.type === "text_delta").map((e) => e.text))
      .toEqual(["雨", "天☔", "雨天", "。"]);
    expect(result).toMatchObject({
      text: "雨天☔雨天。", responseId: "resp_1", stopReason: "end_turn", usage: { input: 11, output: 7 },
    });
    expect(events.filter((e) => e.type === "usage")).toHaveLength(1);
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
  });

  it("keeps display separators out of the summary prefix and resumes text independently", async () => {
    const { result } = await resume([
      { type: "response.reasoning_summary_part.added" },
      { type: "response.reasoning_summary_text.done", text: "first" },
      { type: "response.reasoning_summary_part.added" },
      { type: "response.reasoning_summary_text.delta", delta: "sec" },
      { type: "response.output_text.delta", delta: "ans" },
    ], [reasoning("first", "second"), message("answer")]);
    expect(result.thinking).toBe("first\n\nsecond");
    expect(result.text).toBe("answer");
  });

  it("retains item-done fallback output and the incomplete stop reason", async () => {
    const { result } = await resume([
      { type: "response.output_item.done", item: reasoning("plan") },
      { type: "response.output_item.done", item: message("hello") },
    ], [reasoning("plan"), message("hello", " more")], { status: "incomplete" });
    expect(result).toMatchObject({ text: "hello more", thinking: "plan", stopReason: "max_tokens" });
  });

  it("resumes an open call once, skips a closed call and emits a new call", async () => {
    const first = call("first", '{"n":1}');
    const { events, result } = await resume([
      { type: "response.output_item.done", output_index: 0, item: first },
      { type: "response.output_item.added", output_index: 1, item: call("second", "") },
      { type: "response.function_call_arguments.delta", item_id: "item_second", delta: '{"n":' },
    ], [first, call("second", '{"n":2}'), call("third", '{"n":3}')]);
    expect(events.filter((e) => e.type === "tool_call_start").map((e) => e.id))
      .toEqual(["first", "second", "third"]);
    expect(events.filter((e) => e.type === "tool_call_delta").map((e) => e.argumentsDelta))
      .toEqual(['{"n":1}', '{"n":', "2}", '{"n":3}']);
    expect(events.filter((e) => e.type === "tool_call_end").map((e) => e.id))
      .toEqual(["first", "second", "third"]);
    expect(result.toolCalls.map((c) => c.arguments)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(result.stopReason).toBe("tool_use");
  });

  it("matches parallel calls by identity when snapshot positions change", async () => {
    const { events, result } = await resume([
      { type: "response.output_item.added", output_index: 0, item: call("a", "") },
      { type: "response.output_item.added", output_index: 1, item: call("b", "") },
      { type: "response.function_call_arguments.delta", output_index: 1, delta: '{"b":' },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"a":' },
    ], [call("b", '{"b":2}'), call("a", '{"a":1}')]);
    expect(events.filter((e) => e.type === "tool_call_end")).toMatchObject([
      { id: "b", index: 1, arguments: { b: 2 } },
      { id: "a", index: 0, arguments: { a: 1 } },
    ]);
    expect(result.toolCalls).toHaveLength(2);
  });

  it("does not replay rewritten text or argument bytes, but uses the final parsed arguments", async () => {
    const { events, result } = await resume([
      { type: "response.output_text.delta", delta: "original" },
      { type: "response.output_item.added", output_index: 1, item: call("a", "") },
      { type: "response.function_call_arguments.delta", output_index: 1, delta: '{ "n": ' },
    ], [message("revised", " text"), call("a", '{"n":7}')]);
    expect(result.text).toBe("original");
    expect(events.filter((e) => e.type === "tool_call_delta")).toHaveLength(1);
    expect(result.toolCalls).toMatchObject([{ id: "a", arguments: { n: 7 } }]);
  });

  it("retains an unmatched open call when the final snapshot contains only a new call", async () => {
    const { events, result } = await resume([
      { type: "response.output_item.added", output_index: 0, item: call("a", "") },
      { type: "response.function_call_arguments.delta", item_id: "item_a", delta: '{"n":5}' },
    ], [call("b", '{"n":6}')]);
    expect(result.toolCalls).toMatchObject([
      { id: "b", arguments: { n: 6 } },
      { id: "a", arguments: { n: 5 } },
    ]);
    expect(events.at(-1)?.type).toBe("done");
  });

  it("keeps the streamed identity when the snapshot supplies a call ID later", async () => {
    const { events, result } = await resume([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "item_a", name: "lookup" },
      },
      { type: "response.function_call_arguments.delta", item_id: "item_a", delta: '{"n":' },
    ], [call("a", '{"n":4}')]);
    expect(events.filter((e) => e.type === "tool_call_start")).toHaveLength(1);
    expect(events.filter((e) => e.type === "tool_call_end")).toMatchObject([
      { id: "item_a", arguments: { n: 4 } },
    ]);
    expect(result.toolCalls).toHaveLength(1);
  });

  it("keeps complete streamed arguments when the polled item omits them", async () => {
    const { result } = await resume([
      { type: "response.output_item.added", output_index: 0, item: call("a", "") },
      { type: "response.function_call_arguments.delta", item_id: "item_a", delta: '{"n":5}' },
    ], [{ type: "function_call", id: "item_a", name: "lookup" }]);
    expect(result.toolCalls).toMatchObject([{ id: "a", arguments: { n: 5 } }]);
  });

  it("does not replay cancelled output and still reports usage once", async () => {
    const { result, events } = await resume([
      { type: "response.output_text.delta", delta: "visible" },
    ], [message("visible discarded")], { status: "cancelled" });
    expect(result).toMatchObject({ text: "visible", stopReason: "cancelled", usage: { output: 7 } });
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(events.filter((e) => e.type === "usage")).toHaveLength(1);
  });

  it("does not replay an exact prefix or append a shorter snapshot", async () => {
    const { result } = await resume([
      { type: "response.reasoning_text.delta", delta: "one" },
      { type: "response.output_text.delta", delta: "longer" },
    ], [reasoning("one"), message("long")]);
    expect(result).toMatchObject({ text: "longer", thinking: "one", stopReason: "end_turn" });
  });

  it("leaves failed polling terminal without inventing output or success", async () => {
    const { events, result } = await resume([
      { type: "response.output_text.delta", delta: "partial" },
    ], [message("partial ignored")], { status: "failed", error: { code: "job_failed" } });
    expect(result).toMatchObject({ text: "partial", stopReason: "error", error: { code: "job_failed" } });
    expect(events.some((e) => e.type === "done")).toBe(false);
  });
});
