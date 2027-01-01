/**
 * Zero-dependency WHATWG-compliant Server-Sent Events (SSE) parser and encoder.
 *
 * Handles arbitrary chunk boundaries, multi-byte UTF-8 sequences split across
 * packets, CRLF / LF / standalone CR line endings (including `\r` / `\n` split
 * across chunks), multi-line `data:` concatenation, comments, EOF flush, and
 * `AbortSignal` cancellation without leaking underlying readers.
 */

export interface SseEvent {
  readonly event?: string;
  readonly data: string;
  readonly id?: string;
  readonly retry?: number;
}

export interface ParseSseOptions {
  /** Stop pending reads and buffered events without waiting for source cleanup. */
  readonly signal?: AbortSignal;
  /** Optional callback invoked for SSE comment lines (`:keep-alive`, etc.). */
  readonly onComment?: (comment: string) => void;
}

export type SseSource =
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array | string>;

function createAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(typeof reason === "string" ? reason : "SSE stream aborted");
  err.name = "AbortError";
  return err;
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

function isReadableStream(source: SseSource): source is ReadableStream<Uint8Array> {
  return (
    typeof source === "object" &&
    source !== null &&
    "getReader" in source &&
    typeof source.getReader === "function"
  );
}

/**
 * Incremental stateful SSE line parser. Useful both internally by `parseSseStream`
 * and directly in custom transport adapters.
 */
export class SseDecoder {
  private readonly textDecoder = new TextDecoder("utf-8", { fatal: false });
  private buffer = "";
  private seenFirstChunk = false;
  private skipLeadingLf = false;

  private eventType: string | undefined;
  private dataLines: string[] = [];
  private lastEventId: string | undefined;
  private retryMs: number | undefined;
  private readonly onComment?: (comment: string) => void;

  constructor(options?: { readonly onComment?: (comment: string) => void }) {
    this.onComment = options?.onComment;
  }

  /** Feed a raw binary or string chunk and return any complete SSE events decoded from it. */
  push(chunk: Uint8Array | string): SseEvent[] {
    let text =
      typeof chunk === "string"
        ? chunk
        : this.textDecoder.decode(chunk, { stream: true });

    if (!this.seenFirstChunk) {
      this.seenFirstChunk = true;
      if (text.startsWith("\uFEFF")) {
        text = text.slice(1);
      }
    }

    return this.consumeText(text);
  }

  /** Flush decoder state at EOF, emitting any trailing line and pending event. */
  flush(): SseEvent[] {
    const events: SseEvent[] = [];
    const trailing = this.textDecoder.decode();
    if (trailing.length > 0) {
      events.push(...this.consumeText(trailing));
    }
    if (this.buffer.length > 0) {
      this.processLine(this.buffer, events);
      this.buffer = "";
    }
    const finalEvent = this.dispatchEvent();
    if (finalEvent) {
      events.push(finalEvent);
    }
    return events;
  }

  private consumeText(text: string): SseEvent[] {
    const events: SseEvent[] = [];
    if (text.length === 0) {
      return events;
    }

    let start = 0;
    if (this.skipLeadingLf) {
      this.skipLeadingLf = false;
      if (text.charCodeAt(0) === 0x0a) {
        start = 1;
      }
    }

    let lineStart = start;
    for (let i = start; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code === 0x0d || code === 0x0a) {
        const segment = text.slice(lineStart, i);
        const fullLine = this.buffer.length > 0 ? this.buffer + segment : segment;
        this.buffer = "";
        this.processLine(fullLine, events);

        if (code === 0x0d) {
          if (i + 1 < text.length) {
            if (text.charCodeAt(i + 1) === 0x0a) {
              i += 1;
            }
          } else {
            // `\r` fell right on the end of this chunk; eat a leading `\n` on the next chunk.
            this.skipLeadingLf = true;
          }
        }
        lineStart = i + 1;
      }
    }

    if (lineStart < text.length) {
      this.buffer += text.slice(lineStart);
    }

    return events;
  }

  private processLine(line: string, out: SseEvent[]): void {
    if (line.length === 0) {
      const dispatched = this.dispatchEvent();
      if (dispatched) {
        out.push(dispatched);
      }
      return;
    }

    // Comment line per WHATWG SSE spec.
    if (line.charCodeAt(0) === 0x3a) {
      this.onComment?.(line.slice(1));
      return;
    }

    const colonIndex = line.indexOf(":");
    let field: string;
    let value: string;
    if (colonIndex === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIndex);
      // Strip at most one single leading U+0020 SPACE after the colon.
      value =
        line.charCodeAt(colonIndex + 1) === 0x20
          ? line.slice(colonIndex + 2)
          : line.slice(colonIndex + 1);
    }

    switch (field) {
      case "event": {
        this.eventType = value;
        break;
      }
      case "data": {
        this.dataLines.push(value);
        break;
      }
      case "id": {
        if (!value.includes("\0")) {
          this.lastEventId = value;
        }
        break;
      }
      case "retry": {
        if (/^\d+$/.test(value)) {
          this.retryMs = Number.parseInt(value, 10);
        }
        break;
      }
      default: {
        // Ignore unknown fields per SSE specification.
        break;
      }
    }
  }

  private dispatchEvent(): SseEvent | undefined {
    if (this.dataLines.length === 0) {
      this.eventType = undefined;
      return undefined;
    }
    const event: SseEvent = {
      ...(this.eventType !== undefined && this.eventType.length > 0
        ? { event: this.eventType }
        : {}),
      data: this.dataLines.join("\n"),
      ...(this.lastEventId !== undefined ? { id: this.lastEventId } : {}),
      ...(this.retryMs !== undefined ? { retry: this.retryMs } : {}),
    };
    this.eventType = undefined;
    this.dataLines = [];
    return event;
  }
}

function openSseSource(source: SseSource, signal?: AbortSignal) {
  if (isReadableStream(source)) {
    const reader = source.getReader();
    return {
      read: () => reader.read(),
      close() {
        try {
          return reader.cancel(signal?.reason);
        } finally {
          reader.releaseLock();
        }
      },
    };
  }

  const iterator = source[Symbol.asyncIterator]();
  // Async generators can queue return() behind a blocked next(). Keep only the
  // current read interruptible, without adding a listener for every chunk.
  let rejectRead: ((error: Error) => void) | undefined;
  return {
    read() {
      if (!signal) return iterator.next();
      return new Promise<IteratorResult<Uint8Array | string>>((resolve, reject) => {
        rejectRead = reject;
        Promise.resolve(iterator.next()).then(resolve, reject);
      });
    },
    close() {
      if (signal?.aborted) rejectRead?.(createAbortError(signal));
      return iterator.return?.();
    },
  };
}

/**
 * Parse an SSE stream from a Web `ReadableStream<Uint8Array>` or any async iterable
 * of `Uint8Array | string` chunks into typed `SseEvent` frames.
 */
export async function* parseSseStream(
  source: SseSource,
  options?: ParseSseOptions,
): AsyncIterable<SseEvent> {
  const signal = options?.signal;
  checkAborted(signal);

  const onComment = options?.onComment;
  const decoder = new SseDecoder(
    onComment
      ? {
          onComment(comment) {
            onComment(comment);
            checkAborted(signal);
          },
        }
      : undefined,
  );

  const input = openSseSource(source, signal);
  const close = async (): Promise<void> => {
    try {
      await input.close();
    } catch {
      // Best-effort cleanup must preserve the original read or abort error.
    }
  };
  const onAbort = (): void => {
    void close();
  };
  // Acquiring a user-supplied iterator can itself trigger cancellation.
  if (signal?.aborted) {
    void close();
    throw createAbortError(signal);
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      const next = await input.read();
      checkAborted(signal);
      const events = next.done ? decoder.flush() : decoder.push(next.value);
      for (const evt of events) {
        yield evt;
        checkAborted(signal);
      }
      if (next.done) break;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    // Abort already started cleanup, which may itself be waiting on the source.
    if (!signal?.aborted) await close();
  }
}

/** Serialize an `SseEvent` into wire-format SSE text terminated by `\n\n`. */
export function formatSseEvent(event: SseEvent): string {
  const lines: string[] = [];
  if (event.event !== undefined && event.event.length > 0) {
    lines.push(`event: ${event.event.replace(/[\r\n]/g, "")}`);
  }
  if (event.id !== undefined) {
    lines.push(`id: ${event.id.replace(/[\r\n\0]/g, "")}`);
  }
  if (event.retry !== undefined && Number.isFinite(event.retry) && event.retry >= 0) {
    lines.push(`retry: ${Math.floor(event.retry)}`);
  }
  const dataLines = event.data.split(/\r\n|\r|\n/);
  for (const dataLine of dataLines) {
    lines.push(`data: ${dataLine}`);
  }
  return `${lines.join("\n")}\n\n`;
}
