import { describe, expect, it } from "vitest";
import {
  AccountPool,
  SmartRouter,
  type GenerationRequest,
  type SmartRouterOptions,
  type StreamEvent,
} from "../src/index.js";

const request: GenerationRequest = {
  model: "group/responses",
  messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  stream: true,
  persistentReasoning: true,
  persistentReasoningDeadline: "2h",
  reasoningEffort: "max",
  tools: [{ name: "lookup", description: "Lookup", parameters: { type: "object" }, strict: true }],
};

function accepted(): Response {
  return new Response(
    'event: response.output_text.delta\ndata: {"delta":"ok"}\n\n' +
      'event: response.completed\ndata: {"response":{"status":"completed"}}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  );
}

function rejected(message: string): Response {
  return Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 });
}

type Body = Record<string, unknown>;

function fixture(
  respond: (body: Body, attempt: number) => Response,
  options: Pick<SmartRouterOptions, "retryPolicy" | "onAfterRequestError"> = {},
  endpointIds = ["primary"],
) {
  const bodies: Body[] = [];
  const pool = new AccountPool({
    endpoints: endpointIds.map((id) => ({
      id,
      label: id,
      dialect: "openai-responses" as const,
      baseUrl: "https://example.test/v1",
      model: id,
    })),
    groups: [{ id: request.model, strategy: "sequential", endpointIds }],
  });
  const router = new SmartRouter({
    pool,
    maxTransientRetries: 0,
    ...options,
    fetch: async (_, init) => {
      const body = JSON.parse(String(init?.body)) as Body;
      bodies.push(body);
      return respond(body, bodies.length);
    },
  });
  async function stream(input = request) {
    const events: StreamEvent[] = [];
    for await (const event of router.stream(input)) events.push(event);
    return events;
  }
  return { bodies, stream, pool };
}

describe("Responses persistent reasoning compatibility (#96)", () => {
  it("retries foreground streaming with only background removed, scoped to one request", async () => {
    const { bodies, stream } = fixture((body, attempt) =>
      attempt < 3 && "background" in body ? rejected("Unsupported parameter: background") : accepted(),
    );
    const events = await stream();
    expect(bodies).toHaveLength(2);
    const { background, ...foreground } = bodies[0]!;
    expect(background).toBe(true);
    expect(foreground.reasoning).toEqual({ experimental: { persistent: { deadline: "2h" } }, summary: "detailed" });
    expect(foreground.tools).toContainEqual({ type: "clock" });
    expect(bodies[1]).toEqual(foreground);
    expect(events.filter((event) => event.type === "text_delta")).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("done");
    await stream();
    expect(bodies[2]).toEqual(bodies[0]);
  });

  it.each([false, true])("explains a required clock rejection (background rejected first: %s)", async (first) => {
    const { bodies, stream, pool } = fixture((body) => {
      if (first && "background" in body) return rejected("Unsupported parameter: 'background'");
      return rejected("Unsupported tool type: clock");
    });
    const events = await stream();
    expect(bodies.map((body) => body.background)).toEqual(first ? [true, undefined] : [true]);
    for (const body of bodies) expect(body.tools).toContainEqual({ type: "clock" });
    expect(pool.getHealth("primary")).toMatchObject({ activeRequests: 0, totalFailures: 0 });
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: {
        code: "PERSISTENT_REASONING_UNSUPPORTED",
        statusCode: 400,
        retryable: false,
        message: expect.stringMatching(/requires.*clock.*disable persistent reasoning/i),
      },
    });
  });

  it("keeps the foreground retry independent of generic compatibility retries", async () => {
    const { bodies, stream } = fixture((body, attempt) => {
      if (attempt === 1) return rejected("Unsupported parameter: reasoning.summary");
      if ("background" in body) {
        return Response.json({ error: { param: "background", code: "unsupported_parameter" } }, { status: 422 });
      }
      return accepted();
    });
    const events = await stream();
    expect(bodies.map((body) => body.background)).toEqual([true, true, undefined]);
    expect(bodies[2]?.reasoning).toMatchObject({ summary: "auto" });
    expect(events.at(-1)?.type).toBe("done");
  });

  it("does not resend an unsupported clock even under infinite or plugin retries", async () => {
    const { bodies, stream } = fixture(
      (_, attempt) => attempt === 1 ? rejected("Tool type 'clock' is not supported") : accepted(),
      { retryPolicy: { mode: "infinite" }, onAfterRequestError: () => ({ action: "retry", delayMs: 0 }) },
    );
    expect((await stream()).at(-1)?.type).toBe("error");
    expect(bodies).toHaveLength(1);
  });

  it("starts a distinct endpoint in background mode without revisiting a clock-incompatible one", async () => {
    const { bodies, stream } = fixture(
      (body, attempt) => {
        if (attempt === 1) return rejected("Unsupported parameter: background");
        if (body.model === "primary") return rejected("Unsupported tool type: clock");
        return attempt === 3 ? new Response(null, { status: 503 }) : accepted();
      },
      { onAfterRequestError: () => ({ action: "retry", delayMs: 0 }) },
      ["primary", "backup"],
    );
    const events = await stream();
    expect(bodies.map(({ model, background }) => [model, background])).toEqual([
      ["primary", true], ["primary", undefined], ["backup", true], ["backup", true],
    ]);
    expect(events.at(-1)?.type).toBe("done");
  });

  it("identifies the hosted clock by index without confusing an ordinary tool", async () => {
    const { bodies, stream } = fixture((_, attempt) =>
      Response.json(
        { error: { code: "unsupported_value", param: `tools[${attempt - 1}].type`, message: "Unsupported value" } },
        { status: 400 },
      ),
    );
    const events = await stream();
    expect(bodies.map((body) => body.background)).toEqual([true, true]);
    expect(bodies[1]?.reasoning).toMatchObject({ summary: "auto" });
    expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "PERSISTENT_REASONING_UNSUPPORTED" } });
  });

  it("keeps background for unrelated rejections even if the response echoes the request", async () => {
    const { bodies, stream } = fixture((body, attempt) =>
      attempt === 1
        ? Response.json({ error: { message: "Unsupported parameter: background_color" }, body }, { status: 400 })
        : accepted(),
    );
    const events = await stream();
    expect(bodies.map((body) => body.background)).toEqual([true, true]);
    expect(bodies[1]?.reasoning).toMatchObject({ summary: "auto" });
    expect(events.at(-1)?.type).toBe("done");
  });

  it("leaves ordinary reasoning on the generic path", async () => {
    const { bodies, stream } = fixture((_, attempt) =>
      attempt === 1 ? rejected("Unsupported tool type: clock") : accepted(),
    );
    const events = await stream({ ...request, persistentReasoning: false });
    expect(bodies.map((body) => body.background)).toEqual([undefined, undefined]);
    expect(bodies[1]?.reasoning).toMatchObject({ summary: "auto" });
    expect(events.at(-1)?.type).toBe("done");
  });
});
