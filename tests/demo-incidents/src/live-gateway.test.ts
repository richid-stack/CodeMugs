import { Secret } from "@codemugs/configuration";
import { ModelError, type CallContext, type ModelRequest } from "@codemugs/model-gateway";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createEvaluationGateway, EVALUATION_ORGANISATION } from "./live-gateway.js";

// Made of pieces, so that no scanner takes it for a key; it is not one.
const KEY = ["a", "key", "for", "the", "tests", "of", "the", "gateway", "4682468246"].join("-");
const FREE = { inputMicrosPerMillionTokens: 0, outputMicrosPerMillionTokens: 0 };
/** One millionth of a dollar for each token, in and out, so that a cost is a count of tokens. */
const ONE_MICRO_A_TOKEN = {
  inputMicrosPerMillionTokens: 1_000_000,
  outputMicrosPerMillionTokens: 1_000_000,
};

const context: CallContext = { organisationId: EVALUATION_ORGANISATION };

function request(overrides: Partial<ModelRequest<{ ok: boolean }>> = {}): ModelRequest<{
  ok: boolean;
}> {
  return {
    task: "gateway-test",
    instructions: "Say that all is well.",
    data: [{ label: "note", dataClass: "source_code", content: "const a = 1;" }],
    output: z.object({ ok: z.boolean() }),
    maxOutputTokens: 100,
    ...overrides,
  };
}

/** A provider that speaks the OpenAI API, which answers as it is told to and says what it was sent. */
function gateway(
  options: {
    price?: typeof FREE;
    capMicros?: number;
    status?: number;
  } = {},
) {
  const bodies: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const fetch: typeof globalThis.fetch = (_input, init) => {
    bodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as never);
    if ((options.status ?? 200) !== 200) {
      return Promise.resolve(
        new Response(JSON.stringify({ error: { message: "no" } }), {
          status: options.status ?? 500,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"ok": true}' }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  };
  const made = createEvaluationGateway({
    provider: "groq",
    apiKey: new Secret(KEY),
    model: "a-model",
    price: options.price ?? FREE,
    capMicros: options.capMicros ?? 200_000,
    out: (line) => {
      lines.push(line);
    },
    fetch,
  });
  return { gateway: made, bodies, lines };
}

async function failure(call: Promise<unknown>): Promise<ModelError> {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ModelError);
  return error as ModelError;
}

describe("the gateway of a run against a provider", () => {
  it("sends a call that is of the three classes, once, and gets the answer", async () => {
    const run = gateway();
    const result = await run.gateway.call(context, request());
    expect(result.value).toEqual({ ok: true });
    expect(run.bodies).toHaveLength(1);
    expect(run.bodies[0]?.["max_completion_tokens"]).toBe(100);
  });

  it("makes one attempt for a call, and still asks the next one of a provider that keeps failing", async () => {
    const run = gateway({ status: 503 });
    // More calls than the gateway's breaker would let through by default, each asked once.
    for (let call = 1; call <= 12; call += 1) {
      const error = await failure(run.gateway.call(context, request()));
      expect(error.code).toBe("provider_unavailable");
      expect(error.attempts).toHaveLength(1);
      expect(run.bodies).toHaveLength(call);
    }
  });

  it("does not send what is of another class than the three, and says so with the code of the policy and not of the provider's terms", async () => {
    for (const dataClass of ["personal", "repository_facts", "platform_metadata"] as const) {
      const run = gateway();
      const error = await failure(
        run.gateway.call(
          context,
          request({ data: [{ label: "note", dataClass, content: "something" }] }),
        ),
      );
      expect(error.code).toBe("not_permitted");
      expect(run.bodies).toEqual([]);
    }
  });

  it("asks for at most 8000 tokens of answer, and does not send a call that asks for more", async () => {
    const most = gateway();
    await most.gateway.call(context, request({ maxOutputTokens: 8_000 }));
    expect(most.bodies[0]?.["max_completion_tokens"]).toBe(8_000);

    const more = gateway();
    const error = await failure(more.gateway.call(context, request({ maxOutputTokens: 8_001 })));
    expect(error.code).toBe("no_capable_provider");
    expect(more.bodies).toEqual([]);
  });

  it("does not send a call that could cost more than the cap of the run, and sends one that could not", async () => {
    // At a micro a token, a call that may use 100 tokens of answer and has some input costs more than 50.
    const over = gateway({ price: ONE_MICRO_A_TOKEN, capMicros: 50 });
    const error = await failure(over.gateway.call(context, request()));
    expect(error.code).toBe("budget_exceeded");
    expect(over.bodies).toEqual([]);

    const within = gateway({ price: ONE_MICRO_A_TOKEN, capMicros: 100_000 });
    const result = await within.gateway.call(context, request());
    expect(result.costMicros).toBe(105);
    expect(within.bodies).toHaveLength(1);
  });

  it("says what the provider refused with, with the key taken out and nothing of the answer", async () => {
    const lines: string[] = [];
    const made = createEvaluationGateway({
      provider: "groq",
      apiKey: new Secret(KEY),
      model: "a-model",
      price: FREE,
      capMicros: 200_000,
      out: (line) => {
        lines.push(line);
      },
      fetch: () =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { message: `bad key ${KEY}` } }), {
            status: 401,
            headers: { "content-type": "application/json" },
          }),
        ),
    });
    await failure(made.call(context, request()));
    expect(lines.join("\n")).toContain("the provider answered 401: ");
    expect(lines.join("\n")).not.toContain(KEY);
  });
});
