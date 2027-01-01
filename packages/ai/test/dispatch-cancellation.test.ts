import { afterEach, describe, expect, it, vi } from "vitest";
import { userMessage, type StreamEvent } from "../src/ir.js";
import { AccountPool, SmartRouter, type ModelEndpoint } from "../src/router/index.js";

const endpoint: ModelEndpoint = {
  id: "primary",
  dialect: "openai-chat",
  baseUrl: "https://example.test/v1",
  model: "mock",
  maxConcurrency: 1,
  pricing: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 },
  dailyBudgetUsd: 1,
  ttftTimeoutMs: 500,
  requestTimeoutMs: 1_000,
};

function setup(overrides: Partial<ModelEndpoint> = {}) {
  const pool = new AccountPool({ endpoints: [{ ...endpoint, ...overrides }] });
  const fetch = vi.fn(async () => new Response(null, { status: 400 }));
  const router = new SmartRouter({ pool, fetch, maxTransientRetries: 0 });
  return { pool, fetch, router };
}

async function run(router: SmartRouter, signal?: AbortSignal) {
  const events: StreamEvent[] = [];
  const request = { model: endpoint.id, messages: [userMessage("hello")] };
  for await (const event of router.stream(request, signal ? { signal } : {})) {
    events.push(event);
  }
  return events;
}

describe("dispatch cancellation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refunds only the queued reservation and clears both watchdogs on abort", async () => {
    vi.useFakeTimers();
    const { pool, router, fetch } = setup();
    const release = await pool.acquireDispatchSlot(endpoint.id);
    pool.markRequestStart(endpoint.id);
    const reserved = pool.reserveBudget(endpoint.id, 0.1);
    const controller = new AbortController();
    try {
      const pending = run(router, controller.signal);
      expect(pool.getSpend(endpoint.id).reservedSpendUsd).toBeGreaterThan(reserved);
      controller.abort();
      expect(await pending).toMatchObject([{ type: "error", error: { code: "ABORTED" } }]);
      expect(fetch).not.toHaveBeenCalled();
      expect(pool.getHealth(endpoint.id)).toMatchObject({
        activeRequests: 1,
        totalRequests: 1,
        totalFailures: 0,
      });
      expect(pool.getSpend(endpoint.id).reservedSpendUsd).toBe(reserved);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      pool.reconcileBudget(endpoint.id, reserved, 0);
      pool.markRequestEnd(endpoint.id);
      release?.();
    }
  });

  it("does not count a concurrent request as finished when a hook cancels", async () => {
    const { pool, fetch } = setup({ maxConcurrency: 2 });
    const router = new SmartRouter({ pool, fetch, onBeforeSendRequest: () => ({ cancel: true }) });
    pool.markRequestStart(endpoint.id);
    try {
      expect(await run(router)).toMatchObject([{ type: "error", error: { code: "BAD_REQUEST" } }]);
      expect(fetch).not.toHaveBeenCalled();
      expect(pool.getHealth(endpoint.id)?.activeRequests).toBe(1);
      expect(pool.getSpend(endpoint.id).reservedSpendUsd).toBe(0);
    } finally {
      pool.markRequestEnd(endpoint.id);
    }
  });

  it("releases a granted slot if the caller aborts before dispatch resumes", async () => {
    const { pool, router, fetch } = setup();
    const controller = new AbortController();
    const pending = run(router, controller.signal);
    controller.abort();
    expect(await pending).toMatchObject([{ type: "error", error: { code: "ABORTED" } }]);
    expect(fetch).not.toHaveBeenCalled();
    expect(pool.getHealth(endpoint.id)?.totalRequests).toBe(0);
    const probe = new AbortController();
    const next = pool.acquireDispatchSlot(endpoint.id, probe.signal);
    probe.abort();
    const release = await next;
    expect(release).toBeTypeOf("function");
    release?.();
  });

  it("does not send a request cancelled during the beforeSend hook", async () => {
    const { pool, fetch } = setup();
    const controller = new AbortController();
    const router = new SmartRouter({
      pool,
      fetch,
      onBeforeSendRequest: () => {
        controller.abort();
        return {};
      },
    });
    expect(await run(router, controller.signal)).toMatchObject([
      { type: "error", error: { code: "ABORTED" } },
    ]);
    expect(fetch).not.toHaveBeenCalled();
    expect(pool.getHealth(endpoint.id)?.activeRequests).toBe(0);
  });

  it("passes a released slot on if the first waiter aborts before resuming", async () => {
    const { pool } = setup();
    const release = await pool.acquireDispatchSlot(endpoint.id);
    const first = new AbortController();
    const second = new AbortController();
    const waiting = pool.acquireDispatchSlot(endpoint.id, first.signal);
    const next = pool.acquireDispatchSlot(endpoint.id, second.signal);

    release?.();
    first.abort();
    expect(await waiting).toBeNull();
    // Drain the handoff before aborting any stranded waiter so a regression cannot hang.
    await new Promise<void>((resolve) => setImmediate(resolve));
    second.abort();
    const releaseNext = await next;
    expect(releaseNext).toBeTypeOf("function");
    releaseNext?.();
  });

  it("honors the request deadline while queued without penalizing the endpoint", async () => {
    vi.useFakeTimers();
    const { pool, router, fetch } = setup({ requestTimeoutMs: 50 });
    const release = await pool.acquireDispatchSlot(endpoint.id);
    const pending = run(router);
    await vi.advanceTimersByTimeAsync(50);
    // Release after expiry so even a broken waiter can settle.
    release?.();
    expect(await pending).toMatchObject([{ type: "error", error: { code: "REQUEST_TIMEOUT" } }]);
    expect(fetch).not.toHaveBeenCalled();
    expect(pool.getHealth(endpoint.id)).toMatchObject({ totalRequests: 0, totalFailures: 0 });
    expect(pool.getSpend(endpoint.id).reservedSpendUsd).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails over on TTFT expiry while the primary slot is still occupied", async () => {
    vi.useFakeTimers();
    const pool = new AccountPool({
      endpoints: [
        { ...endpoint, priority: 1 },
        { ...endpoint, id: "backup", priority: 2, baseUrl: "https://backup.test/v1" },
      ],
      groups: [{ id: "group/chat", strategy: "sequential", endpointIds: [endpoint.id, "backup"] }],
    });
    const fetch = vi.fn(async () => new Response(
      'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n' +
        "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    ));
    const router = new SmartRouter({ pool, fetch, maxTransientRetries: 0 });
    const release = await pool.acquireDispatchSlot(endpoint.id);
    const pending = router.complete({ model: "group/chat", messages: [userMessage("hello")] });
    await vi.advanceTimersByTimeAsync(500);
    const callsBeforeRelease = fetch.mock.calls.length;
    release?.();
    const response = await pending;
    expect(callsBeforeRelease).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(response.route?.nodeId).toBe("backup");
    expect(response.text).toBe("ok");
    expect(pool.getHealth(endpoint.id)).toMatchObject({ totalRequests: 0, totalFailures: 0 });
    expect(pool.getSpend(endpoint.id).reservedSpendUsd).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
