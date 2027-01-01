import { getEventListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { formatSseEvent, parseSseStream, SseDecoder, type SseEvent } from "../src/sse.js";

function streamFromChunks(chunks: readonly (Uint8Array | string)[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

async function collectEvents(
  source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>,
  options?: Parameters<typeof parseSseStream>[1],
): Promise<SseEvent[]> {
  const out: SseEvent[] = [];
  for await (const ev of parseSseStream(source, options)) {
    out.push(ev);
  }
  return out;
}

describe("SSE parser & encoder", () => {
  it("parses multi-line data, event types, ids, retry, and comments with CRLF/LF/CR", async () => {
    const comments: string[] = [];
    const raw =
      "\uFEFF:keep-alive\r\n" +
      "event: message\r\n" +
      "id: evt-1\r\n" +
      "retry: 1500\r\n" +
      "data: line 1\r\n" +
      "data:  line 2 (leading space kept)\n" +
      "\r\n" +
      ":second-comment\r" +
      "data:only-cr-ending\r\r" +
      "data:trailing-no-blank-line";

    const events = await collectEvents(streamFromChunks([raw]), {
      onComment: (c) => comments.push(c),
    });

    expect(comments).toEqual(["keep-alive", "second-comment"]);
    expect(events).toEqual([
      {
        event: "message",
        id: "evt-1",
        retry: 1500,
        data: "line 1\n line 2 (leading space kept)",
      },
      {
        id: "evt-1",
        retry: 1500,
        data: "only-cr-ending",
      },
      {
        id: "evt-1",
        retry: 1500,
        data: "trailing-no-blank-line",
      },
    ]);
  });

  it("handles CRLF split right across chunk boundaries without emitting empty duplicate events", async () => {
    const events = await collectEvents(
      streamFromChunks(["event: delta\r", "\ndata: hello\r", "\n\r", "\ndata: world\n\n"]),
    );

    expect(events).toEqual([
      { event: "delta", data: "hello" },
      { data: "world" },
    ]);
  });

  it("preserves multi-byte UTF-8 characters split mid-codepoint across 1-byte chunks", async () => {
    const encoder = new TextEncoder();
    const payload = 'event: delta\ndata: {"text":"你好世界 🚀 Zenshi"}\n\n';
    const bytes = encoder.encode(payload);

    // Feed 1 single byte per chunk to stress-test UTF-8 + SSE state machines.
    const oneByteChunks = Array.from(bytes, (b) => new Uint8Array([b]));
    const events = await collectEvents(streamFromChunks(oneByteChunks));

    expect(events).toEqual([
      {
        event: "delta",
        data: '{"text":"你好世界 🚀 Zenshi"}',
      },
    ]);
  });

  it("aborts cleanly via AbortSignal and cancels underlying ReadableStream", async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    const controller = new AbortController();
    let count = 0;

    const stream = new ReadableStream<Uint8Array>({
      pull(streamCtrl) {
        count += 1;
        streamCtrl.enqueue(encoder.encode(`data: chunk-${count}\n\n`));
        if (count === 2) {
          controller.abort(new Error("user-stop"));
        }
      },
      cancel() {
        cancelled = true;
      },
    });

    const received: string[] = [];
    await expect(async () => {
      for await (const ev of parseSseStream(stream, { signal: controller.signal })) {
        received.push(ev.data);
      }
    }).rejects.toThrow(/user-stop/);

    expect(received.length).toBeGreaterThanOrEqual(1);
    expect(cancelled).toBe(true);
  });

  it("round-trips formatted SSE frames including multi-line data", () => {
    const original: SseEvent[] = [
      { event: "custom", id: "42", retry: 2500, data: "alpha\nbeta\ngamma" },
      { data: "[DONE]" },
    ];
    const wire = original.map(formatSseEvent).join("");
    const decoder = new SseDecoder();
    const decoded = [...decoder.push(wire), ...decoder.flush()];

    expect(decoded[0]).toEqual(original[0]);
    expect(decoded[1]?.data).toBe("[DONE]");
  });
});

describe("SSE stream cancellation", () => {
  it("closes an iterator that aborts during acquisition without reading it", async () => {
    const controller = new AbortController();
    const reason = new Error("stop opening");
    const next = vi.fn(async () => ({ done: true as const, value: undefined }));
    const close = vi.fn(async () => ({ done: true as const, value: undefined }));
    const source = {
      [Symbol.asyncIterator]() {
        controller.abort(reason);
        return { next, return: close };
      },
    };
    await expect(collectEvents(source, { signal: controller.signal })).rejects.toBe(reason);
    expect(next).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("stops a pending read without waiting for iterator cleanup queued behind it", async () => {
    const controller = new AbortController();
    const reason = new Error("stop reading");
    let failRead!: (error: Error) => void;
    const pending = new Promise<never>((_, reject) => {
      failRead = reject;
    });
    const next = vi.fn(() => pending);
    const close = vi.fn(() => pending);
    const source = { [Symbol.asyncIterator]: () => ({ next, return: close }) };
    const result = collectEvents(source, { signal: controller.signal });

    try {
      expect(next).toHaveBeenCalledOnce();
      controller.abort(reason);
      // A blocked source cannot make progress until the test releases it below.
      await expect(Promise.race([result, setImmediate()])).rejects.toBe(reason);
      expect(close).toHaveBeenCalledOnce();
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    } finally {
      failRead(new Error("late source failure"));
      await result.catch(() => undefined);
    }
  });

  it.each(["web", "iterable"])("discards buffered %s frames after abort", async (kind) => {
    const controller = new AbortController();
    const chunk = "data: first\n\ndata: second\n\n";
    async function* chunks() {
      yield chunk;
    }
    const source = kind === "web" ? streamFromChunks([chunk]) : chunks();
    const frames = parseSseStream(source, { signal: controller.signal })[Symbol.asyncIterator]();
    expect((await frames.next()).value).toEqual({ data: "first" });
    controller.abort("stop");
    await expect(frames.next()).rejects.toMatchObject({ name: "AbortError", message: "stop" });
    if (source instanceof ReadableStream) expect(source.locked).toBe(false);
  });

  it.each(["", "\n:ignored\n\n"])("stops at a comment that cancels the stream (%j)", async (tail) => {
    const controller = new AbortController();
    const reason = new Error("stop at comment");
    const stream = streamFromChunks(["data: pending\n:stop" + tail]);
    const onComment = vi.fn(() => controller.abort(reason));
    await expect(
      collectEvents(stream, { signal: controller.signal, onComment }),
    ).rejects.toBe(reason);
    expect(onComment).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("preserves the abort reason even if iterator.return throws synchronously", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const source = {
      [Symbol.asyncIterator]: () => ({
        async next() {
          controller.abort(reason);
          return { done: false as const, value: "data: late\n\n" };
        },
        return(): never {
          throw new Error("cleanup failed");
        },
      }),
    };
    await expect(collectEvents(source, { signal: controller.signal })).rejects.toBe(reason);
  });

  it("awaits iterator cleanup when the consumer breaks without aborting", async () => {
    const controller = new AbortController();
    let closed = false;
    async function* chunks() {
      try {
        yield "data: one\n\ndata: two\n\n";
      } finally {
        await setImmediate();
        closed = true;
      }
    }
    for await (const event of parseSseStream(chunks(), { signal: controller.signal })) {
      expect(event.data).toBe("one");
      break;
    }
    expect(closed).toBe(true);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("finishes a multi-chunk iterable normally and detaches abort listeners", async () => {
    const controller = new AbortController();
    async function* chunks() {
      for (let i = 0; i < 20; i++) {
        expect(getEventListeners(controller.signal, "abort").length).toBeLessThanOrEqual(1);
        yield "data: " + i + "\n\n";
      }
      yield "data: end";
    }
    const events = await collectEvents(chunks(), { signal: controller.signal });
    expect(events).toHaveLength(21);
    expect(events.at(-1)).toEqual({ data: "end" });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});
