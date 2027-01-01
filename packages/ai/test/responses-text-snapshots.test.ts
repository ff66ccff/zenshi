import { describe, expect, it } from "vitest";
import { collectStreamResponse } from "../src/ir.js";
import { openaiChatTranslator, openaiResponsesTranslator } from "../src/translators/index.js";

const first = { item_id: "m1", output_index: 0, content_index: 0 };
const part = (text: string) => ({ type: "output_text", text });
const message = (id: string, ...texts: string[]) => ({
  type: "message", id, content: texts.map(part),
});
const delta = (text: string) => ({ type: "response.output_text.delta", ...first, delta: text });
const textDone = (text: string) => ({ type: "response.output_text.done", ...first, text });
const completed = (...output: object[]) => ({ type: "response.completed", response: { output } });

function decode(...frames: object[]) {
  async function* stream() {
    for (const frame of frames) yield { data: JSON.stringify(frame) };
  }
  return openaiResponsesTranslator.decodeStream(stream());
}

async function chunks(...frames: object[]) {
  const result: string[] = [];
  for await (const event of decode(...frames)) {
    if (event.type === "text_delta") result.push(event.text);
  }
  return result;
}

describe("Responses SSE text snapshots", () => {
  const full = "第 1 行\n完成";
  const item = message("m1", full);
  const partDone = { type: "response.content_part.done", ...first, part: part(full) };
  const itemDone = { type: "response.output_item.done", output_index: 0, item };

  it.each([
    ["output_text.done", [textDone(full), completed()]],
    ["content_part.done", [partDone, completed()]],
    ["output_item.done", [itemDone, completed()]],
    ["response.completed", [completed(item)]],
  ] as const)("streams the missing suffix at %s", async (_, frames) => {
    expect(await chunks(delta("第 "), delta("1"), ...frames)).toEqual(["第 ", "1", " 行\n完成"]);
  });

  it("emits a snapshot without deltas immediately and only once across completion levels", async () => {
    const stream = decode(
      textDone(full),
      { type: "response.reasoning_summary_text.delta", delta: "next" },
      partDone, itemDone, completed(item),
    );
    const events = [];
    for await (const event of stream) events.push(event);
    expect(events).toEqual([
      { type: "text_delta", text: full },
      { type: "thinking_delta", thinking: "next" },
      { type: "done", stopReason: "end_turn" },
    ]);
  });

  it("isolates content indices and later messages even when they have identical text", async () => {
    const multi = message("m1", "A", "A", "B");
    expect(await chunks(
      delta("A"),
      { ...partDone, content_index: 1, part: part("A") },
      { ...itemDone, item: multi },
      completed(multi, message("m2", "A")),
    )).toEqual(["A", "A", "B", "A"]);
  });

  it("recovers all messages from a terminal frame through the Chat streaming encoder", async () => {
    const stream = decode(completed(message("m1", "one", " "), message("m2", "two")));
    const chat = openaiChatTranslator.encodeStream(stream, { responseId: "r", model: "test" });
    const result = await collectStreamResponse(openaiChatTranslator.decodeStream(chat));
    expect(result.text).toBe("one two");
    expect(result.stopReason).toBe("end_turn");
  });

  it("keeps text, reasoning and function calls separate in a mixed response", async () => {
    const call = { type: "function_call", id: "fn", call_id: "c", name: "read", arguments: "{}" };
    const result = await collectStreamResponse(decode(
      delta("lo"),
      { type: "response.content_part.done", ...first, part: { type: "refusal", text: "skip" } },
      { type: "response.output_item.done", output_index: 1, item: call },
      completed(
        message("m1", "look"), call,
        { type: "reasoning", summary: [{ text: "plan" }] },
        message("m2", " up"),
      ),
    ));
    expect(result).toMatchObject({
      text: "look up",
      thinking: "plan",
      toolCalls: [{ id: "c", name: "read", arguments: {} }],
      stopReason: "tool_use",
    });
  });

  it("uses the original content index when some blocks have no text", async () => {
    const content = [null, { type: "refusal", refusal: "unavailable" }, part("word")];
    expect(await chunks(
      { ...delta("wo"), content_index: 2 },
      completed({ type: "message", id: "m1", content }),
    )).toEqual(["wo", "rd"]);
  });

  it("matches item IDs across reordered outputs and keeps distinct IDs at a reused index", async () => {
    expect(await chunks(
      delta("one"),
      { ...delta("tw"), item_id: "m2", output_index: 1 },
      completed(message("m2", "two"), message("m3", "three"), message("m1", "one")),
    )).toEqual(["one", "tw", "o", "three"]);
  });

  it("uses output_item.added to connect index-only deltas and ID-only snapshots", async () => {
    expect(await chunks(
      { type: "response.output_item.added", output_index: 3, item: message("m1") },
      { type: "response.output_item.added", output_index: 4, item: message("m2") },
      { type: "response.output_text.delta", output_index: 3, delta: "p" },
      { type: "response.output_text.delta", output_index: 4, delta: "q" },
      { type: "response.output_text.done", item_id: "m1", text: "p!" },
      completed(message("m2", "q"), message("m1", "p!")),
    )).toEqual(["p", "q", "!"]);
  });

  it("accepts a late ID and preserves usage and stop reason for incomplete output", async () => {
    const result = await collectStreamResponse(decode(
      { type: "response.output_text.delta", output_index: 1, delta: "abc" },
      {
        type: "response.incomplete",
        response: {
          output: [{ type: "reasoning", summary: [] }, message("m1", "abcd")],
          usage: { input_tokens: 8, output_tokens: 3 },
        },
      },
    ));
    expect(result).toMatchObject({
      text: "abcd", stopReason: "max_tokens", usage: { input: 8, output: 3 },
    });
  });

  it("does not replay unlabelled text when a reasoning item precedes the message", async () => {
    expect(await chunks(
      { type: "response.output_text.delta", delta: "hello" },
      completed({ type: "reasoning", summary: [] }, message("m1", "hello")),
    )).toEqual(["hello"]);
  });

  it("ignores shorter and conflicting snapshots without blocking a later extension", async () => {
    expect(await chunks(
      delta("abc"), textDone("ab"), textDone("XYZ"), textDone("abcd"),
      completed(message("m1", "abcde")),
    )).toEqual(["abc", "d", "e"]);
  });

  it("keeps repeated live deltas and ignores empty or malformed snapshots", async () => {
    expect(await chunks(
      delta("ha"), delta("ha"), textDone(""), { ...partDone, part: null },
      { ...textDone(""), text: 123 }, completed(message("m1", "haha")),
    )).toEqual(["ha", "ha"]);
  });
});
