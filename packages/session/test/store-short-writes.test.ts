import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "../src/index.js";

// Keep real file handles and writes, limiting only the next few write sizes.
const writeLimits: number[] = [];
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async open(...args: Parameters<typeof fs.open>) {
      const handle = await fs.open(...args);
      const write = handle.write.bind(handle);
      return Object.assign(handle, {
        write(buffer: Buffer, offset: number, length: number, position?: number | null) {
          const limit = writeLimits.shift() ?? length;
          return write(buffer, offset, Math.min(length, limit), position);
        },
      });
    },
  };
});

describe("SessionStore short writes", () => {
  let cwd: string;
  let filePath: string;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "zenshi-short-write-"));
    filePath = path.join(cwd, "session.jsonl");
  });

  afterEach(async () => {
    writeLimits.length = 0;
    await rm(cwd, { recursive: true, force: true });
  });

  it("finishes a short header write before returning the store", async () => {
    writeLimits.push(7, 11);
    const store = await SessionStore.create({ filePath, cwd });
    await store.close();
    expect(await readFile(filePath, "utf8")).toBe(JSON.stringify(store.getHeader()) + "\n");
  });

  it("persists complete UTF-8 entries in queue order across short writes", async () => {
    const store = await SessionStore.create({ filePath, cwd });
    // One-byte writes split the multibyte text across calls.
    writeLimits.push(...Array<number>(128).fill(1));
    const entries = await Promise.all(
      ["你好 🌍", "next"].map((text) =>
        store.appendMessage({ role: "user", content: [{ type: "text", text }] }),
      ),
    );
    await store.close();

    const reloaded = await SessionStore.open(filePath, { readOnly: true });
    expect(reloaded.getRecoveryWarnings()).toEqual([]);
    expect(reloaded.getBranch()).toEqual(entries);
  });

  it.each([0, 8])(
    "rejects a stall after %i bytes and preserves the next queued entry",
    async (prefixBytes) => {
      const store = await SessionStore.create({ filePath, cwd });
      const root = await store.appendMessage({ role: "user", content: [{ type: "text", text: "root" }] });
      if (prefixBytes > 0) writeLimits.push(prefixBytes);
      writeLimits.push(0);
      const [failed, next] = await Promise.allSettled([
        store.appendMessage({ id: "failed", role: "user", content: [{ type: "text", text: "lost" }] }),
        store.appendMessage({ id: "next", role: "user", content: [{ type: "text", text: "saved" }] }),
      ]);
      await store.close();

      expect(failed).toMatchObject({ status: "rejected", reason: { code: "SESSION_WRITE_STALLED" } });
      expect(next).toMatchObject({ status: "fulfilled", value: { id: "next", parentId: root.id } });
      expect(store.getEntry("failed")).toBeUndefined();
      expect(await readFile(filePath, "utf8")).not.toContain("\n\n");
      const reloaded = await SessionStore.open(filePath, { readOnly: true });
      expect(reloaded.getRecoveryWarnings().map((w) => w.code)).toEqual(
        prefixBytes === 0 ? [] : ["MALFORMED_MIDFILE_LINE"],
      );
      expect(reloaded.getBranch()).toEqual(store.getBranch());
    },
  );
});
