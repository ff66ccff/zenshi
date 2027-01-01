import { afterEach, describe, expect, it, vi } from "vitest";
import { StdioMcpTransport, StreamableHttpMcpTransport } from "../src/index.js";

function httpWith(response: Response): StreamableHttpMcpTransport {
  vi.stubGlobal("fetch", async () => response);
  return new StreamableHttpMcpTransport({ url: "https://mcp.invalid/" });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MCP response correlation", () => {
  it.each([
    { id: 2, result: "another call" },
    { id: "1", result: "string id" },
    { result: "missing id" },
    { id: null, error: { code: -32600, message: "unrelated error" } },
  ])("rejects an unrelated direct HTTP reply %j", async (reply) => {
    const transport = httpWith(Response.json({ jsonrpc: "2.0", ...reply }));
    await expect(transport.sendRequest("ping")).rejects.toThrow(/id=1.*ping/);
  });

  it.each([
    { jsonrpc: "1.0", result: "wrong version" },
    { result: null, error: { code: -32000, message: "ambiguous" } },
    { error: null },
    { error: { code: "invalid", message: "bad code" } },
    {},
  ])("rejects a malformed reply for the expected id %j", async (reply) => {
    const transport = httpWith(Response.json({ jsonrpc: "2.0", id: 1, ...reply }));
    await expect(transport.sendRequest("ping")).rejects.toThrow("Invalid JSON-RPC response");
  });

  it("selects the exact numeric reply in a mixed batch, preserving null results", async () => {
    const transport = httpWith(Response.json([
      { jsonrpc: "2.0", id: true, result: "boolean" },
      { jsonrpc: "2.0", id: [1], result: "array" },
      { jsonrpc: "2.0", id: "1", result: "string" },
      { jsonrpc: "2.0", id: 1, method: "roots/list" },
      { jsonrpc: "2.0", id: 1, result: null },
    ]));
    await expect(transport.sendRequest("ping")).resolves.toBeNull();
  });

  it("delivers SSE notifications and skips server requests and unrelated errors", async () => {
    const progress = { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } };
    const frames = [
      { id: "1", error: { code: -32000, message: "unrelated" } },
      { id: 1, method: "roots/list" },
      progress,
      { id: 1, result: "matched" },
    ];
    const body = frames.map((frame) => `data: ${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n\n`);
    const transport = httpWith(new Response(body.join(""), {
      headers: { "Content-Type": "text/event-stream" },
    }));
    const notify = vi.fn();
    transport.onNotification(notify);
    await expect(transport.sendRequest("tools/call")).resolves.toBe("matched");
    expect(notify).toHaveBeenCalledExactlyOnceWith(progress);
  });

  it("releases a still-open SSE body when the matching reply is an error", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const reply = { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "failed" } };
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(reply)}\n\n`));
      },
      cancel,
    });
    const transport = httpWith(new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
    await expect(transport.sendRequest("ping")).rejects.toThrow("MCP JSON-RPC error (-32000): failed");
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it("keeps concurrent stdio calls distinct through out-of-order and malformed replies", async () => {
    const server = `
      const lines = require("node:readline").createInterface({ input: process.stdin });
      const send = reply => console.log(JSON.stringify({ jsonrpc: "2.0", ...reply }));
      const ids = [];
      lines.on("line", line => {
        const { id } = JSON.parse(line);
        ids.push(id);
        if (ids.length === 2) {
          send({ id: String(ids[0]), result: "wrong" });
          send({ id: [id], result: "wrong" });
          send({ id, error: { code: -32001, message: "second failed" } });
          send({ id: ids[0], result: "first" });
        } else if (ids.length === 3) {
          send({ id, error: { code: -32000 } });
        }
      });
    `;
    const transport = new StdioMcpTransport({ command: process.execPath, args: ["-e", server] });
    try {
      const first = transport.sendRequest("ping");
      const second = transport.sendRequest("tools/list");
      await Promise.all([
        expect(first).resolves.toBe("first"),
        expect(second).rejects.toThrow("MCP JSON-RPC error (-32001): second failed"),
      ]);
      await expect(transport.sendRequest("ping")).rejects.toThrow("Invalid JSON-RPC response");
    } finally {
      await transport.dispose();
    }
  });
});
