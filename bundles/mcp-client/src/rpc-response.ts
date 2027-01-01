export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Reply = Record<string, unknown> & { readonly id: number };

// Both transports issue numeric ids. Server requests have their own id space.
export function isReply(value: unknown): value is Reply {
  return isRecord(value) && typeof value["id"] === "number" && !("method" in value);
}

export function decodeReply(reply: Reply): { result: unknown } | { error: Error } {
  const invalid = () => ({ error: new Error(`Invalid JSON-RPC response payload for id=${reply.id}.`) });
  if (reply["jsonrpc"] !== "2.0" || ("result" in reply) === ("error" in reply)) {
    return invalid();
  }
  if ("result" in reply) return { result: reply["result"] };

  const error = reply["error"];
  if (!isRecord(error) || !Number.isInteger(error["code"]) || typeof error["message"] !== "string") {
    return invalid();
  }
  return { error: new Error(`MCP JSON-RPC error (${error["code"]}): ${error["message"]}`) };
}
