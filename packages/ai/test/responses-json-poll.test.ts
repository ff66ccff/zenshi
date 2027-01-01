import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AccountPool,
  SmartRouter,
  userMessage,
  type GenerationRequest,
  type ModelEndpoint,
  type StreamEvent,
} from "../src/index.js";

const endpoint: ModelEndpoint = {
  id: "primary",
  dialect: "openai-responses",
  baseUrl: "https://example.invalid/v1",
  model: "reasoner",
  headers: { "x-workspace": "test" },
  pricing: { inputPerMillionUsd: 1, outputPerMillionUsd: 3 },
};
const request: GenerationRequest = {
  model: endpoint.id,
  messages: [userMessage("Check the result")],
  persistentReasoning: true,
};

function makeRouter(fetch: typeof globalThis.fetch, options: Partial<ModelEndpoint> = {}) {
  return new SmartRouter({
    pool: new AccountPool({ endpoints: [{ ...endpoint, ...options }] }),
    retryPolicy: { mode: "off" },
    fetch,
  });
}

async function collect(stream: AsyncIterable<StreamEvent>) {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function message(text: string) {
  return { type: "message", content: [{ type: "output_text", text }] };
}

describe("hosted persistent Responses returned as JSON", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for the terminal snapshot and accounts for its output exactly once", async () => {
    vi.useFakeTimers();
    const id = "job/1";
    const calls: string[] = [];
    const router = makeRouter(async (url, init) => {
      calls.push(`${init?.method} ${url}`);
      if (calls.length === 1) {
        return Response.json({ id, status: "queued", usage: { output_tokens: 1 } });
      }
      expect(new Headers(init?.headers).get("x-workspace")).toBe("test");
      if (calls.length === 2) {
        return Response.json({ id, status: "in_progress", output: [message("draft")] });
      }
      return Response.json({
        id,
        status: "completed",
        output: [message("final")],
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    });

    const result = collect(router.stream(request));
    await vi.advanceTimersByTimeAsync(0);
    expect(router.pool.getHealth(endpoint.id)).toMatchObject({ activeRequests: 1, totalSuccesses: 0 });
    expect(router.telemetry.getHistory().some((e) => e.type === "route:complete")).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    const events = await result;
    expect(calls).toEqual([
      "POST https://example.invalid/v1/responses",
      "GET https://example.invalid/v1/responses/job%2F1",
      "GET https://example.invalid/v1/responses/job%2F1",
    ]);
    expect(events).toMatchObject([
      { type: "route_selected" },
      { type: "text_delta", text: "final" },
      { type: "usage", usage: { input: 10, output: 5 } },
      { type: "done", responseId: id, model: endpoint.model, stopReason: "end_turn" },
    ]);
    const usage = events.find((event) => event.type === "usage");
    expect(usage?.usage.estimatedCostUsd).toBeCloseTo(0.000025, 8);
    expect(router.pool.getHealth(endpoint.id)).toMatchObject({
      activeRequests: 0, totalRequests: 1, totalSuccesses: 1, totalFailures: 0,
    });
    expect(router.telemetry.getHistory().filter((e) => e.type === "route:complete")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never commits a partial tool call from the initial in-progress snapshot", async () => {
    const call = { type: "function_call", call_id: "c1", name: "lookup" };
    const router = makeRouter(async (_, init) => {
      const pending = init?.method === "POST";
      return Response.json({
        id: "job",
        status: pending ? "in_progress" : "completed",
        output: [{ ...call, arguments: pending ? "{" : '{"count":2}' }],
      });
    });
    const stream = router.stream({ ...request, persistentReasoningMode: "hosted" });
    expect(await collect(stream)).toMatchObject([
      { type: "route_selected" },
      { type: "tool_call_start", id: "c1" },
      { type: "tool_call_delta", argumentsDelta: '{"count":2}' },
      { type: "tool_call_end", id: "c1", arguments: { count: 2 } },
      { type: "done", stopReason: "tool_use" },
    ]);
  });

  it.each([undefined, "  ", 123, ".."])("rejects an unusable pending job id (%s)", async (id) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) =>
      Response.json({ id, status: init?.method === "POST" ? "queued" : "completed" }),
    );
    const router = makeRouter(fetch);
    expect(await collect(router.stream(request))).toMatchObject([
      { type: "error", error: { code: "INVALID_RESPONSE", retryable: false } },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(router.pool.getHealth(endpoint.id)?.totalSuccesses).toBe(0);
  });

  it.each(["POST", "GET"])("reports a failed job on %s without a successful turn", async (method) => {
    const router = makeRouter(async (_, init) =>
      Response.json(init?.method === method
        ? { id: "job", status: "failed", error: { code: "job_error", message: "Job failed" } }
        : { id: "job", status: "queued" }),
    );
    expect(await collect(router.stream(request))).toMatchObject([
      { type: "error", error: { code: "job_error", message: "Job failed", retryable: false } },
    ]);
    expect(router.pool.getHealth(endpoint.id)).toMatchObject({ totalFailures: 1, totalSuccesses: 0 });
  });

  it.each(["POST", "GET"])("discards unfinished tools on %s cancellation", async (method) => {
    const router = makeRouter(async (_, init) => {
      if (init?.method !== method) return Response.json({ id: "job", status: "queued" });
      return Response.json({
        id: "job",
        status: "cancelled",
        output: [{ type: "function_call", name: "lookup", arguments: "{" }],
        usage: { output_tokens: 3 },
      });
    });
    expect(await collect(router.stream(request))).toMatchObject([
      { type: "route_selected" },
      { type: "usage", usage: { output: 3 } },
      { type: "done", responseId: "job", stopReason: "cancelled" },
    ]);
  });

  it("can fail over before committing any draft output if retrieval fails", async () => {
    const backup = { ...endpoint, id: "backup", baseUrl: "https://backup.invalid/v1" };
    const group = {
      id: "group/test",
      strategy: "sequential" as const,
      endpointIds: [endpoint.id, backup.id],
    };
    const calls: string[] = [];
    const router = new SmartRouter({
      pool: new AccountPool({ endpoints: [endpoint, backup], groups: [group] }),
      retryPolicy: { mode: "off" },
      fetch: async (url, init) => {
        calls.push(`${init?.method} ${url}`);
        if (init?.method === "GET") throw new Error("Retrieval failed");
        if (String(url).startsWith(backup.baseUrl)) {
          return Response.json({ status: "completed", output: [message("backup result")] });
        }
        return Response.json({ id: "job", status: "in_progress", output: [message("draft")] });
      },
    });

    expect(await collect(router.stream({ ...request, model: group.id }))).toMatchObject([
      { type: "route_selected", nodeId: "backup" },
      { type: "text_delta", text: "backup result" },
      { type: "done", stopReason: "end_turn" },
    ]);
    expect(calls).toEqual([
      "POST https://example.invalid/v1/responses",
      "GET https://example.invalid/v1/responses/job",
      "POST https://backup.invalid/v1/responses",
    ]);
    expect(router.pool.getHealth(endpoint.id)).toMatchObject({ activeRequests: 0, totalFailures: 1 });
    expect(router.pool.getHealth(backup.id)).toMatchObject({ activeRequests: 0, totalSuccesses: 1 });
  });

  it("propagates caller cancellation during retrieval without penalizing the endpoint", async () => {
    const controller = new AbortController();
    const router = makeRouter(async (_, init) => {
      if (init?.method === "POST") return Response.json({ id: "job", status: "queued" });
      controller.abort();
      init?.signal?.throwIfAborted();
      return Response.json({ id: "job", status: "completed" });
    });
    expect(await collect(router.stream(request, { signal: controller.signal }))).toMatchObject([
      { type: "error", error: { code: "ABORTED", retryable: false } },
    ]);
    expect(router.pool.getHealth(endpoint.id)).toMatchObject({
      activeRequests: 0, totalFailures: 0, totalSuccesses: 0,
    });
  });

  it.each([
    { code: "REQUEST_TIMEOUT", timers: { requestTimeoutMs: 50 } },
    { code: "TTFT_TIMEOUT", timers: { ttftTimeoutMs: 50 } },
  ])("preserves $code when a router timer aborts retrieval", async ({ code, timers }) => {
    vi.useFakeTimers();
    const router = makeRouter(async (_, init) => {
      if (init?.method === "POST") return Response.json({ id: "job", status: "queued" });
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    }, timers);
    const result = collect(router.stream(request));
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toMatchObject([
      { type: "error", error: { code, retryable: true } },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("decodes a terminal POST without polling", async () => {
    const fetch = vi.fn(async () => Response.json({
      id: "job", status: "incomplete", output: [message("partial")],
    }));
    expect(await collect(makeRouter(fetch).stream(request))).toMatchObject([
      { type: "route_selected" },
      { type: "text_delta", text: "partial" },
      { type: "done", stopReason: "max_tokens" },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([{ persistentReasoning: false }, { persistentReasoningMode: "client-clock" as const }])(
    "keeps foreground requests out of hosted polling (%o)",
    async (mode) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) =>
        Response.json({ id: "job", status: init?.method === "POST" ? "queued" : "completed" }),
      );
      await collect(makeRouter(fetch).stream({ ...request, ...mode }));
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
});
