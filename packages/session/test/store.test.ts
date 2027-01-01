import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_SCHEMA_VERSION,
  SessionError,
  SessionSchemaError,
  SessionStore,
  type SessionRecoveryWarning,
  computePrefixHash,
  generateEntryId,
  listSessionFiles,
} from "../src/index.js";

describe("SessionStore persistence and crash recovery", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "zenshi-session-store-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("generates unique, lexicographically monotonic entry IDs across rapid bursts", () => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i += 1) {
      const id = generateEntryId();
      expect(id).toMatch(/^[0-9a-z]{15}$/);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
      if (i > 0) {
        const prev = ids[i - 1]!;
        // Time + sequence prefix (first 11 chars) must never go backward.
        expect(id.slice(0, 11) >= prev.slice(0, 11)).toBe(true);
      }
      ids.push(id);
    }
  });

  it("persists and reloads all 5 entry kinds with exact fidelity and LF-only UTF-8 JSONL", async () => {
    const filePath = path.join(tmpDir, "nested", "dir", "session-v1.jsonl");
    const prefixHash = computePrefixHash("stable system prompt v1");

    const store = await SessionStore.create({
      filePath,
      cwd: "D:\\Projects\\Demo",
      title: "Refactor parser",
      metadata: { source: "cli" },
      fsync: true,
    });

    const u1 = await store.appendMessage({
      role: "user",
      content: [{ type: "text", text: "Inspect src/parser.ts and summarize issues." }],
    });

    const mc1 = await store.appendModelChange({
      model: "claude-sonnet-4-5",
      provider: "anthropic-messages",
      routingGroup: "group/coding",
      reason: "initial",
    });

    const a1 = await store.appendMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Need to read src/parser.ts first.", signature: "sig_01" },
        { type: "text", text: "Reading src/parser.ts now." },
      ],
      toolCalls: [{ id: "tc_1", name: "read", arguments: { path: "src/parser.ts" } }],
      model: "claude-sonnet-4-5",
      stopReason: "tool_use",
      usage: {
        inputTokens: 1200,
        outputTokens: 85,
        cacheReadTokens: 900,
        cacheWriteTokens: 150,
        reasoningTokens: 40,
        totalTokens: 1285,
        estimatedCostUsd: 0.0042,
      },
    });

    const tr1 = await store.appendMessage({
      role: "tool_result",
      toolCallId: "tc_1",
      toolName: "read",
      isError: false,
      content: [
        { type: "text", text: "1: export function parse() { return 42; }" },
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=", detail: "low" },
      ],
    });

    const custom1 = await store.appendCustom({
      customType: "plugin:metrics/checkpoint",
      data: { latencyMs: 142, ok: true },
    });

    const lbl1 = await store.appendBranchLabel(tr1.id, "after-read");

    const cmp1 = await store.appendCompaction({
      summary: "Inspected src/parser.ts; parse() returns 42.",
      firstKeptEntryId: a1.id,
      tokensBefore: 1285,
      tokensAfter: 300,
      summaryVersion: 1,
      preservedPrefixHash: prefixHash,
      compactedEntryCount: 1,
      previousCompactionId: null,
      details: { filesRead: ["src/parser.ts"] },
    });

    await store.close();

    // Verify raw disk formatting: strict UTF-8 LF without CRLF.
    const rawText = await readFile(filePath, "utf8");
    expect(rawText.includes("\r\n")).toBe(false);
    expect(rawText.endsWith("\n")).toBe(true);
    const lines = rawText.trimEnd().split("\n");
    expect(lines).toHaveLength(8); // 1 header + 7 entries

    // Reload and verify complete structural round-trip.
    const reloaded = await SessionStore.open(filePath);
    expect(reloaded.getRecoveryWarnings()).toHaveLength(0);
    expect(reloaded.getHeader()).toEqual({
      kind: "session_header",
      schemaVersion: SESSION_SCHEMA_VERSION,
      sessionId: store.getHeader().sessionId,
      cwd: "D:\\Projects\\Demo",
      createdAt: store.getHeader().createdAt,
      title: "Refactor parser",
      metadata: { source: "cli" },
    });

    expect(reloaded.getLeafId()).toBe(cmp1.id);
    expect(reloaded.getEntries()).toEqual([u1, mc1, a1, tr1, custom1, lbl1, cmp1]);
    expect(reloaded.getLabel(tr1.id)).toBe("after-read");
    expect(reloaded.getBranch().map((e) => e.id)).toEqual([
      u1.id,
      mc1.id,
      a1.id,
      tr1.id,
      custom1.id,
      lbl1.id,
      cmp1.id,
    ]);
  });

  it("serializes concurrent appends without interleaving bytes or breaking parent links", async () => {
    const filePath = path.join(tmpDir, "concurrent.jsonl");
    const store = await SessionStore.create({
      filePath,
      cwd: tmpDir,
      fsync: false,
    });

    const appended = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        store.appendMessage({
          role: i % 2 === 0 ? "user" : "assistant",
          content: [{ type: "text", text: `turn-${i}` }],
        }),
      ),
    );
    await store.close();

    expect(appended).toHaveLength(25);
    expect(appended[0]?.parentId).toBeNull();
    for (let i = 1; i < appended.length; i += 1) {
      expect(appended[i]?.parentId).toBe(appended[i - 1]?.id);
    }

    const reloaded = await SessionStore.open(filePath);
    expect(reloaded.getRecoveryWarnings()).toHaveLength(0);
    expect(reloaded.getBranch()).toHaveLength(25);
  });

  it("recovers cleanly from a truncated trailing JSONL line after a simulated crash", async () => {
    const filePath = path.join(tmpDir, "crash-truncated.jsonl");
    const store = await SessionStore.create({ filePath, cwd: tmpDir });

    const m1 = await store.appendMessage({
      role: "user",
      content: [{ type: "text", text: "First valid turn" }],
    });
    const m2 = await store.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Second valid turn" }],
    });
    await store.close();

    // Simulate power loss mid-write of a third entry (truncated JSON without trailing LF).
    const corruptTail = `{"kind":"message","id":"trunc001","parentId":"${m2.id}","timestamp":1735000000,"role":"user","content":[{"type":"text","text":"half wr`;
    await appendFile(filePath, corruptTail, "utf8");

    const callbackWarnings: SessionRecoveryWarning[] = [];
    const recovered = await SessionStore.open(filePath, {
      onRecoveryWarning: (w) => callbackWarnings.push(w),
    });

    expect(callbackWarnings).toHaveLength(1);
    expect(recovered.getRecoveryWarnings()).toEqual(callbackWarnings);
    const warning = callbackWarnings[0]!;
    expect(warning.code).toBe("TRUNCATED_TRAILING_LINE");
    expect(warning.lineNumber).toBe(4);
    expect(warning.rawSnippet).toContain("trunc001");
    expect(warning.quarantinedFilePath).toBeDefined();

    // Quarantine sidecar holds the exact corrupt bytes removed from the file.
    const quarantinedBytes = await readFile(warning.quarantinedFilePath!, "utf8");
    expect(quarantinedBytes).toBe(corruptTail);

    // Valid prefix recovered completely intact.
    expect(recovered.getLeafId()).toBe(m2.id);
    expect(recovered.getBranch().map((e) => e.id)).toEqual([m1.id, m2.id]);

    // Subsequent appends onto the repaired store persist cleanly and reload with zero warnings.
    const m3 = await recovered.appendMessage({
      role: "user",
      content: [{ type: "text", text: "Clean post-recovery turn" }],
    });
    expect(m3.parentId).toBe(m2.id);
    await recovered.close();

    const reopened = await SessionStore.open(filePath);
    expect(reopened.getRecoveryWarnings()).toHaveLength(0);
    expect(reopened.getBranch().map((e) => e.id)).toEqual([m1.id, m2.id, m3.id]);
  });

  it("handles schema-invalid trailing entries, readOnly recovery, and repairCorruptTail=false", async () => {
    const filePath = path.join(tmpDir, "crash-invalid-entry.jsonl");
    const store = await SessionStore.create({ filePath, cwd: tmpDir });
    const m1 = await store.appendMessage({
      role: "user",
      content: [{ type: "text", text: "Valid message" }],
    });
    await store.close();

    // Append valid JSON that violates schema (missing required fields, no trailing newline).
    await appendFile(filePath, `{"kind":"message","id":"bad1","role":"unknown"}`, "utf8");

    // 1. readOnly mode reports warning without mutating disk or creating sidecars.
    const rawBefore = await readFile(filePath, "utf8");
    const ro = await SessionStore.open(filePath, { readOnly: true });
    expect(ro.isReadOnly()).toBe(true);
    expect(ro.getRecoveryWarnings()).toHaveLength(1);
    expect(ro.getRecoveryWarnings()[0]?.code).toBe("MALFORMED_TRAILING_ENTRY");
    expect(ro.getRecoveryWarnings()[0]?.quarantinedFilePath).toBeUndefined();
    expect(ro.getLeafId()).toBe(m1.id);
    expect(await readFile(filePath, "utf8")).toBe(rawBefore);
    await expect(
      ro.appendMessage({ role: "assistant", content: [{ type: "text", text: "nope" }] }),
    ).rejects.toThrow(SessionError);

    // 2. repairCorruptTail: false leaves disk tail intact yet prepends LF before next append.
    const noRepair = await SessionStore.open(filePath, { repairCorruptTail: false });
    expect(noRepair.getRecoveryWarnings()).toHaveLength(1);
    const m2 = await noRepair.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Survived without truncation" }],
    });
    expect(m2.parentId).toBe(m1.id);

    // Reopening sees the old bad line as mid-file warning and still recovers m1 + m2 cleanly.
    const after = await SessionStore.open(filePath, { readOnly: true });
    expect(after.getBranch().map((e) => e.id)).toEqual([m1.id, m2.id]);
    expect(after.getRecoveryWarnings().map((w) => w.code)).toEqual([
      "MALFORMED_MIDFILE_LINE",
    ]);
  });

  it("recovers valid entries around mid-file corruption and reports orphaned entries", async () => {
    const filePath = path.join(tmpDir, "midfile-corrupt.jsonl");
    const store = await SessionStore.create({ filePath, cwd: tmpDir });
    const m1 = await store.appendMessage({
      role: "user",
      content: [{ type: "text", text: "Root message" }],
    });
    await store.close();

    // Inject corrupt line, an entry whose parentId was lost, and a valid entry attached to m1.
    const orphanLine = JSON.stringify({
      kind: "message",
      id: "orphan001",
      parentId: "missing_parent",
      timestamp: Date.now(),
      role: "assistant",
      content: [{ type: "text", text: "orphaned" }],
    });
    const validChild = JSON.stringify({
      kind: "message",
      id: "child001",
      parentId: m1.id,
      timestamp: Date.now(),
      role: "assistant",
      content: [{ type: "text", text: "recovered child" }],
    });
    await appendFile(
      filePath,
      `{corrupt_mid_line\n${orphanLine}\n${validChild}\n`,
      "utf8",
    );

    const recovered = await SessionStore.open(filePath, { readOnly: true });
    expect(recovered.getRecoveryWarnings().map((w) => w.code)).toEqual([
      "MALFORMED_MIDFILE_LINE",
      "ORPHANED_ENTRY",
    ]);
    expect(recovered.getBranch().map((e) => e.id)).toEqual([m1.id, "child001"]);
  });

  it("keeps descendants of a bookmark whose target was lost during recovery", async () => {
    const filePath = path.join(tmpDir, "lost-target.jsonl");
    const store = await SessionStore.create({ filePath, cwd: tmpDir });
    const root = await store.appendMessage({ role: "user", content: [] });
    const valid = await store.appendBranchLabel(root.id, "review");
    await store.close();

    const bookmark = { ...valid, id: "bookmark", parentId: valid.id, targetId: "lost" };
    const child = { ...root, id: "child", parentId: bookmark.id };
    const lines = [{ id: "lost" }, bookmark, child].map((entry) => JSON.stringify(entry));
    await appendFile(filePath, `${lines.join("\n")}\n`);
    const before = await readFile(filePath);

    const recovered = await SessionStore.open(filePath);
    try {
      expect(recovered.getRecoveryWarnings().map((w) => w.code)).toEqual([
        "MALFORMED_MIDFILE_LINE",
      ]);
      expect(recovered.getBranch()).toEqual([root, valid, bookmark, child]);
      const tree = recovered.getSessionTree();
      expect(tree.resolveLabel("review")).toBe(root.id);
      expect(tree.getAllLabels()).toEqual(new Map([[root.id, "review"]]));
    } finally {
      await recovered.close();
    }
    expect(await readFile(filePath)).toEqual(before);
  });

  it("tolerates UTF-8 BOM, CRLF line endings, and missing final newline on reload", async () => {
    const filePath = path.join(tmpDir, "bom-crlf.jsonl");
    const header = JSON.stringify({
      kind: "session_header",
      schemaVersion: 1,
      sessionId: "ses_bomtest",
      cwd: "D:\\Work",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const entry = JSON.stringify({
      kind: "message",
      id: "msg_001",
      parentId: null,
      timestamp: 1735689600000,
      role: "user",
      content: [{ type: "text", text: "hello from windows editor" }],
    });
    const bomBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(`${header}\r\n${entry}`, "utf8"), // intentionally no trailing LF
    ]);
    await writeFile(filePath, bomBytes);

    const store = await SessionStore.open(filePath);
    expect(store.getRecoveryWarnings()).toHaveLength(0);
    expect(store.getHeader().sessionId).toBe("ses_bomtest");
    expect(store.getLeafId()).toBe("msg_001");

    // Appending must start cleanly on a new line.
    const m2 = await store.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "appended cleanly" }],
    });
    const reloaded = await SessionStore.open(filePath);
    expect(reloaded.getRecoveryWarnings()).toHaveLength(0);
    expect(reloaded.getBranch().map((e) => e.id)).toEqual(["msg_001", m2.id]);
  });

  it("rejects empty files, unsupported schema versions, and accidental overwrite", async () => {
    const emptyFile = path.join(tmpDir, "empty.jsonl");
    await writeFile(emptyFile, "", "utf8");
    await expect(SessionStore.open(emptyFile)).rejects.toThrow(SessionSchemaError);

    const futureFile = path.join(tmpDir, "v99.jsonl");
    await writeFile(
      futureFile,
      `${JSON.stringify({
        kind: "session_header",
        schemaVersion: 99,
        sessionId: "ses_future",
        cwd: tmpDir,
        createdAt: "2026-01-01T00:00:00.000Z",
      })}\n`,
      "utf8",
    );
    await expect(SessionStore.open(futureFile)).rejects.toThrow(SessionSchemaError);

    const existing = path.join(tmpDir, "exists.jsonl");
    await SessionStore.create({ filePath: existing, cwd: tmpDir });
    await expect(
      SessionStore.create({ filePath: existing, cwd: tmpDir, overwrite: false }),
    ).rejects.toThrow();
  });

  it("supports ephemeral inMemory mode and listSessionFiles skipping quarantine sidecars", async () => {
    const mem = SessionStore.inMemory({ cwd: "D:\\Scratch", title: "Ephemeral" });
    expect(mem.getFilePath()).toBeNull();
    const m1 = await mem.appendMessage({
      role: "user",
      content: [{ type: "text", text: "In-memory message" }],
    });
    expect(mem.getLeafId()).toBe(m1.id);
    expect(mem.getBranch()).toHaveLength(1);

    const f1 = path.join(tmpDir, "s1.jsonl");
    const f2 = path.join(tmpDir, "s2.jsonl");
    const s1 = await SessionStore.create({ filePath: f1, cwd: tmpDir, title: "Alpha" });
    await s1.close();
    const s2 = await SessionStore.create({ filePath: f2, cwd: tmpDir, title: "Beta" });
    await s2.close();
    // Sidecar and non-session noise must be ignored cleanly.
    await writeFile(path.join(tmpDir, "s1.jsonl.corrupt-123.jsonl"), "garbage", "utf8");
    await writeFile(path.join(tmpDir, "notes.txt"), "not a session", "utf8");

    const listed = await listSessionFiles(tmpDir);
    expect(listed).toHaveLength(2);
    expect(listed.map((s) => s.title).sort()).toEqual(["Alpha", "Beta"]);
  });

  it("quarantines NUL-filled power-loss tail bytes and supports quarantineSidecar=false", async () => {
    const filePath = path.join(tmpDir, "nul-crash.jsonl");
    const store = await SessionStore.create({ filePath, cwd: tmpDir });
    const m1 = await store.appendMessage({
      role: "user",
      content: [{ type: "text", text: "Persisted before power cut" }],
    });
    await store.close();

    // Simulate zero-filled disk block + partial trailing line.
    await appendFile(filePath, Buffer.from([0x00, 0x00, 0x00, 0x00, 0x7b, 0x22]));

    const recovered = await SessionStore.open(filePath, {
      quarantineSidecar: false,
    });
    expect(recovered.getRecoveryWarnings()).toHaveLength(1);
    expect(recovered.getRecoveryWarnings()[0]?.code).toBe("TRUNCATED_TRAILING_LINE");
    expect(recovered.getRecoveryWarnings()[0]?.quarantinedFilePath).toBeUndefined();
    expect(recovered.getLeafId()).toBe(m1.id);

    const m2 = await recovered.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Recovered cleanly without sidecar" }],
    });
    await recovered.close();

    const reopened = await SessionStore.open(filePath);
    expect(reopened.getRecoveryWarnings()).toHaveLength(0);
    expect(reopened.getBranch().map((e) => e.id)).toEqual([m1.id, m2.id]);
  });
});
