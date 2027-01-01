import { describe, expect, it } from "vitest";
import {
  collectStreamResponse,
  createThinkTagStreamSplitter,
  formatSseEvent,
  openaiChatTranslator,
  parseSseStream,
  type SseEvent,
  type StreamEvent,
} from "../src/index.js";

function split(chunks: readonly string[]) {
  const splitter = createThinkTagStreamSplitter();
  const parts = [...chunks.map((chunk) => splitter.push(chunk)), splitter.flush()];
  return {
    thinking: parts.map((part) => part.thinking).join(""),
    text: parts.map((part) => part.text).join(""),
  };
}

async function* frames(deltas: readonly Record<string, string>[]): AsyncGenerator<SseEvent> {
  for (const delta of deltas) {
    yield { data: JSON.stringify({ choices: [{ delta }] }) };
  }
  yield { data: JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }) };
  yield { data: "[DONE]" };
}

async function* wire(content: string) {
  const encoder = new TextEncoder();
  for await (const event of frames(Array.from(content, (part) => ({ content: part })))) {
    const bytes = encoder.encode(formatSseEvent(event));
    for (const byte of bytes) yield Uint8Array.of(byte);
  }
}

describe("OpenAI Chat inline reasoning boundaries", () => {
  it.each([
    ["LF", "<think>\nplan</think>\nanswer", "plan", "answer"],
    ["CRLF", " \t<think>\r\n推理</think>\r\n答复", "推理", "答复"],
    ["one separator per tag", "<think>\n\nx</think>\r\n\r\ny", "\nx", "\r\ny"],
    ["empty block", "<think>\r\n</think>\n", "", ""],
    ["literal CR", "<think>\rx</think>\ry", "\rx", "\ry"],
    ["partial close", "<think>\na</thi", "a</thi", ""],
    ["ordinary text", "a<think>\nx</think>\ny", "", "a<think>\nx</think>\ny"],
  ] as const)("preserves %s at every pair of cuts", (_, raw, thinking, text) => {
    for (let i = 0; i <= raw.length; i++) {
      for (let j = i; j <= raw.length; j++) {
        const chunks = [raw.slice(0, i), raw.slice(i, j), raw.slice(j)];
        expect(split(chunks), "cuts at " + i + ", " + j).toEqual({ thinking, text });
      }
    }
  });

  it("emits ordinary content immediately and holds only an undecided CR after a tag", () => {
    const plain = createThinkTagStreamSplitter();
    expect(plain.push("ordinary")).toEqual({ thinking: "", text: "ordinary" });
    const inline = createThinkTagStreamSplitter();
    expect(inline.push("<think>\r")).toEqual({ thinking: "", text: "" });
    expect(inline.push("\nstep")).toEqual({ thinking: "step", text: "" });
    expect(inline.push("</think>\r")).toEqual({ thinking: "", text: "" });
    expect(inline.push("\nanswer")).toEqual({ thinking: "", text: "answer" });
    expect(inline.push("\n")).toEqual({ thinking: "", text: "\n" });
  });

  it("flushes a final lone CR once in the correct channel", () => {
    expect(split(["<think>", "\r"])).toEqual({ thinking: "\r", text: "" });
    const splitter = createThinkTagStreamSplitter();
    splitter.push("<think>x</think>\r");
    expect(splitter.flush()).toEqual({ thinking: "", text: "\r" });
    expect(splitter.flush()).toEqual({ thinking: "", text: "" });
  });

  it.each(["\n", "\r\n", "\r"])(
    "decodes the same content from JSON and fragmented UTF-8 SSE with separator %j",
    async (separator) => {
      const content = "<think>" + separator + "计划</think>" + separator + "answer";
      const literal = separator === "\r" ? separator : "";
      const response = await collectStreamResponse(
        openaiChatTranslator.decodeStream(parseSseStream(wire(content))),
      );
      expect(response).toMatchObject({
        thinking: literal + "计划",
        text: literal + "answer",
        stopReason: "end_turn",
      });
      const events = openaiChatTranslator.decodeJsonResponse({
        choices: [{ message: { content }, finish_reason: "stop" }],
      });
      expect(events).toEqual([
        { type: "thinking_delta", thinking: response.thinking },
        { type: "text_delta", text: response.text },
        { type: "done", stopReason: response.stopReason },
      ]);
    },
  );

  it("preserves pending literal content before explicit reasoning takes precedence", async () => {
    const stream = frames([
      { content: "  <thi" },
      { reasoning_content: "plan", content: "nk>literal" },
      { reasoning: " more", content: "</think>" },
    ]);
    const events: StreamEvent[] = [];
    for await (const event of openaiChatTranslator.decodeStream(stream)) {
      events.push(event);
    }
    expect(events).toEqual([
      { type: "text_delta", text: "  <thi" },
      { type: "thinking_delta", thinking: "plan" },
      { type: "text_delta", text: "nk>literal" },
      { type: "thinking_delta", thinking: " more" },
      { type: "text_delta", text: "</think>" },
      { type: "done", stopReason: "end_turn" },
    ]);
  });

  it("leaves literal tags intact when reasoning is explicit from the start", async () => {
    const stream = frames([
      { reasoning: "plan", content: "<think>" },
      { content: "\nexample</think>\n" },
    ]);
    expect(await collectStreamResponse(openaiChatTranslator.decodeStream(stream))).toMatchObject({
      thinking: "plan",
      text: "<think>\nexample</think>\n",
    });
  });

  it("keeps an already opened inline block across explicit reasoning deltas", async () => {
    const stream = frames([
      { content: "<think>first" },
      { reasoning: " second", content: " third</thi" },
      { reasoning_content: " fourth" },
      { content: "nk>\r" },
      { content: "\nanswer" },
    ]);
    expect(await collectStreamResponse(openaiChatTranslator.decodeStream(stream))).toMatchObject({
      thinking: "first second third fourth",
      text: "answer",
      stopReason: "end_turn",
    });
  });
});
