import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userMessage } from "../src/ir.js";
import { AccountPool, SmartRouter, type ModelEndpoint } from "../src/router/index.js";

const endpoint: ModelEndpoint = {
  id: "paced",
  dialect: "openai-chat",
  baseUrl: "https://example.test/v1",
  model: "mock",
};

function createPool(limits: Partial<ModelEndpoint>): AccountPool {
  return new AccountPool({ endpoints: [{ ...endpoint, ...limits }] });
}

async function dispatch(pool: AccountPool): Promise<number> {
  const release = await pool.acquireDispatchSlot(endpoint.id);
  if (!release) throw new Error("Unexpected cancellation");
  release();
  return Date.now();
}

describe("AccountPool dispatch pacing", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps a long gap after the rolling minute expires, including for later waiters", async () => {
    const pool = createPool({ requestsPerMinute: 2, minIntervalMs: 90_000 });
    await dispatch(pool);
    await vi.advanceTimersByTimeAsync(60_000);
    const first = dispatch(pool);
    await vi.advanceTimersByTimeAsync(15_000);
    const second = dispatch(pool);
    await vi.runAllTimersAsync();
    expect(await Promise.all([first, second])).toEqual([90_000, 180_000]);
  });

  it("holds the next SmartRouter request until the spacing deadline", async () => {
    const pool = createPool({ requestsPerMinute: 1, minIntervalMs: 75_000 });
    pool.addGroup({ id: "g/paced", strategy: "sequential", endpointIds: [endpoint.id] });
    const sent: number[] = [];
    const router = new SmartRouter({
      pool,
      fetch: async () => {
        sent.push(Date.now());
        return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
      },
    });
    const request = { model: "g/paced", messages: [userMessage("ping")] };
    expect((await router.complete(request)).text).toBe("ok");
    await vi.advanceTimersByTimeAsync(65_000);
    const next = router.complete(request);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await next).text).toBe("ok");
    expect(sent).toEqual([0, 75_000]);
    expect(pool.getHealth(endpoint.id)?.activeRequests).toBe(0);
  });

  it("bounds interval-only history by the rolling window over a long session", async () => {
    const pool = createPool({ minIntervalMs: 1_000 });
    for (let i = 0; i < 1_000; i++) {
      vi.advanceTimersByTime(1_000);
      await dispatch(pool);
    }
    // Storage is not exposed by the public health snapshot. Allow for batched eviction.
    const history = pool["states"].get(endpoint.id)!.recentDispatchTimes;
    expect(history.length).toBeLessThanOrEqual(2 * 60);
  });

  it("counts recent paced requests when RPM is enabled on a running endpoint", async () => {
    const pool = createPool({ minIntervalMs: 10_000 });
    for (let i = 0; i < 16; i++) {
      await dispatch(pool);
      vi.advanceTimersByTime(10_000);
    }
    pool.addEndpoint({ ...endpoint, requestsPerMinute: 5, minIntervalMs: 1_000 });
    const next = dispatch(pool);
    await vi.runAllTimersAsync();
    expect(await next).toBe(170_015);
  });

  it("waits for enough starts to expire in one sleep after lowering the limit", async () => {
    const pool = createPool({ requestsPerMinute: 60, minIntervalMs: 1_000 });
    for (let i = 0; i < 10; i++) {
      await dispatch(pool);
      vi.advanceTimersByTime(1_000);
    }
    pool.addEndpoint({ ...endpoint, requestsPerMinute: 2, minIntervalMs: 1_000 });
    const next = dispatch(pool);
    await vi.advanceTimersToNextTimerAsync();
    // Starts at 8s and 9s both occupy the new quota until the 8s start expires.
    expect(Date.now()).toBe(68_015);
    expect(await next).toBe(68_015);
  });

  it("enforces both the shorter explicit gap and the rolling limit for a burst", async () => {
    const pool = createPool({ requestsPerMinute: 3, minIntervalMs: 1_000 });
    const pending = Array.from({ length: 6 }, () => dispatch(pool));
    await vi.runAllTimersAsync();
    const starts = (await Promise.all(pending)).sort((a, b) => a - b);
    expect(starts).toEqual([0, 1_000, 2_000, 60_015, 61_015, 62_015]);
  });

  it("uses default RPM spacing and releases the exact minute boundary", async () => {
    const pool = createPool({ requestsPerMinute: 2 });
    await dispatch(pool);
    const next = dispatch(pool);
    await vi.runAllTimersAsync();
    expect(await next).toBe(30_000);
    vi.advanceTimersByTime(30_000);
    expect(await dispatch(pool)).toBe(60_000);
  });

  it("does not consume a slot or lose the previous dispatch on cancellation", async () => {
    const pool = createPool({ requestsPerMinute: 3, minIntervalMs: 100_000 });
    await dispatch(pool);
    vi.advanceTimersByTime(70_000);
    const controller = new AbortController();
    const waiting = pool.acquireDispatchSlot(endpoint.id, controller.signal);
    controller.abort();
    expect(await waiting).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    const next = dispatch(pool);
    await vi.runAllTimersAsync();
    expect(await next).toBe(100_000);
  });

  it("splits gaps beyond the maximum timer delay without polling every millisecond", async () => {
    const maxDelay = 2_147_483_647;
    const pool = createPool({ minIntervalMs: maxDelay + 20 });
    await dispatch(pool);
    const next = dispatch(pool);
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now()).toBe(maxDelay);
    await vi.advanceTimersByTimeAsync(20);
    expect(await next).toBe(maxDelay + 20);
  });
});
