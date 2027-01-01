import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSessionHeader,
  listSessionFiles,
  SessionSchemaError,
  SessionStore,
} from "../src/index.js";

const header = createSessionHeader({
  sessionId: "ses_discovery",
  cwd: "/workspace",
  createdAt: "2026-01-01T00:00:00.000Z",
  title: "Project",
});
const line = JSON.stringify(header);
const limit = 64 * 1024;

describe("session file discovery", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "zenshi-discovery-"));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("lists the first nonempty record with the same metadata as replay", async () => {
    const filePath = path.join(directory, "session.jsonl");
    const entry = JSON.stringify({
      kind: "message",
      id: "msg_1",
      parentId: null,
      timestamp: 1,
      role: "user",
      content: [{ type: "text", text: "hello" }],
    });
    const bytes = Buffer.from(`\uFEFF\r\n \t\r\n\u3000\n${line}\r\n${entry}`);
    await writeFile(filePath, bytes);
    await utimes(filePath, 2, 2);
    const info = await stat(filePath);
    const store = await SessionStore.open(filePath, { readOnly: true });
    expect(store.getHeader()).toEqual(header);
    expect(store.getLeafId()).toBe("msg_1");
    await store.close();

    const older = path.join(directory, "older.jsonl");
    await writeFile(older, "\uFEFF" + JSON.stringify({ ...header, sessionId: "ses_older" }));
    await utimes(older, 1, 1);
    expect(await listSessionFiles(directory)).toEqual([
      {
        filePath,
        sessionId: header.sessionId,
        cwd: header.cwd,
        createdAt: header.createdAt,
        title: header.title,
        updatedAt: info.mtime.toISOString(),
        sizeBytes: bytes.length,
      },
      expect.objectContaining({ sessionId: "ses_older" }),
    ]);
    expect(await readFile(filePath)).toEqual(bytes);
  });

  it("handles split CRLF and UTF-8 characters before EOF without a final newline", async () => {
    const prefix = " ".repeat(4095) + "\r\n";
    // Put the first byte of the final character at the end of the second 4 KiB read.
    const padding = 8191 - prefix.length - line.indexOf("Project");
    const title = "x".repeat(padding) + "雪";
    const filePath = path.join(directory, "split.jsonl");
    await writeFile(filePath, prefix + JSON.stringify({ ...header, title }));
    const listed = await listSessionFiles(directory);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.title).toBe(title);
  });

  it.each([
    ["malformed JSON after blank lines", "\n\t\ninvalid"],
    ["an invalid schema", "{}"],
    ["non-JSON whitespace", "\u00a0" + line],
    ["a misplaced BOM", line + "\uFEFF"],
    ["junk after a parseable prefix at the byte limit", line.padStart(limit) + "junk"],
  ])("rejects %s even when a valid header follows", async (_, invalid) => {
    const filePath = path.join(directory, "invalid.jsonl");
    await writeFile(filePath, `${invalid}\n${line}\n`);
    await expect(SessionStore.open(filePath, { readOnly: true })).rejects.toThrow(
      SessionSchemaError,
    );
    expect(await listSessionFiles(directory)).toEqual([]);
  });

  it.each([
    ["EOF", ""],
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("accepts a complete header at the byte limit before %s", async (_, end) => {
    await writeFile(path.join(directory, "limit.jsonl"), line.padStart(limit) + end);
    const listed = await listSessionFiles(directory);
    expect(listed.map((file) => file.sessionId)).toEqual([header.sessionId]);
  });

  it("counts blank lines toward the scan limit and skips empty files", async () => {
    await writeFile(path.join(directory, "empty.jsonl"), "");
    await writeFile(path.join(directory, "blank.jsonl"), "\uFEFF \t\n\r\n");
    await writeFile(path.join(directory, "late.jsonl"), "\n".repeat(limit) + line);
    await writeFile(path.join(directory, "oversize.jsonl"), line.padStart(limit + 1) + "\n");
    expect(await listSessionFiles(directory)).toEqual([]);
  });
});
