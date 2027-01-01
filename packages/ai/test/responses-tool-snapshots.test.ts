import { describe, expect, it } from "vitest";
import { collectStreamResponse, type StreamEvent } from "../src/ir.js";
import {
  openaiChatTranslator,
  openaiResponsesTranslator,
} from "../src/translators/index.js";

const item = { type: "function_call", id: "fc_read", call_id: "call_read", name: "read" };
const added = { type: "response.output_item.added", output_index: 0, item };
const args = '{"path":"文档.ts"}';
const complete = { ...item, arguments: args };

function delta(value: string, itemId = item.id) {
  return { type: "response.function_call_arguments.delta", item_id: itemId, delta: value };
}

function terminal(...output: object[]) {
  return { type: "response.completed", response: { id: "resp_final", output } };
}

function decode(...frames: object[]) {
  async function* stream() {
    for (const frame of frames) yield { data: JSON.stringify(frame) };
  }
  return openaiResponsesTranslator.decodeStream(stream());
}

async function events(...frames: object[]) {
  const result: StreamEvent[] = [];
  for await (const event of decode(...frames)) result.push(event);
  return result;
}

const argumentsDone = {
  type: "response.function_call_arguments.done",
  item_id: item.id,
  arguments: args,
};
const itemDone = { type: "response.output_item.done", output_index: 0, item: complete };

describe("Responses SSE function call snapshots", () => {
  it.each([
    ["arguments.done", [argumentsDone, itemDone, terminal(complete)]],
    ["output_item.done", [itemDone, terminal(complete)]],
    ["response.completed", [terminal(complete)]],
  ] as const)("forwards only the missing suffix at %s", async (_, frames) => {
    const result = await events(added, delta('{"path":'), delta('"文'), ...frames);
    expect(result).toEqual([
      { type: "tool_call_start", id: item.call_id, name: item.name, index: 0 },
      ...['{"path":', '"文', '档.ts"}'].map((argumentsDelta) => ({
        type: "tool_call_delta", id: item.call_id, argumentsDelta, index: 0,
      })),
      {
        type: "tool_call_end", id: item.call_id, name: item.name, index: 0,
        argumentsJson: args, arguments: { path: "文档.ts" },
      },
      { type: "done", responseId: "resp_final", stopReason: "tool_use" },
    ]);
  });

  it("delivers snapshot-only arguments through the Chat streaming encoder", async () => {
    const chat = openaiChatTranslator.encodeStream(decode(added, terminal(complete)), {
      model: "local", responseId: "chat_test",
    });
    const response = await collectStreamResponse(openaiChatTranslator.decodeStream(chat));
    expect(response.toolCalls).toMatchObject([
      { id: item.call_id, name: item.name, arguments: { path: "文档.ts" } },
    ]);
    expect(response.stopReason).toBe("tool_use");
  });

  it("matches reordered parallel calls by call ID or item ID", async () => {
    const other = { ...item, id: "fc_next", call_id: "call_next" };
    const response = await collectStreamResponse(decode(
      added,
      { ...added, output_index: 1, item: other },
      delta('{"path":"b', other.id), delta('{"path":"文'),
      terminal(
        { type: other.type, name: other.name, call_id: other.call_id, arguments: '{"path":"b.ts"}' },
        { type: item.type, id: item.id, name: item.name, arguments: args },
      ),
    ));
    expect(response.toolCalls).toHaveLength(2);
    expect(response.toolCalls).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: item.call_id, arguments: { path: "文档.ts" } }),
      expect.objectContaining({ id: other.call_id, arguments: { path: "b.ts" } }),
    ]));
  });

  it("keeps a new snapshot-only call distinct from a streamed call at the same position", async () => {
    const other = { ...item, id: "fc_other", call_id: "call_other", arguments: '{"path":"b"}' };
    const result = await events(added, delta('{"path":'), terminal(other, complete));
    expect(result.filter((event) => event.type === "tool_call_start")).toMatchObject([
      { id: item.call_id, index: 0 },
      { id: other.call_id, index: 1 },
    ]);
    expect(result.filter((event) => event.type === "tool_call_end")).toMatchObject([
      { id: other.call_id, index: 1, arguments: { path: "b" } },
      { id: item.call_id, index: 0, arguments: { path: "文档.ts" } },
    ]);
  });

  it("preserves a generated ID when the item only gains identifiers at completion", async () => {
    const result = await events(
      { ...added, item: { type: item.type, name: item.name } },
      itemDone, terminal({ type: "message", content: [] }, complete),
    );
    expect(result.map((event) => event.type)).toEqual([
      "tool_call_start", "tool_call_delta", "tool_call_end", "done",
    ]);
    expect(result[0]).toMatchObject({ id: "call_0" });
    expect(result[2]).toMatchObject({ id: "call_0", argumentsJson: args });
  });

  it("keeps incomplete stop and usage metadata when only the index matches", async () => {
    const result = await events(added, delta('{"path":'), {
      type: "response.incomplete",
      response: {
        output: [{ type: item.type, arguments: args }],
        incomplete_details: { reason: "content_filter" },
        usage: { input_tokens: 7, output_tokens: 4 },
      },
    });
    expect(result.map((event) => event.type)).toEqual([
      "tool_call_start", "tool_call_delta", "tool_call_delta", "tool_call_end", "usage", "done",
    ]);
    expect(result[3]).toMatchObject({ id: item.call_id, argumentsJson: args });
    const usage = { input: 7, output: 4 };
    expect(result[4]).toMatchObject({ usage });
    expect(result[5]).toMatchObject({ stopReason: "content_filter", usage });
  });

  it("does not replay a completed call on late deltas or repeated item events", async () => {
    const result = await events(
      added, delta(args), argumentsDone, delta("late"), added, itemDone, terminal(complete),
    );
    expect(result.map((event) => event.type)).toEqual([
      "tool_call_start", "tool_call_delta", "tool_call_end", "done",
    ]);
  });

  it("uses the final JSON without splicing an incompatible snapshot into streamed bytes", async () => {
    const result = await events(added, delta('{"path":"old'), terminal(complete));
    expect(result.map((event) => event.type)).toEqual([
      "tool_call_start", "tool_call_delta", "tool_call_end", "done",
    ]);
    expect(result[2]).toMatchObject({ argumentsJson: args, arguments: { path: "文档.ts" } });
  });

  it("preserves complete streamed arguments if a snapshot has no argument string", async () => {
    const result = await events(added, delta(args), terminal(item));
    expect(result.map((event) => event.type)).toEqual([
      "tool_call_start", "tool_call_delta", "tool_call_end", "done",
    ]);
    expect(result[2]).toMatchObject({ argumentsJson: args });
  });
});
