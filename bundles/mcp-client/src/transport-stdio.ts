import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { decodeReply, isRecord, isReply } from "./rpc-response.js";
import type {
  JsonRpcNotification,
  JsonRpcRequest,
  McpNotificationHandler,
  McpTransport,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_STDERR_BYTES = 16 * 1024;
const GRACEFUL_EXIT_WAIT_MS = 400;

export interface StdioTransportOptions {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly requestTimeoutMs?: number;
}

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly onAbort?: () => void;
  readonly signal?: AbortSignal;
}

/**
 * Terminate a child process tree deterministically across Windows and POSIX.
 */
function forceKillChildTree(pid: number | undefined, child: ChildProcess): void {
  if (pid === undefined) {
    try {
      child.kill("SIGKILL");
    } catch {
      // already exited
    }
    return;
  }

  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  } else {
    try {
      child.kill("SIGKILL");
    } catch {
      // already exited
    }
  }
}

/**
 * Resolve Windows stdio commands so bare shims (`npx`, `pnpm`, `uvx`, `npm`, `yarn`, `node`)
 * and explicit `.cmd`/`.bat` wrappers spawn deterministically without CVE-2024-27980 `EINVAL`
 * or `ENOENT`.
 */
export function resolveStdioSpawnSpec(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
): {
  readonly file: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments?: boolean;
} {
  if (process.platform !== "win32") {
    return { file: command, args };
  }

  const trimmed = command.trim();
  const hasPathSep = trimmed.includes("\\") || trimmed.includes("/");
  const ext = path.extname(trimmed).toLowerCase();

  const findOnPath = (baseName: string, extensions: readonly string[]): string | null => {
    const rawPath = env["PATH"] ?? env["Path"] ?? process.env["PATH"] ?? "";
    const searchDirs = [
      ...(cwd ? [cwd] : []),
      ...rawPath.split(";").map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean),
    ];
    for (const dir of searchDirs) {
      for (const candExt of extensions) {
        const candidate = path.join(dir, `${baseName}${candExt}`);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
          }
        } catch {
          // Ignore unreadable PATH segments
        }
      }
    }
    return null;
  };

  let resolvedFile = trimmed;
  if (!ext) {
    if (hasPathSep) {
      const baseDir = cwd ? path.resolve(cwd, trimmed) : path.resolve(trimmed);
      for (const candExt of [".exe", ".com", ".cmd", ".bat"]) {
        if (fs.existsSync(`${baseDir}${candExt}`)) {
          resolvedFile = `${baseDir}${candExt}`;
          break;
        }
      }
    } else {
      const exeHit = findOnPath(trimmed, [".exe", ".com"]);
      if (exeHit) {
        return { file: exeHit, args };
      }
      const cmdHit = findOnPath(trimmed, [".cmd", ".bat"]);
      if (cmdHit) {
        resolvedFile = cmdHit;
      }
    }
  } else if (!hasPathSep && (ext === ".cmd" || ext === ".bat" || ext === ".exe" || ext === ".com")) {
    const hit = findOnPath(trimmed.slice(0, -ext.length), [ext]);
    if (hit) {
      resolvedFile = hit;
    }
  }

  const resolvedExt = path.extname(resolvedFile).toLowerCase();
  if (resolvedExt === ".cmd" || resolvedExt === ".bat") {
    const quoteCmdToken = (token: string, isExe = false): string => {
      if (token.length > 0 && /^[A-Za-z0-9_./:\\=-]+$/.test(token) && !token.includes(" ")) {
        return isExe && token.includes(":") ? `"${token}"` : token;
      }
      const escaped = token
        .replace(/%/g, "%%")
        .replace(/(\\*)"/g, '$1$1\\"')
        .replace(/(\\+)$/g, "$1$1");
      return `"${escaped}"`;
    };
    const comspec = env["ComSpec"] ?? env["COMSPEC"] ?? process.env["ComSpec"] ?? "cmd.exe";
    const innerCmd = [
      quoteCmdToken(resolvedFile, true),
      ...args.map((a) => quoteCmdToken(a, false)),
    ].join(" ");
    return {
      file: comspec,
      args: ["/d", "/s", "/c", `"${innerCmd}"`],
      windowsVerbatimArguments: true,
    };
  }

  return { file: resolvedFile, args };
}

/**
 * Stdio JSON-RPC 2.0 MCP transport backed by a managed child process.
 * Supports both newline-delimited JSON-RPC framing (MCP standard) and
 * `Content-Length` framed messages.
 */
export class StdioMcpTransport implements McpTransport {
  public readonly kind = "stdio" as const;

  private readonly child: ChildProcess;
  private readonly requestTimeoutMs: number;
  private readonly pending = new Map<number, PendingCall>();
  private readonly notificationHandlers = new Set<McpNotificationHandler>();
  private nextId = 1;
  private buffer: Buffer = Buffer.alloc(0);
  private stderrText = "";
  private disposed = false;
  private closedError: Error | null = null;

  constructor(options: StdioTransportOptions) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;

    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(options.env ?? {}),
    };

    const spawnSpec = resolveStdioSpawnSpec(
      options.command,
      options.args ?? [],
      mergedEnv,
      options.cwd,
    );

    this.child = spawn(spawnSpec.file, [...spawnSpec.args], {
      cwd: options.cwd,
      env: mergedEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(spawnSpec.windowsVerbatimArguments
        ? { windowsVerbatimArguments: true }
        : {}),
    });

    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(chunk);
    });

    this.child.stderr?.on("data", (chunk: Buffer) => {
      if (this.stderrText.length < MAX_STDERR_BYTES) {
        this.stderrText += chunk.toString("utf8");
        if (this.stderrText.length > MAX_STDERR_BYTES) {
          this.stderrText = this.stderrText.slice(-MAX_STDERR_BYTES);
        }
      }
    });

    this.child.on("error", (err) => {
      this.failAllPending(new Error(`MCP stdio process error: ${err.message}`));
    });

    this.child.on("exit", (code, signal) => {
      const detail = this.stderrText.trim()
        ? ` stderr=${this.stderrText.trim().slice(-400)}`
        : "";
      this.failAllPending(
        new Error(
          `MCP stdio process exited unexpectedly (code=${String(code)}, signal=${String(signal)}).${detail}`,
        ),
      );
    });
  }

  /**
   * Diagnostic stderr captured from the child process.
   */
  public get stderr(): string {
    return this.stderrText;
  }

  /**
   * Process ID of the spawned child, if active.
   */
  public get pid(): number | undefined {
    return this.child.pid;
  }

  public onNotification(handler: McpNotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => {
      this.notificationHandlers.delete(handler);
    };
  }

  public sendRequest(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.disposed) {
      return Promise.reject(new Error("MCP stdio transport has been disposed."));
    }
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`MCP request "${method}" aborted before send.`));
    }

    const id = this.nextId;
    this.nextId += 1;

    const payload: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.cleanupPending(id);
        reject(new Error(`MCP stdio request "${method}" timed out after ${this.requestTimeoutMs}ms.`));
      }, this.requestTimeoutMs);
      timer.unref?.();

      const onAbort = signal
        ? () => {
            this.cleanupPending(id);
            reject(new Error(`MCP stdio request "${method}" aborted.`));
          }
        : undefined;

      if (signal && onAbort) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, { resolve, reject, timer, onAbort, signal });

      const serialized = `${JSON.stringify(payload)}\n`;
      if (!this.child.stdin || this.child.stdin.destroyed) {
        this.cleanupPending(id);
        reject(new Error("MCP stdio stdin stream is not writable."));
        return;
      }
      this.child.stdin.write(serialized, "utf8", (err) => {
        if (err) {
          this.cleanupPending(id);
          reject(new Error(`Failed writing MCP stdio request "${method}": ${err.message}`));
        }
      });
    });
  }

  public async sendNotification(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> {
    if (this.disposed) {
      throw new Error("MCP stdio transport has been disposed.");
    }
    if (this.closedError) {
      throw this.closedError;
    }
    const payload: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    };

    await new Promise<void>((resolve, reject) => {
      if (!this.child.stdin || this.child.stdin.destroyed) {
        reject(new Error("MCP stdio stdin stream is not writable."));
        return;
      }
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8", (err) => {
        if (err) reject(new Error(`Failed writing MCP notification "${method}": ${err.message}`));
        else resolve();
      });
    });
  }

  public async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.failAllPending(new Error("MCP stdio transport disposed."));

    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }

    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        this.child.off("exit", onExit);
        resolve();
      };

      const onExit = (): void => done();
      this.child.once("exit", onExit);

      try {
        this.child.kill("SIGTERM");
      } catch {
        // ignore
      }

      const killTimer = setTimeout(() => {
        forceKillChildTree(this.child.pid, this.child);
        done();
      }, GRACEFUL_EXIT_WAIT_MS);
      killTimer.unref?.();
    });
  }

  private cleanupPending(id: number): PendingCall | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    return entry;
  }

  private failAllPending(err: Error): void {
    if (!this.closedError) {
      this.closedError = err;
    }
    for (const id of [...this.pending.keys()]) {
      const entry = this.cleanupPending(id);
      entry?.reject(err);
    }
  }

  private handleStdoutChunk(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length > 0) {
      // Skip leading CR/LF whitespace between frames
      let trimOffset = 0;
      while (
        trimOffset < this.buffer.length &&
        (this.buffer[trimOffset] === 0x0d || this.buffer[trimOffset] === 0x0a)
      ) {
        trimOffset += 1;
      }
      if (trimOffset > 0) {
        this.buffer = this.buffer.subarray(trimOffset);
        if (this.buffer.length === 0) return;
      }

      // Check for Content-Length framed message
      const headPreview = this.buffer.subarray(0, Math.min(32, this.buffer.length)).toString("ascii");
      if (/^Content-Length:/i.test(headPreview)) {
        const headerSep = this.buffer.indexOf("\r\n\r\n");
        if (headerSep === -1) return; // Wait for full header
        const headerStr = this.buffer.subarray(0, headerSep).toString("ascii");
        const lenMatch = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!lenMatch) {
          this.buffer = this.buffer.subarray(headerSep + 4);
          continue;
        }
        const contentLen = Number.parseInt(lenMatch[1]!, 10);
        const bodyStart = headerSep + 4;
        const frameEnd = bodyStart + contentLen;
        if (this.buffer.length < frameEnd) return; // Wait for full body

        const jsonStr = this.buffer.subarray(bodyStart, frameEnd).toString("utf8");
        this.buffer = this.buffer.subarray(frameEnd);
        this.dispatchJsonMessage(jsonStr);
        continue;
      }

      // Standard newline-delimited JSON-RPC frame
      const newlineIdx = this.buffer.indexOf(0x0a);
      if (newlineIdx === -1) return; // Wait for newline
      const lineStr = this.buffer.subarray(0, newlineIdx).toString("utf8").trim();
      this.buffer = this.buffer.subarray(newlineIdx + 1);
      if (lineStr.length > 0) {
        this.dispatchJsonMessage(lineStr);
      }
    }
  }

  private dispatchJsonMessage(rawJson: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    // JSON-RPC Response (carries id + result|error)
    if (isReply(parsed)) {
      const pending = this.cleanupPending(parsed.id);
      if (!pending) return;

      const reply = decodeReply(parsed);
      if ("error" in reply) {
        pending.reject(reply.error);
      } else {
        pending.resolve(reply.result);
      }
      return;
    }

    // Server-initiated notification (carries method without id)
    if (typeof parsed["method"] === "string" && !("id" in parsed)) {
      const notification: JsonRpcNotification = {
        jsonrpc: "2.0",
        method: parsed["method"],
        ...(isRecord(parsed["params"]) ? { params: parsed["params"] } : {}),
      };
      for (const handler of this.notificationHandlers) {
        try {
          handler(notification);
        } catch {
          // isolate observer errors
        }
      }
    }
  }
}
