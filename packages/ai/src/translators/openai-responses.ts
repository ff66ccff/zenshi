/**
 * Bidirectional OpenAI Responses (`/v1/responses`) protocol translator.
 *
 * Supports SSE streaming (`response.output_text.delta`,
 * `response.reasoning_summary_text.delta`, `response.function_call_arguments.delta`,
 * `response.completed` usage) as well as full inbound request decoding and
 * outbound stream/JSON encoding.
 */

import crypto from "node:crypto";
import {
  createTokenUsage,
  getConversationMessages,
  normalizeSystemParts,
  safeParseToolArguments,
  type CollectedResponse,
  type ContentPart,
  type GenerationRequest,
  type JsonSchema,
  type Message,
  type ReasoningEffort,
  type StopReason,
  type StreamEvent,
  type TokenUsage,
  type ToolChoice,
  type ToolDefinition,
} from "../ir.js";
import type { SseEvent } from "../sse.js";
import { inferModelCapabilities } from "../model-capabilities.js";
import {
  asArray,
  asBoolean,
  asNumber,
  asString,
  isRecord,
  resolveApiUrl,
  sanitizeToolParameterSchema,
  toolResultContentToString,
  UPSTREAM_GRAMMAR_FAULT_RE,
  type DecodeStreamContext,
  type EndpointAuthContext,
  type InboundDecodeMeta,
  type OutboundEncodeMeta,
  type OutboundHttpRequest,
  type ProtocolTranslator,
} from "./types.js";

interface ActiveFnCall {
  readonly itemId: string;
  readonly callId: string;
  readonly name: string;
  readonly index: number;
  readonly chunks: string[];
  closed: boolean;
}

function parseResponsesUsage(raw: unknown, ctx?: DecodeStreamContext): TokenUsage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const input = asNumber(raw.input_tokens) ?? 0;
  const output = asNumber(raw.output_tokens) ?? 0;
  const inputDetails = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : undefined;
  const outputDetails = isRecord(raw.output_tokens_details) ? raw.output_tokens_details : undefined;

  const cacheRead = asNumber(inputDetails?.cached_tokens) ?? 0;
  const reasoningTokens = asNumber(outputDetails?.reasoning_tokens) ?? 0;

  return createTokenUsage({ input, output, cacheRead, cacheWrite: 0, reasoningTokens }, ctx?.pricing);
}

function encodeInputItems(req: GenerationRequest): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];

  for (const msg of getConversationMessages(req)) {
    if (msg.role === "tool") {
      for (const part of msg.content) {
        if (part.type === "tool_result") {
          items.push({
            type: "function_call_output",
            call_id: part.toolCallId,
            output: toolResultContentToString(part.content),
          });
        }
      }
      continue;
    }

    if (msg.role === "assistant") {
      const textBlocks: Record<string, unknown>[] = [];
      const thinkingTexts: string[] = [];
      const functionCalls: Record<string, unknown>[] = [];

      for (const part of msg.content) {
        if (part.type === "thinking" && part.thinking.length > 0) {
          thinkingTexts.push(part.thinking);
        } else if (part.type === "text" && part.text.length > 0) {
          textBlocks.push({ type: "output_text", text: part.text });
        } else if (part.type === "tool_call") {
          functionCalls.push({
            type: "function_call",
            call_id: part.id,
            name: part.name,
            arguments: part.argumentsJson,
          });
        }
      }

      if (thinkingTexts.length > 0) {
        items.push({
          type: "reasoning",
          summary: [{ type: "summary_text", text: thinkingTexts.join("") }],
        });
      }
      if (textBlocks.length > 0) {
        items.push({
          type: "message",
          role: "assistant",
          content: textBlocks,
        });
      }
      for (const fc of functionCalls) {
        items.push(fc);
      }
      continue;
    }

    // User message.
    const userBlocks: Record<string, unknown>[] = [];
    for (const part of msg.content) {
      if (part.type === "tool_result") {
        items.push({
          type: "function_call_output",
          call_id: part.toolCallId,
          output: toolResultContentToString(part.content),
        });
      } else if (part.type === "text") {
        userBlocks.push({ type: "input_text", text: part.text });
      } else if (part.type === "image") {
        const imageUrl =
          part.source.type === "url"
            ? part.source.url
            : `data:${part.source.mediaType};base64,${part.source.data}`;
        userBlocks.push({
          type: "input_image",
          image_url: imageUrl,
          ...(part.detail ? { detail: part.detail } : {}),
        });
      }
    }
    if (userBlocks.length > 0) {
      items.push({
        type: "message",
        role: "user",
        content: userBlocks,
      });
    }
  }

  return items;
}

function finalizeFnCall(fn: ActiveFnCall, overrideArgs?: string): StreamEvent {
  fn.closed = true;
  const rawArgs = overrideArgs !== undefined && overrideArgs.length > 0
    ? overrideArgs
    : fn.chunks.join("");
  const parsed = safeParseToolArguments(rawArgs);
  return {
    type: "tool_call_end",
    id: fn.callId,
    name: fn.name,
    argumentsJson: parsed.repairedJson,
    arguments: parsed.parsed,
    ...(parsed.parseError !== undefined ? { parseError: parsed.parseError } : {}),
    index: fn.index,
  };
}

function parseReasoningEffort(raw: unknown): ReasoningEffort | undefined {
  if (
    raw === "none" ||
    raw === "low" ||
    raw === "medium" ||
    raw === "high" ||
    raw === "xhigh" ||
    raw === "max"
  ) {
    return raw;
  }
  return undefined;
}

/** Match explicit capability errors against the payload actually sent after request hooks. */
export function classifyPersistentRejection(
  bodyText: string,
  sent: unknown,
): "background" | "clock" | undefined {
  if (!isRecord(sent)) return undefined;
  let message = bodyText;
  let param: string | undefined;
  let code: string | undefined;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (isRecord(parsed)) {
      const error = isRecord(parsed.error) ? parsed.error : parsed;
      message = asString(error.message) ?? asString(parsed.error) ?? "";
      param = asString(error.param);
      code = asString(error.code);
    }
  } catch {
    // Some compatible endpoints return a plain text error.
  }

  const unsupportedClock =
    /(?:unsupported|unknown|invalid)\s+tool\s+type\s*:?\s*['"`]?clock\b/i.test(message) ||
    /(?:tool\s+type\s+['"`]?clock['"`]?|['"`]?clock['"`]?\s+tool)\s+(?:is\s+)?(?:unsupported|not supported)/i.test(message);
  const tools = asArray(sent.tools) ?? [];
  const clockIndex = tools.findIndex((tool) => isRecord(tool) && tool.type === "clock");
  if (
    clockIndex >= 0 &&
    (unsupportedClock || (param === `tools[${clockIndex}].type` && code === "unsupported_value"))
  ) {
    return "clock";
  }

  const unsupportedBackground =
    /(?:(?:unsupported|unknown) parameter|unrecognized request argument(?: supplied)?)\s*:?\s*['"`]?background\b/i.test(message) ||
    /\bbackground['"`]?\s+(?:is\s+)?(?:unsupported|not supported)/i.test(message) ||
    (param === "background" && (code === "unsupported_parameter" || code === "unknown_parameter"));
  return sent.background === true && unsupportedBackground ? "background" : undefined;
}

export const openaiResponsesTranslator: ProtocolTranslator = {
  dialect: "openai-responses",

  encodeRequest(req: GenerationRequest, ctx: EndpointAuthContext): OutboundHttpRequest {
    const url = resolveApiUrl(ctx.baseUrl, "/v1", "/responses");
    const useCompatFallback = ctx.headers?.["x-zenshi-compat-fallback"] === "1";
    const cleanedCustomHeaders: Record<string, string> = {};
    if (ctx.headers) {
      for (const [hk, hv] of Object.entries(ctx.headers)) {
        const lower = hk.toLowerCase();
        if (lower !== "x-zenshi-auth-mode" && lower !== "x-zenshi-compat-fallback") {
          cleanedCustomHeaders[hk] = hv;
        }
      }
    }
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
      ...cleanedCustomHeaders,
    };
    if (ctx.apiKey) {
      headers.authorization = `Bearer ${ctx.apiKey}`;
    }

    const systemParts = normalizeSystemParts(req);
    const body: Record<string, unknown> = {
      model: ctx.model,
      input: encodeInputItems(req),
      stream: req.stream ?? true,
    };

    if (systemParts.length > 0) {
      body.instructions = systemParts.map((p) => p.text).join("\n\n");
    }
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: sanitizeToolParameterSchema(tool.parameters, {
          compatMode: useCompatFallback,
        }),
        ...(!useCompatFallback && tool.strict !== undefined
          ? { strict: tool.strict }
          : {}),
      }));
    }
    if (req.toolChoice !== undefined) {
      body.tool_choice =
        typeof req.toolChoice === "string"
          ? req.toolChoice
          : { type: "function", name: req.toolChoice.name };
    }
    if (req.maxOutputTokens !== undefined) {
      body.max_output_tokens = req.maxOutputTokens;
    }
    if (req.temperature !== undefined) {
      body.temperature = req.temperature;
    }
    if (req.topP !== undefined) {
      body.top_p = req.topP;
    }
    if (req.persistentReasoning) {
      // OpenAI Responses persistent reasoning is mutually exclusive with fixed `reasoning.effort`.
      body.background = true;
      body.reasoning = {
        experimental: {
          persistent: {
            deadline: req.persistentReasoningDeadline?.trim() || "24h",
          },
        },
        summary: useCompatFallback ? "auto" : "detailed",
      };
      const existingTools = Array.isArray(body.tools)
        ? (body.tools as Record<string, unknown>[])
        : [];
      if (!existingTools.some((t) => t.type === "clock")) {
        body.tools = [...existingTools, { type: "clock" }];
      }
    } else if (req.reasoningEffort && req.reasoningEffort !== "none") {
      const caps = inferModelCapabilities(ctx.model, ctx.baseUrl, "openai-responses");
      const wireEffort =
        req.reasoningEffort === "max" || req.reasoningEffort === "xhigh"
          ? (caps.openaiSupportsXHighEffort ? "xhigh" : "high")
          : req.reasoningEffort;
      body.reasoning = {
        effort: wireEffort,
        summary: useCompatFallback ? "auto" : "detailed",
      };
    }
    if (req.enablePromptCache !== false) {
      const explicitKey = req.promptCacheKey?.trim();
      if (explicitKey) {
        body.prompt_cache_key = explicitKey.slice(0, 64);
      } else if (systemParts.length > 0 || (req.tools && req.tools.length > 0)) {
        const seed = `${systemParts.map((p) => p.text).join("\n")}::${(req.tools ?? []).map((t) => t.name).join(",")}`;
        body.prompt_cache_key = `zenshi_${crypto.createHash("sha256").update(seed).digest("hex").slice(0, 44)}`;
      }
    }

    return { url, method: "POST", headers, body };
  },

  async *decodeStream(
    sseEvents: AsyncIterable<SseEvent>,
    ctx?: DecodeStreamContext,
  ): AsyncIterable<StreamEvent> {
    const byItemId = new Map<string, ActiveFnCall>();
    const byOutputIndex = new Map<number, ActiveFnCall>();
    let responseId: string | undefined;
    let model = ctx?.model;
    let finalUsage: TokenUsage | undefined;
    let sawToolCalls = false;
    let sawTextDelta = false;
    let sawThinkingDelta = false;
    let sawCurrentReasoningPartDelta = false;
    let emittedDone = false;

    const isRetryableStreamError = (code: string | undefined, message: string): boolean => {
      const combined = `${code ?? ""} ${message}`;
      if (
        /(?:invalid_api_key|authentication_error|model_not_found|context_length_exceeded|prompt is too long|content_policy|content_filter|insufficient_quota)/i.test(
          combined,
        )
      ) {
        return false;
      }
      return (
        /(?:overloaded|server_error|rate_limit|too_many_requests|service_unavailable|temporarily|timeout|502|503|504|529|responses_error|upstream responses stream failed|stream.*fail|upstream|internal.*error|bad_gateway|connection.*reset|eof)/i.test(
          combined,
        ) || UPSTREAM_GRAMMAR_FAULT_RE.test(combined)
      );
    };

    for await (const sse of sseEvents) {
      const text = sse.data.trim();
      if (text.length === 0 || text === "[DONE]") {
        continue;
      }

      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        continue;
      }
      if (!isRecord(payload)) {
        continue;
      }

      const eventType = asString(payload.type) ?? sse.event ?? "";

      switch (eventType) {
        case "response.created":
        case "response.queued":
        case "response.in_progress": {
          const resp = isRecord(payload.response) ? payload.response : undefined;
          responseId = asString(resp?.id) ?? responseId;
          model = asString(resp?.model) ?? model;
          break;
        }

        case "response.output_text.delta": {
          const delta = asString(payload.delta);
          if (delta && delta.length > 0) {
            sawTextDelta = true;
            yield { type: "text_delta", text: delta };
          }
          break;
        }

        case "response.reasoning_summary_part.added": {
          if (sawThinkingDelta) {
            yield { type: "thinking_delta", thinking: "\n\n" };
          }
          sawCurrentReasoningPartDelta = false;
          break;
        }

        case "response.reasoning_summary_text.delta":
        case "response.reasoning_text.delta": {
          const delta = asString(payload.delta);
          if (delta && delta.length > 0) {
            sawThinkingDelta = true;
            sawCurrentReasoningPartDelta = true;
            yield { type: "thinking_delta", thinking: delta };
          }
          break;
        }

        case "response.reasoning_summary_text.done":
        case "response.reasoning_text.done": {
          if (!sawCurrentReasoningPartDelta) {
            const doneText = asString(payload.text);
            if (doneText && doneText.length > 0) {
              sawThinkingDelta = true;
              sawCurrentReasoningPartDelta = true;
              yield { type: "thinking_delta", thinking: doneText };
            }
          }
          break;
        }

        case "response.output_item.added": {
          const item = isRecord(payload.item) ? payload.item : undefined;
          if (item && item.type === "function_call") {
            const index = asNumber(payload.output_index) ?? byOutputIndex.size;
            const callId = asString(item.call_id) ?? asString(item.id) ?? `call_${index}`;
            const itemId = asString(item.id) ?? callId;
            const name = asString(item.name) ?? "";
            const fn: ActiveFnCall = {
              itemId,
              callId,
              name,
              index,
              chunks: [],
              closed: false,
            };
            sawToolCalls = true;
            byItemId.set(itemId, fn);
            byOutputIndex.set(index, fn);
            yield { type: "tool_call_start", id: callId, name, index };
          }
          break;
        }

        case "response.function_call_arguments.delta": {
          const itemId = asString(payload.item_id);
          const outputIndex = asNumber(payload.output_index);
          const delta = asString(payload.delta);
          const fn =
            (itemId ? byItemId.get(itemId) : undefined) ??
            (outputIndex !== undefined ? byOutputIndex.get(outputIndex) : undefined);

          if (fn && delta && delta.length > 0) {
            fn.chunks.push(delta);
            yield {
              type: "tool_call_delta",
              id: fn.callId,
              argumentsDelta: delta,
              index: fn.index,
            };
          }
          break;
        }

        case "response.function_call_arguments.done": {
          const itemId = asString(payload.item_id);
          const outputIndex = asNumber(payload.output_index);
          const fn =
            (itemId ? byItemId.get(itemId) : undefined) ??
            (outputIndex !== undefined ? byOutputIndex.get(outputIndex) : undefined);
          if (fn && !fn.closed) {
            yield finalizeFnCall(fn, asString(payload.arguments));
          }
          break;
        }

        case "response.output_item.done": {
          const item = isRecord(payload.item) ? payload.item : undefined;
          if (item && item.type === "function_call") {
            const itemId = asString(item.id);
            const outputIndex = asNumber(payload.output_index) ?? byOutputIndex.size;
            let fn =
              (itemId ? byItemId.get(itemId) : undefined) ??
              byOutputIndex.get(outputIndex);
            if (!fn) {
              const callId = asString(item.call_id) ?? itemId ?? `call_${outputIndex}`;
              const resolvedItemId = itemId ?? callId;
              const name = asString(item.name) ?? "";
              const rawArgs = asString(item.arguments) ?? "{}";
              fn = {
                itemId: resolvedItemId,
                callId,
                name,
                index: outputIndex,
                chunks: rawArgs ? [rawArgs] : [],
                closed: false,
              };
              sawToolCalls = true;
              byItemId.set(resolvedItemId, fn);
              byOutputIndex.set(outputIndex, fn);
              yield { type: "tool_call_start", id: callId, name, index: outputIndex };
              if (rawArgs.length > 0) {
                yield {
                  type: "tool_call_delta",
                  id: callId,
                  argumentsDelta: rawArgs,
                  index: outputIndex,
                };
              }
            }
            if (!fn.closed) {
              yield finalizeFnCall(fn, asString(item.arguments));
            }
          } else if (item && item.type === "reasoning" && !sawThinkingDelta) {
            const summaries = asArray(item.summary) ?? [];
            for (const s of summaries) {
              const txt = isRecord(s) ? asString(s.text) : undefined;
              if (txt && txt.length > 0) {
                sawThinkingDelta = true;
                yield { type: "thinking_delta", thinking: txt };
              }
            }
          } else if (item && item.type === "message" && !sawTextDelta) {
            const content = asArray(item.content) ?? [];
            for (const block of content) {
              const txt = isRecord(block) ? asString(block.text) : undefined;
              if (txt && txt.length > 0) {
                sawTextDelta = true;
                yield { type: "text_delta", text: txt };
              }
            }
          }
          break;
        }

        case "response.completed":
        case "response.incomplete": {
          const resp = isRecord(payload.response) ? payload.response : undefined;
          const completedOutputs = asArray(resp?.output) ?? [];
          for (let idx = 0; idx < completedOutputs.length; idx += 1) {
            const outItem = completedOutputs[idx];
            if (!isRecord(outItem)) continue;
            if (outItem.type === "reasoning" && !sawThinkingDelta) {
              const summaries = asArray(outItem.summary) ?? [];
              for (const s of summaries) {
                const txt = isRecord(s) ? asString(s.text) : undefined;
                if (txt && txt.length > 0) {
                  sawThinkingDelta = true;
                  yield { type: "thinking_delta", thinking: txt };
                }
              }
            } else if (outItem.type === "message" && !sawTextDelta) {
              const content = asArray(outItem.content) ?? [];
              for (const block of content) {
                const txt = isRecord(block) ? asString(block.text) : undefined;
                if (txt && txt.length > 0) {
                  sawTextDelta = true;
                  yield { type: "text_delta", text: txt };
                }
              }
            } else if (outItem.type === "function_call") {
              const itemId = asString(outItem.id);
              const existing =
                (itemId ? byItemId.get(itemId) : undefined) ?? byOutputIndex.get(idx);
              if (!existing) {
                const callId = asString(outItem.call_id) ?? itemId ?? `call_${idx}`;
                const resolvedId = itemId ?? callId;
                const name = asString(outItem.name) ?? "";
                const rawArgs = asString(outItem.arguments) ?? "{}";
                const fn: ActiveFnCall = {
                  itemId: resolvedId,
                  callId,
                  name,
                  index: idx,
                  chunks: rawArgs ? [rawArgs] : [],
                  closed: false,
                };
                sawToolCalls = true;
                byItemId.set(resolvedId, fn);
                byOutputIndex.set(idx, fn);
                yield { type: "tool_call_start", id: callId, name, index: idx };
                if (rawArgs.length > 0) {
                  yield {
                    type: "tool_call_delta",
                    id: callId,
                    argumentsDelta: rawArgs,
                    index: idx,
                  };
                }
                yield finalizeFnCall(fn, rawArgs);
              }
            }
          }

          for (const fn of byItemId.values()) {
            if (!fn.closed) {
              yield finalizeFnCall(fn);
            }
          }
          responseId = asString(resp?.id) ?? responseId;
          model = asString(resp?.model) ?? model;

          const usage = parseResponsesUsage(resp?.usage ?? payload.usage, ctx);
          if (usage) {
            finalUsage = usage;
            yield { type: "usage", usage };
          }

          let stopReason: StopReason = sawToolCalls ? "tool_use" : "end_turn";
          if (eventType === "response.incomplete") {
            const details = isRecord(resp?.incomplete_details) ? resp.incomplete_details : undefined;
            const reason = asString(details?.reason);
            stopReason = reason === "content_filter" ? "content_filter" : "max_tokens";
          }

          emittedDone = true;
          yield {
            type: "done",
            stopReason,
            ...(finalUsage ? { usage: finalUsage } : {}),
            ...(responseId ? { responseId } : {}),
            ...(model ? { model } : {}),
          };
          break;
        }

        case "response.failed":
        case "error": {
          const resp = isRecord(payload.response) ? payload.response : undefined;
          const errObj = isRecord(payload.error)
            ? payload.error
            : isRecord(resp?.error)
              ? resp.error
              : undefined;
          const code = asString(errObj?.code) ?? asString(errObj?.type) ?? "RESPONSES_ERROR";
          const message = asString(errObj?.message) ?? "Upstream responses stream failed";
          yield {
            type: "error",
            error: {
              code,
              message,
              retryable: isRetryableStreamError(code, message),
            },
          };
          return;
        }

        default:
          break;
      }
    }

    if (!emittedDone) {
      for (const fn of byItemId.values()) {
        if (!fn.closed) {
          yield finalizeFnCall(fn);
        }
      }
      if (finalUsage) {
        yield { type: "usage", usage: finalUsage };
      }
      yield {
        type: "error",
        error: {
          code: "STREAM_TRUNCATED",
          message: "Upstream responses stream ended unexpectedly before response.completed",
          retryable: true,
        },
      };
    }
  },

  decodeJsonResponse(body: unknown, ctx?: DecodeStreamContext): StreamEvent[] {
    if (!isRecord(body)) {
      return [
        {
          type: "error",
          error: { code: "INVALID_RESPONSE", message: "Expected JSON object", retryable: false },
        },
      ];
    }

    const events: StreamEvent[] = [];
    const responseId = asString(body.id);
    const model = asString(body.model) ?? ctx?.model;
    const outputItems = asArray(body.output) ?? [];
    let sawToolCalls = false;

    outputItems.forEach((rawItem, index) => {
      if (!isRecord(rawItem)) {
        return;
      }
      if (rawItem.type === "reasoning") {
        const summaries = asArray(rawItem.summary) ?? [];
        for (const s of summaries) {
          if (isRecord(s) && typeof s.text === "string" && s.text.length > 0) {
            events.push({ type: "thinking_delta", thinking: s.text });
          }
        }
      } else if (rawItem.type === "message") {
        const content = asArray(rawItem.content) ?? [];
        for (const block of content) {
          if (isRecord(block) && typeof block.text === "string" && block.text.length > 0) {
            events.push({ type: "text_delta", text: block.text });
          }
        }
      } else if (rawItem.type === "function_call") {
        sawToolCalls = true;
        const callId = asString(rawItem.call_id) ?? asString(rawItem.id) ?? `call_${index}`;
        const name = asString(rawItem.name) ?? "";
        const rawArgs = asString(rawItem.arguments) ?? "{}";
        const parsed = safeParseToolArguments(rawArgs);
        events.push({ type: "tool_call_start", id: callId, name, index });
        if (rawArgs.length > 0) {
          events.push({ type: "tool_call_delta", id: callId, argumentsDelta: rawArgs, index });
        }
        events.push({
          type: "tool_call_end",
          id: callId,
          name,
          argumentsJson: parsed.repairedJson,
          arguments: parsed.parsed,
          ...(parsed.parseError !== undefined ? { parseError: parsed.parseError } : {}),
          index,
        });
      }
    });

    const usage = parseResponsesUsage(body.usage, ctx);
    if (usage) {
      events.push({ type: "usage", usage });
    }

    events.push({
      type: "done",
      stopReason: sawToolCalls ? "tool_use" : "end_turn",
      ...(usage ? { usage } : {}),
      ...(responseId ? { responseId } : {}),
      ...(model ? { model } : {}),
    });

    return events;
  },

  decodeRequest(body: unknown, meta?: InboundDecodeMeta): GenerationRequest {
    if (!isRecord(body)) {
      throw new Error("OpenAI Responses request body must be a JSON object");
    }

    const model = asString(body.model) ?? meta?.model ?? "default";
    const instructions = asString(body.instructions);
    const messages: Message[] = [];

    if (typeof body.input === "string") {
      messages.push({ role: "user", content: [{ type: "text", text: body.input }] });
    } else if (Array.isArray(body.input)) {
      for (const item of body.input) {
        if (!isRecord(item)) {
          continue;
        }
        if (item.type === "function_call") {
          const callId = asString(item.call_id) ?? asString(item.id) ?? "call_0";
          const name = asString(item.name) ?? "";
          const argsJson = asString(item.arguments) ?? "{}";
          const parsed = safeParseToolArguments(argsJson);
          messages.push({
            role: "assistant",
            content: [
              {
                type: "tool_call",
                id: callId,
                name,
                argumentsJson: parsed.repairedJson,
                arguments: parsed.parsed,
              },
            ],
          });
          continue;
        }
        if (item.type === "function_call_output") {
          const callId = asString(item.call_id) ?? "call_0";
          const output =
            asString(item.output) ??
            (item.output !== undefined ? JSON.stringify(item.output) : "");
          messages.push({
            role: "tool",
            content: [{ type: "tool_result", toolCallId: callId, content: output }],
          });
          continue;
        }
        if (item.type === "reasoning") {
          const summary = asArray(item.summary) ?? [];
          const text = summary
            .map((s) => (isRecord(s) ? asString(s.text) ?? "" : ""))
            .join("");
          if (text.length > 0) {
            messages.push({
              role: "assistant",
              content: [{ type: "thinking", thinking: text }],
            });
          }
          continue;
        }

        const roleRaw = asString(item.role) ?? "user";
        const role =
          roleRaw === "assistant"
            ? "assistant"
            : roleRaw === "system" || roleRaw === "developer"
              ? "system"
              : "user";

        const parts: ContentPart[] = [];
        if (typeof item.content === "string") {
          parts.push({ type: "text", text: item.content });
        } else if (Array.isArray(item.content)) {
          for (const block of item.content) {
            if (!isRecord(block)) {
              continue;
            }
            if (
              (block.type === "input_text" || block.type === "output_text" || block.type === "text") &&
              typeof block.text === "string"
            ) {
              parts.push({ type: "text", text: block.text });
            } else if (block.type === "input_image" && typeof block.image_url === "string") {
              const dataMatch = /^data:([^;]+);base64,(.+)$/s.exec(block.image_url);
              if (dataMatch && dataMatch[1] && dataMatch[2]) {
                parts.push({
                  type: "image",
                  source: { type: "base64", mediaType: dataMatch[1], data: dataMatch[2] },
                });
              } else {
                parts.push({ type: "image", source: { type: "url", url: block.image_url } });
              }
            }
          }
        }
        if (parts.length > 0) {
          messages.push({ role, content: parts });
        }
      }
    }

    const tools: ToolDefinition[] = [];
    const rawTools = asArray(body.tools);
    if (rawTools) {
      for (const rawTool of rawTools) {
        if (!isRecord(rawTool) || rawTool.type !== "function") {
          continue;
        }
        const name = asString(rawTool.name);
        if (!name) {
          continue;
        }
        tools.push({
          name,
          description: asString(rawTool.description) ?? "",
          parameters: isRecord(rawTool.parameters)
            ? (rawTool.parameters as JsonSchema)
            : { type: "object", properties: {} },
          ...(asBoolean(rawTool.strict) !== undefined ? { strict: asBoolean(rawTool.strict) } : {}),
        });
      }
    }

    let toolChoice: ToolChoice | undefined;
    if (body.tool_choice === "auto" || body.tool_choice === "none" || body.tool_choice === "required") {
      toolChoice = body.tool_choice;
    } else if (isRecord(body.tool_choice) && body.tool_choice.type === "function") {
      const name = asString(body.tool_choice.name);
      if (name) {
        toolChoice = { type: "tool", name };
      }
    }

    const reasoningObj = isRecord(body.reasoning) ? body.reasoning : undefined;
    const reasoningEffort = parseReasoningEffort(reasoningObj?.effort);
    const maxOutputTokens = asNumber(body.max_output_tokens);
    const temperature = asNumber(body.temperature);
    const topP = asNumber(body.top_p);
    const stream = asBoolean(body.stream) ?? meta?.stream;

    return {
      model,
      ...(instructions ? { system: instructions } : {}),
      messages,
      ...(tools.length > 0 ? { tools } : {}),
      ...(toolChoice !== undefined ? { toolChoice } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(topP !== undefined ? { topP } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(stream !== undefined ? { stream } : {}),
    };
  },

  async *encodeStream(
    events: AsyncIterable<StreamEvent>,
    meta: OutboundEncodeMeta,
  ): AsyncIterable<SseEvent> {
    yield {
      event: "response.created",
      data: JSON.stringify({
        type: "response.created",
        response: {
          id: meta.responseId,
          object: "response",
          status: "in_progress",
          model: meta.model,
          output: [],
        },
      }),
    };

    let nextOutputIndex = 0;
    let textItemId: string | undefined;
    let textOutputIndex = 0;
    let textBuffer = "";
    let reasoningItemId: string | undefined;
    let reasoningOutputIndex = 0;
    let reasoningBuffer = "";
    const toolItems = new Map<string, { itemId: string; outputIndex: number; name: string }>();
    const completedOutputs: Record<string, unknown>[] = [];
    let latestUsage: TokenUsage | undefined;

    for await (const event of events) {
      switch (event.type) {
        case "thinking_delta": {
          if (event.thinking.length === 0) {
            break;
          }
          if (!reasoningItemId) {
            reasoningItemId = `rs_${meta.responseId}`;
            reasoningOutputIndex = nextOutputIndex;
            nextOutputIndex += 1;
            yield {
              event: "response.output_item.added",
              data: JSON.stringify({
                type: "response.output_item.added",
                output_index: reasoningOutputIndex,
                item: { id: reasoningItemId, type: "reasoning", summary: [] },
              }),
            };
          }
          reasoningBuffer += event.thinking;
          yield {
            event: "response.reasoning_summary_text.delta",
            data: JSON.stringify({
              type: "response.reasoning_summary_text.delta",
              item_id: reasoningItemId,
              output_index: reasoningOutputIndex,
              summary_index: 0,
              delta: event.thinking,
            }),
          };
          break;
        }

        case "text_delta": {
          if (event.text.length === 0) {
            break;
          }
          if (!textItemId) {
            textItemId = `msg_${meta.responseId}`;
            textOutputIndex = nextOutputIndex;
            nextOutputIndex += 1;
            yield {
              event: "response.output_item.added",
              data: JSON.stringify({
                type: "response.output_item.added",
                output_index: textOutputIndex,
                item: {
                  id: textItemId,
                  type: "message",
                  role: "assistant",
                  status: "in_progress",
                  content: [],
                },
              }),
            };
          }
          textBuffer += event.text;
          yield {
            event: "response.output_text.delta",
            data: JSON.stringify({
              type: "response.output_text.delta",
              item_id: textItemId,
              output_index: textOutputIndex,
              content_index: 0,
              delta: event.text,
            }),
          };
          break;
        }

        case "tool_call_start": {
          const outputIndex = nextOutputIndex;
          nextOutputIndex += 1;
          const itemId = `fc_${event.id}`;
          toolItems.set(event.id, { itemId, outputIndex, name: event.name });
          yield {
            event: "response.output_item.added",
            data: JSON.stringify({
              type: "response.output_item.added",
              output_index: outputIndex,
              item: {
                id: itemId,
                type: "function_call",
                call_id: event.id,
                name: event.name,
                arguments: "",
                status: "in_progress",
              },
            }),
          };
          break;
        }

        case "tool_call_delta": {
          const entry = toolItems.get(event.id);
          if (!entry) {
            break;
          }
          yield {
            event: "response.function_call_arguments.delta",
            data: JSON.stringify({
              type: "response.function_call_arguments.delta",
              item_id: entry.itemId,
              output_index: entry.outputIndex,
              delta: event.argumentsDelta,
            }),
          };
          break;
        }

        case "tool_call_end": {
          const entry = toolItems.get(event.id);
          if (!entry) {
            break;
          }
          const completedItem = {
            id: entry.itemId,
            type: "function_call",
            call_id: event.id,
            name: event.name,
            arguments: event.argumentsJson,
            status: "completed",
          };
          completedOutputs.push(completedItem);
          yield {
            event: "response.function_call_arguments.done",
            data: JSON.stringify({
              type: "response.function_call_arguments.done",
              item_id: entry.itemId,
              output_index: entry.outputIndex,
              arguments: event.argumentsJson,
            }),
          };
          yield {
            event: "response.output_item.done",
            data: JSON.stringify({
              type: "response.output_item.done",
              output_index: entry.outputIndex,
              item: completedItem,
            }),
          };
          break;
        }

        case "usage": {
          latestUsage = event.usage;
          break;
        }

        case "done": {
          if (reasoningItemId) {
            const item = {
              id: reasoningItemId,
              type: "reasoning",
              summary: [{ type: "summary_text", text: reasoningBuffer }],
            };
            completedOutputs.unshift(item);
            yield {
              event: "response.output_item.done",
              data: JSON.stringify({
                type: "response.output_item.done",
                output_index: reasoningOutputIndex,
                item,
              }),
            };
          }
          if (textItemId) {
            const item = {
              id: textItemId,
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: textBuffer }],
            };
            completedOutputs.push(item);
            yield {
              event: "response.output_item.done",
              data: JSON.stringify({
                type: "response.output_item.done",
                output_index: textOutputIndex,
                item,
              }),
            };
          }
          const usage = event.usage ?? latestUsage;
          const isIncomplete = event.stopReason === "max_tokens";
          const eventName = isIncomplete ? "response.incomplete" : "response.completed";
          yield {
            event: eventName,
            data: JSON.stringify({
              type: eventName,
              response: {
                id: meta.responseId,
                object: "response",
                status: isIncomplete ? "incomplete" : "completed",
                ...(isIncomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
                model: meta.model,
                output: completedOutputs,
                ...(usage
                  ? {
                      usage: {
                        input_tokens: usage.input,
                        output_tokens: usage.output,
                        total_tokens: usage.input + usage.output,
                        input_tokens_details: { cached_tokens: usage.cacheRead },
                        output_tokens_details: { reasoning_tokens: usage.reasoningTokens },
                      },
                    }
                  : {}),
              },
            }),
          };
          return;
        }

        case "error": {
          yield {
            event: "response.failed",
            data: JSON.stringify({
              type: "response.failed",
              response: {
                id: meta.responseId,
                status: "failed",
                error: { code: event.error.code, message: event.error.message },
              },
            }),
          };
          return;
        }

        case "route_selected":
          break;
      }
    }
  },

  encodeJsonResponse(
    response: CollectedResponse,
    meta: OutboundEncodeMeta,
  ): Record<string, unknown> {
    const output: Record<string, unknown>[] = [];
    if (response.thinking.length > 0) {
      output.push({
        id: `rs_${meta.responseId}`,
        type: "reasoning",
        summary: [{ type: "summary_text", text: response.thinking }],
      });
    }
    if (response.text.length > 0) {
      output.push({
        id: `msg_${meta.responseId}`,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: response.text }],
      });
    }
    for (const tc of response.toolCalls) {
      output.push({
        id: `fc_${tc.id}`,
        type: "function_call",
        call_id: tc.id,
        name: tc.name,
        arguments: tc.argumentsJson,
        status: "completed",
      });
    }

    return {
      id: response.responseId ?? meta.responseId,
      object: "response",
      status: response.stopReason === "max_tokens" ? "incomplete" : "completed",
      model: response.model ?? meta.model,
      output,
      usage: {
        input_tokens: response.usage.input,
        output_tokens: response.usage.output,
        total_tokens: response.usage.input + response.usage.output,
        input_tokens_details: { cached_tokens: response.usage.cacheRead },
        output_tokens_details: { reasoning_tokens: response.usage.reasoningTokens },
      },
    };
  },
};
