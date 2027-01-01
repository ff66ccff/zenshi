# Zenshi Smart Routing, Multi-Dialect Gateway & Zenshi Telemetry

`@zenshi/ai` decouples Zenshi from any single model vendor or wire format by translating every request and stream through a unified Streaming Intermediate Representation (IR), backed by multi-account endpoint pools, 6 routing strategies, automatic failover, opt-in local secret masking, and real-time Zenshi flight telemetry.

---

## 4-Dialect Bidirectional Translation

Every request can enter or exit Zenshi in any of 4 supported wire protocols (`SUPPORTED_DIALECTS`):

| Dialect ID | Gateway Endpoint | Translator |
| --- | --- | --- |
| `openai-chat` | `POST /v1/chat/completions` | `openaiChatTranslator` |
| `openai-responses` | `POST /v1/responses` | `openaiResponsesTranslator` |
| `anthropic-messages` | `POST /v1/messages` | `anthropicMessagesTranslator` |
| `gemini` | `POST /v1beta/models/:modelAction` | `geminiTranslator` |

Translators preserve streaming text deltas, reasoning/thinking deltas, tool call arguments, cache-control hints, and token usage accounting symmetrically across dialects using a zero-dependency SSE parser and encoder (`parseSseStream`, `SseDecoder`, `formatSseEvent`).

---

## Configuring Endpoints, Pools & 6 Routing Strategies

Define concrete upstream credentials as `ModelEndpoint` records and group them under logical `RoutingGroup` aliases (for example `group/coding`):

```ts
import { SmartRouter, RouteTelemetryBus, SecretMasker } from "@zenshi/ai";

const telemetry = new RouteTelemetryBus();
const masker = new SecretMasker();

const router = new SmartRouter({
  telemetry,
  secretMasker: masker,
  endpoints: [
    {
      id: "fast-included",
      label: "Fast Pool A",
      dialect: "openai-chat",
      baseUrl: "https://api.example-a.test/v1",
      model: "fast-coder-mini",
      apiKey: process.env["POOL_A_KEY"],
      tier: "fast",
      billing: "included",
      priority: 10,
      weight: 3,
      ttftTimeoutMs: 8000,
      requestTimeoutMs: 60000,
    },
    {
      id: "flagship-primary",
      label: "Flagship Primary",
      dialect: "anthropic-messages",
      baseUrl: "https://api.example-b.test",
      model: "flagship-sonnet",
      apiKey: process.env["POOL_B_KEY"],
      tier: "flagship",
      billing: "payg",
      priority: 20,
      weight: 2,
      ttftTimeoutMs: 12000,
      requestTimeoutMs: 120000,
    },
    {
      id: "local-fallback",
      label: "Local Endpoint",
      dialect: "openai-chat",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "local-coder",
      tier: "balanced",
      billing: "free",
      priority: 30,
      weight: 1,
    },
  ],
  groups: [
    {
      id: "group/coding",
      strategy: "smart",
      endpointIds: ["fast-included", "flagship-primary", "local-fallback"],
      maxFailoverAttempts: 3,
    },
  ],
});
```

### Strategy Reference (`RoutingStrategy`)

| Strategy | Behavior | Ideal Use Case |
| --- | --- | --- |
| `smart` | Classifies request complexity (`simple`, `moderate`, `complex`) via `classifyRequestComplexity()` and maps to `fast`, `balanced`, or `flagship` endpoint tiers | Automatic cost/latency balance across mixed prompts |
| `sequential` | Strictly follows ascending `priority` order, failing over only on error or cooldown | Primary + deterministic backup chain |
| `round-robin` | Rotates evenly across healthy endpoints in the group | Distributing load across multiple rate-limited keys |
| `least-used` | Selects the healthy endpoint with lowest active in-flight requests / lowest historical count | Avoiding hot spots under parallel swarm turns |
| `free-first` | Prioritizes `billing: "free"` -> `"included"` -> `"payg"` before falling back to paid tiers | Exhausting free or subscription quotas first |
| `weighted` | Distributes traffic proportionally according to each endpoint's positive `weight` | Gradual canary traffic splits or quota ratios |

---

## Multi-Account Pooling & Automatic Failover

`AccountPool` tracks live `EndpointHealthSnapshot` records (`healthy`, `cooldown`, `disabled`), active concurrency, latency, error streaks, and cooldown expiry timestamps:

- **HTTP Error Classification (`classifyHttpFailure`):** Rate limits (`429`), authentication failures (`401`/`403`), and upstream outages (`5xx`) automatically put the offending endpoint into cooldown (honoring HTTP `Retry-After` via `parseRetryAfterMs()`).
- **TTFT & Overall Timeouts:** Stalled streams trigger `TtftTimeoutError` or `RequestTimeoutError`, allowing `executeWithFailover()` to seamlessly hop to the next healthy candidate before the first token is emitted.
- **No-Duplicate Guarantee:** Once downstream tokens have already streamed to the caller, failover avoids re-emitting duplicate partial outputs and emits a structured error event instead.

---

## Persistent Reasoning on Responses Endpoints

With `persistentReasoning: true`, the router requests background execution and includes
the hosted `clock` tool. If a Responses endpoint explicitly rejects `background` with
HTTP 400 or 422, the router retries once in the foreground on that endpoint. It keeps
streaming, the persistent reasoning deadline, and the hosted tool.

If the endpoint rejects the hosted `clock`, the router skips it for the rest of the
request and can try the next configured endpoint. If there is no fallback, the stream
reports `PERSISTENT_REASONING_UNSUPPORTED`. Disable persistent reasoning or choose an
endpoint that supports the hosted tool. These compatibility decisions apply only to
the current request and do not put the account into cooldown.

---

## Optional Local Loopback HTTP Gateway

Run `createLocalGateway()` when external local tools or IDE scripts need a unified local proxy over your Zenshi routing groups:

```ts
import { createLocalGateway } from "@zenshi/ai";

const gateway = createLocalGateway({
  router,
  host: "127.0.0.1",
  port: 8787,
  localAuthToken: process.env["ZENSHI_LOCAL_GATEWAY_TOKEN"],
});

const address = await gateway.start();
console.log("Local gateway listening on", address.url);
```

**Security guarantees:**
- Strictly rejects non-loopback bind hosts (only `127.0.0.1`, `::1`, and `localhost` are permitted).
- Optional `localAuthToken` validates `Authorization: Bearer ...` or `x-api-key` headers for defense in depth.
- Enforces bounded JSON body size (`10 MiB` default) and exposes `GET /healthz` for local health probes.

---

## Opt-In Stream-Safe Local Secret Masking

Enable `SecretMasker` to redact sensitive values **before** outbound prompts leave your machine and deterministically restore them locally across chunked SSE deltas (`restoreStreamEvents`):

- Built-in high-precision rules cover PEM private keys, `sk-*` API keys, GitHub PATs, AWS access keys, Slack tokens, and high-entropy `Bearer` tokens (`computeShannonEntropy()`).
- Secrets are replaced with session-scoped placeholders (`__ZENSHI_SECRET_1__`, etc.) and restored safely even when a placeholder is split across multiple SSE chunks or inside JSON tool-call arguments (`jsonStringEscape: true`).

---

## Desktop `Settings -> Models & Smart Routing` Zenshi Topology View

In `@zenshi/desktop`, open **Settings -> Models & Smart Routing** to inspect live routing behavior visually:

- **Live Flight Canvas (`RouteGraphCanvas`):** Renders active sources (sessions, swarms, local gateway) on the left, the active routing group and strategy in the center, and pooled endpoints with live health/cooldown badges on the right.
- **Zenshi Telemetry Flights:** Every `RouteTelemetryBus` dispatch, failover hop, completion, and error animates a smooth cubic S-curve flight along the active route arc, showing latency, cost, and failover hops in real time.
- **Replay & Inspection:** Pause, step, and replay recent route traces via the built-in timeline scrubber (`buildReplayTimeline`), toggle masked endpoint labels for screen sharing, and respect OS `prefers-reduced-motion` automatically.
