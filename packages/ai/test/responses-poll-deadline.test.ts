import { getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openaiResponsesTranslator,
  pollBackgroundResponse,
  type ResponsesDecodeStreamContext,
  type StreamEvent,
} from "../src/index.js";

const options = {
  baseUrl: "https://example.invalid",
  responseId: "resp_poll",
  pollIntervalMs: 30,
  maxPollMs: 50,
};

const timeout = {
  type: "error",
  error: { code: "REQUEST_TIMEOUT", retryable: true },
};

function observe(stream: AsyncIterable<StreamEvent>) {
  const events: StreamEvent[] = [];
  const finished = (async () => {
    for await (const event of stream) events.push(event);
  })();
  return { events, finished };
}

describe("Responses background polling deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shares one budget across GETs and waits without sending an overdue GET", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ status: "queued" }));
    const { events, finished } = observe(pollBackgroundResponse({ ...options, fetchImpl }));

    await vi.advanceTimersByTimeAsync(49);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toMatchObject([timeout]);
    await finished;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("aborts a stalled GET and ignores its late result", async () => {
    let complete!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      complete = resolve;
    });
    const fetchImpl = vi.fn<typeof fetch>(() => pending);
    const onStatus = vi.fn();
    const caller = new AbortController();
    const { events, finished } = observe(
      pollBackgroundResponse({ ...options, fetchImpl, onStatus, signal: caller.signal }),
    );

    await vi.advanceTimersByTimeAsync(50);
    expect(events).toMatchObject([timeout]);
    await finished;
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    complete(Response.json({ status: "completed" }));
    await vi.advanceTimersByTimeAsync(100);
    expect(onStatus).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds body reads when a persistent SSE stream ends with an unfinished job", async () => {
    async function* frames() {
      yield {
        event: "response.queued",
        data: JSON.stringify({ response: { id: options.responseId, status: "queued" } }),
      };
    }
    const context: ResponsesDecodeStreamContext = {
      ...options,
      persistentReasoning: true,
      fetchImpl: async (_url, init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              const signal = init?.signal;
              signal?.addEventListener("abort", () => controller.error(signal.reason));
            },
          }),
        ),
    };
    const { events, finished } = observe(openaiResponsesTranslator.decodeStream(frames(), context));
    await vi.advanceTimersByTimeAsync(50);
    expect(events).toMatchObject([timeout]);
    await finished;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a late result even before the timer fires", async () => {
    const onStatus = vi.fn();
    const { events, finished } = observe(
      pollBackgroundResponse({
        ...options,
        onStatus,
        fetchImpl: async () => {
          vi.setSystemTime(Date.now() + options.maxPollMs);
          return Response.json({ status: "completed" });
        },
      }),
    );
    await finished;
    expect(events).toMatchObject([timeout]);
    expect(onStatus).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("honors caller cancellation and observes a late transport rejection", async () => {
    const caller = new AbortController();
    let fail!: (error: Error) => void;
    const pending = new Promise<Response>((_, reject) => {
      fail = reject;
    });
    const { events, finished } = observe(
      pollBackgroundResponse({ ...options, signal: caller.signal, fetchImpl: () => pending }),
    );
    await vi.advanceTimersByTimeAsync(10);
    caller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toMatchObject([{ type: "error", error: { code: "ABORTED", retryable: false } }]);
    await finished;
    fail(new Error("late rejection"));
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
  });

  it.each([
    [0, "NETWORK_ERROR"],
    [options.maxPollMs, "REQUEST_TIMEOUT"],
  ] as const)("classifies transport failure after %i ms as %s", async (elapsed, code) => {
    const caller = new AbortController();
    const { events, finished } = observe(
      pollBackgroundResponse({
        ...options,
        signal: caller.signal,
        fetchImpl: async () => {
          vi.setSystemTime(Date.now() + elapsed);
          throw new Error("offline");
        },
      }),
    );
    await finished;
    expect(events).toMatchObject([{ type: "error", error: { code, retryable: true } }]);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops before decoding when the status callback cancels the poll", async () => {
    const caller = new AbortController();
    const { events, finished } = observe(
      pollBackgroundResponse({
        ...options,
        signal: caller.signal,
        fetchImpl: async () => Response.json({ status: "completed" }),
        onStatus: () => caller.abort(),
      }),
    );
    await finished;
    expect(events).toMatchObject([{ type: "error", error: { code: "ABORTED", retryable: false } }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a long budget from overflowing the Node timer range", async () => {
    const { events, finished } = observe(
      pollBackgroundResponse({
        ...options,
        maxPollMs: 2 ** 31,
        fetchImpl: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(Response.json({ status: "completed" })), 10);
          }),
      }),
    );
    await vi.advanceTimersByTimeAsync(10);
    await finished;
    expect(events).toMatchObject([{ type: "done", stopReason: "end_turn" }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases timers and listeners before yielding a terminal event", async () => {
    const caller = new AbortController();
    const iterator = pollBackgroundResponse({
      ...options,
      signal: caller.signal,
      fetchImpl: async () => Response.json({ status: "cancelled" }),
    })[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: "done", stopReason: "cancelled" });
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    await iterator.return?.();
  });
});
