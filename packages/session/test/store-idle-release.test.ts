import { mkdtemp, rm, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "../src/index.js";

// Keep real writes and file lifetimes. Inject failures only on the append handle.
let appendHandle: FileHandle;
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async open(...args: Parameters<typeof fs.open>) {
      const handle = await fs.open(...args);
      if (args[1] === "a") appendHandle = handle;
      return handle;
    },
  };
});

describe("SessionStore idle handle release", () => {
  let cwd: string;
  let filePath: string;
  let store: SessionStore;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "zenshi-idle-release-"));
    filePath = path.join(cwd, "session.jsonl");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    try {
      await store.close();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  async function start(fsync = true) {
    store = await SessionStore.create({ cwd, filePath, fsync });
    return store.appendCustom({ customType: "first", data: {} });
  }

  it.each(["flush", "close"] as const)(
    "reports an idle sync failure once to the next queued %s",
    async (method) => {
      await start();
      const failure = new Error("idle sync failed");
      vi.spyOn(appendHandle, "datasync").mockRejectedValueOnce(failure);
      const close = vi.spyOn(appendHandle, "close");
      vi.runOnlyPendingTimers();

      // Queue both checks before the background release has settled.
      const first = store[method]();
      const second = store.flush();
      await expect(first).rejects.toBe(failure);
      await expect(second).resolves.toBeUndefined();
      expect(close).toHaveBeenCalledOnce();
    },
  );

  it("syncs the next burst before reporting the failure and allows more appends", async () => {
    const first = await start();
    const failure = new Error("first burst failed");
    vi.spyOn(appendHandle, "datasync").mockRejectedValueOnce(failure);
    vi.runOnlyPendingTimers();

    const second = await store.appendCustom({ customType: "second", data: {} });
    const sync = vi.spyOn(appendHandle, "datasync");
    const close = vi.spyOn(appendHandle, "close");
    await expect(store.flush()).rejects.toBe(failure);
    expect(sync).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();

    const third = await store.appendCustom({ customType: "third", data: {} });
    await store.close();
    const replay = await SessionStore.open(filePath, { readOnly: true });
    expect(replay.getRecoveryWarnings()).toEqual([]);
    expect(replay.getBranch()).toEqual([first, second, third]);
  });

  it("reports an idle close failure even with syncing disabled", async () => {
    await start(false);
    const sync = vi.spyOn(appendHandle, "datasync");
    const close = appendHandle.close.bind(appendHandle);
    const failure = new Error("idle close failed");
    vi.spyOn(appendHandle, "close").mockImplementationOnce(async () => {
      await close();
      throw failure;
    });
    vi.runOnlyPendingTimers();

    await expect(store.close()).rejects.toBe(failure);
    expect(sync).not.toHaveBeenCalled();
  });

  it("preserves the first idle failure across repeated idle releases", async () => {
    await start();
    const failure = new Error("first idle failure");
    vi.spyOn(appendHandle, "datasync").mockRejectedValueOnce(failure);
    vi.runOnlyPendingTimers();
    await store.appendCustom({ customType: "second", data: {} });
    vi.spyOn(appendHandle, "datasync").mockRejectedValueOnce(new Error("later failure"));
    vi.runOnlyPendingTimers();

    await expect(store.close()).rejects.toBe(failure);
    await expect(store.flush()).resolves.toBeUndefined();
  });

  it("reports both an idle failure and a new explicit sync failure in order", async () => {
    await start();
    const idle = new Error("idle failure");
    const explicit = new Error("explicit failure");
    vi.spyOn(appendHandle, "datasync").mockRejectedValueOnce(idle);
    vi.runOnlyPendingTimers();
    await store.appendCustom({ customType: "second", data: {} });
    vi.spyOn(appendHandle, "datasync").mockRejectedValueOnce(explicit);

    await expect(store.flush()).rejects.toMatchObject({
      name: "AggregateError",
      errors: [idle, explicit],
    });
    await expect(store.close()).resolves.toBeUndefined();
  });

  it("does not cancel a pending idle release when serialization fails", async () => {
    const first = await start();
    const sync = vi.spyOn(appendHandle, "datasync");
    const close = vi.spyOn(appendHandle, "close");
    await expect(
      store.appendCustom({ customType: "invalid", data: { value: 1n } }),
    ).rejects.toThrow(TypeError);
    vi.runOnlyPendingTimers();

    // A queued append waits for the idle release without forcing a flush itself.
    const second = await store.appendCustom({ customType: "second", data: {} });
    expect(sync).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(second.parentId).toBe(first.id);
  });

  it("propagates a direct sync failure without repeating it on close", async () => {
    await start();
    const failure = new Error("explicit failure");
    vi.spyOn(appendHandle, "datasync").mockRejectedValueOnce(failure);
    await expect(store.flush()).rejects.toBe(failure);
    await expect(store.close()).resolves.toBeUndefined();
  });
});
