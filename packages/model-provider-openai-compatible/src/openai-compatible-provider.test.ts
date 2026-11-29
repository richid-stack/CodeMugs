import { Secret } from "@codemugs/configuration";
import {
  createModelGateway,
  ModelError,
  permitClasses,
  ProviderFailure,
  unlimitedBudget,
  type DataClass,
  type ProviderRequest,
} from "@codemugs/model-gateway";
import { UnusableAnswer } from "@codemugs/model-provider-http";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  GEMINI_BASE_URL,
  GROQ_BASE_URL,
  createGeminiProvider,
  createGroqProvider,
  createOpenAiCompatibleProvider,
  type OpenAiCompatibleOptions,
} from "./index.js";
import { answer, choice, closeServers, completion, fakeApi } from "./test-server.js";

// Made of pieces, so that no scanner takes it for a key; it is not one.
const KEY = ["not", "a", "real", "key", "for", "tests", "0123456789"].join("-");
const FREE = { inputMicrosPerMillionTokens: 0, outputMicrosPerMillionTokens: 0 };

function provider(url: string, overrides: Partial<OpenAiCompatibleOptions> = {}) {
  return createOpenAiCompatibleProvider({
    apiKey: new Secret(KEY),
    model: "a-model",
    price: FREE,
    maxContextTokens: 100_000,
    maxOutputTokens: 4_000,
    dataClasses: [],
    baseUrl: url,
    ...overrides,
  });
}

const SCHEMA = z.toJSONSchema(z.object({ summary: z.string().min(1) }));
/** The schema without the line that names the dialect. */
const withoutDialect = (schema: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(schema).filter(([name]) => name !== "$schema"));

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "a-model",
    system: "Say what is wrong.",
    user: "The data.",
    jsonSchema: SCHEMA,
    maxOutputTokens: 500,
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function failureOf(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => undefined,
    (error: unknown) => error,
  );
}

async function kindOf(work: Promise<unknown>): Promise<string> {
  const error = await failureOf(work);
  if (error instanceof ProviderFailure) return error.kind;
  if (error instanceof UnusableAnswer) return "unusable";
  return `other: ${String(error)}`;
}

/** What the provider is asked, as JSON. */
function sentTo(api: { seen: { body: string }[] }, index = 0): Record<string, unknown> {
  return JSON.parse(api.seen[index]?.body ?? "{}") as Record<string, unknown>;
}

const respondWith = (body: unknown, status = 200) =>
  fakeApi((_request, response) => {
    answer(response, status, body);
  });

afterEach(closeServers);

describe("what it sends", () => {
  it("sends one chat completion, as JSON mode with the schema in the instructions, with the key in the header only", async () => {
    const api = await respondWith(completion());
    await provider(api.url).complete(request());
    expect(api.seen).toHaveLength(1);
    const note = api.seen[0];
    expect(note?.method).toBe("POST");
    expect(note?.url).toBe("/chat/completions");
    expect(note?.headers["authorization"]).toBe(`Bearer ${KEY}`);
    expect(note?.headers["content-type"]).toBe("application/json");
    expect(note?.headers["user-agent"]).toBe("codemugs");
    const body = sentTo(api);
    expect(Object.keys(body).sort()).toEqual([
      "max_completion_tokens",
      "messages",
      "model",
      "response_format",
    ]);
    expect(body["model"]).toBe("a-model");
    expect(body["max_completion_tokens"]).toBe(500);
    expect(body["response_format"]).toEqual({ type: "json_object" });
    const messages = body["messages"] as { role: string; content: string }[];
    expect(messages).toHaveLength(2);
    expect(messages[0]?.role).toBe("system");
    expect(messages[0]?.content.startsWith("Say what is wrong.\n\n")).toBe(true);
    expect(messages[0]?.content).toContain("JSON");
    // The schema is in the instructions, without the line that names the dialect.
    const schema = withoutDialect(SCHEMA);
    expect(messages[0]?.content).toContain(JSON.stringify(schema));
    expect(messages[0]?.content).not.toContain("$schema");
    expect(messages[1]).toEqual({ role: "user", content: "The data." });
    // The key is nowhere but the header.
    expect(note?.body).not.toContain(KEY);
  });

  it("gives the provider the schema itself in json_schema mode, and leaves the instructions as they are", async () => {
    const api = await respondWith(completion());
    const made = provider(api.url, { structuredOutput: "json_schema" });
    expect(made.capabilities.structuredOutput).toBe("native");
    await made.complete(request());
    const body = sentTo(api);
    const schema = withoutDialect(SCHEMA);
    expect(body["response_format"]).toEqual({
      type: "json_schema",
      json_schema: { name: "answer", schema },
    });
    expect((body["messages"] as { content: string }[])[0]?.content).toBe("Say what is wrong.");
  });

  it("takes the defaults when they are said out loud", async () => {
    const api = await respondWith(completion());
    await provider(api.url, {
      structuredOutput: "json_object",
      maxTokensField: "max_completion_tokens",
    }).complete(request());
    const body = sentTo(api);
    expect(body["response_format"]).toEqual({ type: "json_object" });
    expect(body["max_completion_tokens"]).toBe(500);
  });

  it("names the limit on the answer as it was told to", async () => {
    const api = await respondWith(completion());
    await provider(api.url, { maxTokensField: "max_tokens" }).complete(request());
    const body = sentTo(api);
    expect(body["max_tokens"]).toBe(500);
    expect(body).not.toHaveProperty("max_completion_tokens");
  });

  it("does not ask the model to think a certain amount unless it is told to, and then says how much", async () => {
    const api = await respondWith(completion());
    await provider(api.url).complete(request());
    expect(sentTo(api)).not.toHaveProperty("reasoning_effort");
    for (const effort of ["none", "minimal", "low", "medium", "high"] as const) {
      const sent = await respondWith(completion());
      await provider(sent.url, { reasoningEffort: effort }).complete(request());
      expect(sentTo(sent)["reasoning_effort"]).toBe(effort);
    }
  });

  it("sends no system message when there are no instructions in json_schema mode", async () => {
    const api = await respondWith(completion());
    await provider(api.url, { structuredOutput: "json_schema" }).complete(request({ system: "" }));
    expect(sentTo(api)["messages"]).toEqual([{ role: "user", content: "The data." }]);
  });

  it("sends to the address it was given, below its path", async () => {
    const api = await respondWith(completion());
    await provider(`${api.url}/v1beta/openai/`).complete(request());
    expect(api.seen[0]?.url).toBe("/v1beta/openai/chat/completions");
  });

  it("does not change the schema it is given", async () => {
    const api = await respondWith(completion());
    const given = structuredClone(SCHEMA);
    await provider(api.url).complete(request({ jsonSchema: given }));
    expect(given).toEqual(SCHEMA);
    expect(given).toHaveProperty("$schema");
  });

  it("does not follow a redirect, which would take the key to wherever it points", async () => {
    const elsewhere = await respondWith(completion());
    const api = await fakeApi((_request, response) => {
      response.writeHead(307, { location: `${elsewhere.url}/chat/completions` });
      response.end();
    });
    expect(await kindOf(provider(api.url).complete(request()))).toBe("rejected");
    expect(elsewhere.seen).toHaveLength(0);
  });
});

describe("what it makes of an answer", () => {
  it("gives the text and the tokens, and a stop that is a stop", async () => {
    const api = await respondWith(completion());
    expect(await provider(api.url).complete(request())).toEqual({
      text: '{"summary":"ok"}',
      inputTokens: 120,
      outputTokens: 15,
      finish: "stop",
    });
  });

  it("tells a cut-off answer, a refusal and a filtered one", async () => {
    const cases: [Record<string, unknown>, string | null, string][] = [
      [{ content: '{"summary":"ok' }, "length", "length"],
      [{ content: null, refusal: "I cannot help with that." }, "stop", "refused"],
      [{ content: "x", refusal: "No." }, "stop", "refused"],
      [{ content: "" }, "content_filter", "refused"],
      [{ content: "x", refusal: "" }, "stop", "stop"],
      [{ content: "x", refusal: null }, "stop", "stop"],
      [{ content: "x" }, "tool_calls", "stop"],
      [{ content: "x" }, null, "stop"],
    ];
    for (const [message, reason, finish] of cases) {
      const api = await respondWith(choice(message, reason));
      expect((await provider(api.url).complete(request())).finish).toBe(finish);
    }
  });

  it("gives no text for an answer that has none, and takes the first of the choices", async () => {
    const none = await respondWith(choice({ content: null }));
    expect((await provider(none.url).complete(request())).text).toBe("");
    const two = await respondWith(
      completion({
        choices: [
          { index: 0, message: { role: "assistant", content: "first" }, finish_reason: "stop" },
          { index: 1, message: { role: "assistant", content: "second" }, finish_reason: "stop" },
        ],
      }),
    );
    expect((await provider(two.url).complete(request())).text).toBe("first");
  });

  it("takes the thinking off the front of an answer that thinks in it, once, and nothing else", async () => {
    const cases: [string, string][] = [
      ['<think>Let me see.</think>{"summary":"ok"}', '{"summary":"ok"}'],
      ['\n  <think>a\nb</think>\n{"summary":"ok"}', '\n{"summary":"ok"}'],
      ['<think></think>{"summary":"ok"}', '{"summary":"ok"}'],
      ['<think>a</think><think>b</think>{"s":1}', '<think>b</think>{"s":1}'],
      // Not at the front, or not closed: it is left for the gateway to refuse.
      ['{"summary":"<think>x</think>"}', '{"summary":"<think>x</think>"}'],
      ['<think>never closed {"summary":"ok"}', '<think>never closed {"summary":"ok"}'],
      ['x<think>a</think>{"s":1}', 'x<think>a</think>{"s":1}'],
    ];
    for (const [content, text] of cases) {
      const api = await respondWith(choice({ content }));
      expect((await provider(api.url).complete(request())).text).toBe(text);
    }
  });

  it("ignores what else is in the answer", async () => {
    const api = await respondWith(
      completion({
        system_fingerprint: "fp",
        x_groq: { id: "req" },
        usage: {
          prompt_tokens: 7,
          completion_tokens: 3,
          total_tokens: 10,
          queue_time: 0.1,
          completion_tokens_details: { reasoning_tokens: 2 },
        },
      }),
    );
    expect(await provider(api.url).complete(request())).toMatchObject({
      inputTokens: 7,
      outputTokens: 3,
    });
  });

  it("counts the tokens that the model spent thinking as output, when only the total has them", async () => {
    // The Gemini API: completion_tokens leaves the thinking out, total_tokens has it, and it is billed as output.
    const api = await respondWith(
      completion({ usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 420 } }),
    );
    expect(await provider(api.url).complete(request())).toMatchObject({
      inputTokens: 100,
      outputTokens: 320,
    });
  });

  it("takes the completion tokens when the total says no more, or is not there", async () => {
    for (const usage of [
      { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      { prompt_tokens: 100, completion_tokens: 20, total_tokens: 90 },
      { prompt_tokens: 100, completion_tokens: 20, total_tokens: 0 },
      { prompt_tokens: 100, completion_tokens: 20, total_tokens: null },
      { prompt_tokens: 100, completion_tokens: 20 },
    ]) {
      const api = await respondWith(completion({ usage }));
      expect(await provider(api.url).complete(request())).toMatchObject({
        inputTokens: 100,
        outputTokens: 20,
      });
    }
  });

  it("counts no output for an answer of no tokens, whether or not there is a total", async () => {
    for (const usage of [
      { prompt_tokens: 100, completion_tokens: 0 },
      { prompt_tokens: 100, completion_tokens: 0, total_tokens: 100 },
    ]) {
      const api = await respondWith(completion({ usage }));
      expect(await provider(api.url).complete(request())).toMatchObject({ outputTokens: 0 });
    }
  });

  it("is an answer that cannot be used, which may have been billed, when it is not what it should be", async () => {
    const good = completion();
    const bodies: unknown[] = [
      "not json",
      "",
      "[]",
      "null",
      {},
      { ...good, choices: [] },
      { ...good, choices: "x" },
      { ...good, choices: [{ finish_reason: "stop" }] },
      { ...good, choices: [{ message: { content: 5 }, finish_reason: "stop" }] },
      { ...good, usage: undefined },
      { ...good, usage: {} },
      { ...good, usage: { prompt_tokens: 1 } },
      { ...good, usage: { prompt_tokens: -1, completion_tokens: 1 } },
      { ...good, usage: { prompt_tokens: 1, completion_tokens: -1 } },
      { ...good, usage: { prompt_tokens: 1.5, completion_tokens: 1 } },
      { ...good, usage: { prompt_tokens: 1, completion_tokens: 2.5 } },
      { ...good, usage: { prompt_tokens: "1", completion_tokens: 1 } },
      { ...good, usage: { prompt_tokens: 2 ** 60, completion_tokens: 1 } },
      { ...good, usage: { prompt_tokens: 1, completion_tokens: 2 ** 60 } },
      { ...good, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 ** 60 } },
      { ...good, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: -1 } },
      { ...good, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2.5 } },
      { ...good, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: "2" } },
    ];
    for (const body of bodies) {
      const api = await respondWith(body);
      expect(await kindOf(provider(api.url).complete(request()))).toBe("unusable");
    }
  });
});

describe("what it makes of a failure", () => {
  it("says one of the four kinds, by the status", async () => {
    const table: [number, string][] = [
      [400, "rejected"],
      [401, "rejected"],
      [403, "rejected"],
      [404, "rejected"],
      [413, "rejected"],
      [429, "rate_limited"],
      [408, "timeout"],
      [504, "timeout"],
      [502, "unavailable"],
      [503, "unavailable"],
    ];
    for (const [status, kind] of table) {
      const api = await respondWith({ error: { message: "the prompt, said back" } }, status);
      expect(await kindOf(provider(api.url).complete(request()))).toBe(kind);
    }
  });

  it("tells a 500 that ran out of time from one that broke, and takes one that cannot be told for a timeout", async () => {
    const table: [unknown, string][] = [
      [{ error: { type: "server_error", message: "m" } }, "unavailable"],
      [{ error: { type: "internal_error" } }, "unavailable"],
      [{ error: { code: "internal_server_error" } }, "unavailable"],
      [{ error: { code: 500 } }, "unavailable"],
      [{ error: { type: "timeout" } }, "timeout"],
      [{ error: { type: "Timeout_Error" } }, "timeout"],
      [{ error: { code: "timed_out" } }, "timeout"],
      [{ error: { code: "request-timeout" } }, "timeout"],
      [{ error: { type: "server_error", code: "timeout" } }, "unavailable"],
      [{ error: { type: "timed-out", code: "x" } }, "timeout"],
      [{ error: {} }, "timeout"],
      [{ error: { type: null, code: null } }, "timeout"],
      [{ error: "a string" }, "timeout"],
      [{}, "timeout"],
      ["not json", "timeout"],
      ["", "timeout"],
    ];
    for (const [body, kind] of table) {
      const api = await respondWith(body, 500);
      expect(await kindOf(provider(api.url).complete(request()))).toBe(kind);
    }
  });

  it("is a request that never left, and was not billed, when the address cannot be reached", async () => {
    const gone = await fakeApi(() => undefined);
    const { url } = gone;
    await closeServers();
    expect(await kindOf(provider(url).complete(request()))).toBe("unavailable");
  });

  it("may have been billed when the connection drops once the request is sent, or in the middle of the answer", async () => {
    const dropped = await fakeApi((incoming) => {
      incoming.socket.destroy();
    });
    expect(await kindOf(provider(dropped.url).complete(request()))).toBe("timeout");
    const cut = await fakeApi((incoming, response) => {
      response.writeHead(200, { "content-type": "application/json", "content-length": "5000" });
      response.write('{"id":');
      setTimeout(() => incoming.socket.destroy(), 20);
    });
    expect(await kindOf(provider(cut.url).complete(request()))).toBe("timeout");
  });

  it("never lets out what the provider said, or the key", async () => {
    const said = "the prompt, said back by the provider";
    for (const status of [400, 401, 429, 500, 503]) {
      const api = await respondWith({ error: { message: said, type: "x" } }, status);
      const error = await failureOf(provider(api.url).complete(request()));
      expect(error).toBeInstanceOf(ProviderFailure);
      expect(JSON.stringify(error)).not.toContain(said);
      expect((error as Error).message).not.toContain(said);
      expect(String((error as Error).stack)).not.toContain(KEY);
    }
  });

  it("lets the gateway's own signal through as it was", async () => {
    const api = await fakeApi(() => undefined);
    const controller = new AbortController();
    const reason = new Error("given up on");
    const pending = failureOf(provider(api.url).complete(request({ signal: controller.signal })));
    controller.abort(reason);
    expect(await pending).toBe(reason);
  });
});

describe("what it says about itself", () => {
  it("gives its limits, its price, and the classes of data its terms allow, as a copy", () => {
    const classes: DataClass[] = ["platform_metadata"];
    const made = provider("http://127.0.0.1:1", {
      price: { inputMicrosPerMillionTokens: 150_000, outputMicrosPerMillionTokens: 600_000 },
      dataClasses: classes,
      name: "free-tier",
    });
    classes.push("source_code");
    expect(made.name).toBe("free-tier");
    expect(made.model).toBe("a-model");
    expect(made.price).toEqual({
      inputMicrosPerMillionTokens: 150_000,
      outputMicrosPerMillionTokens: 600_000,
    });
    expect(made.capabilities).toEqual({
      maxContextTokens: 100_000,
      maxOutputTokens: 4_000,
      structuredOutput: "prompted",
      dataClasses: ["platform_metadata"],
    });
    expect(provider("http://127.0.0.1:1").name).toBe("openai-compatible");
    expect(provider("http://127.0.0.1:1").capabilities.dataClasses).toEqual([]);
  });

  it("takes a model that is named with a path, and no other kind of name", () => {
    for (const model of ["openai/gpt-oss-20b", "gemini-2.5-flash", "models/gemini-2.5-flash"]) {
      expect(() => provider("http://127.0.0.1:1", { model })).not.toThrow();
    }
    for (const model of ["", "a b", "a//b", "a/b/c", "../x", "x\ny"]) {
      expect(() => provider("http://127.0.0.1:1", { model })).toThrow(RangeError);
    }
  });

  it("refuses settings that are not valid, and says which setting is wrong without saying what it was", () => {
    const url = "http://127.0.0.1:1";
    const bad: Partial<OpenAiCompatibleOptions>[] = [
      { apiKey: new Secret("short") },
      { apiKey: new Secret(`${"x".repeat(20)}\r\nx-other: 1`) },
      { apiKey: new Secret(`${"x".repeat(20)} y`) },
      { price: { inputMicrosPerMillionTokens: -1, outputMicrosPerMillionTokens: 0 } },
      { price: { inputMicrosPerMillionTokens: 0, outputMicrosPerMillionTokens: 0.5 } },
      { price: { inputMicrosPerMillionTokens: Number.NaN, outputMicrosPerMillionTokens: 0 } },
      { maxContextTokens: 0 },
      { maxContextTokens: 1.5 },
      { maxOutputTokens: 0 },
      { maxOutputTokens: Number.MAX_SAFE_INTEGER + 1 },
      { name: "Not Valid" },
      { name: "" },
      { dataClasses: undefined },
      { dataClasses: "source_code" as unknown as readonly DataClass[] },
      { structuredOutput: "free" as unknown as "json_object" },
      { maxTokensField: "limit" as unknown as "max_tokens" },
      { reasoningEffort: "extreme" as unknown as "high" },
      { reasoningEffort: "" as unknown as "high" },
    ];
    for (const overrides of bad) {
      let thrown: unknown;
      try {
        provider(url, overrides);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(RangeError);
      expect((thrown as Error).message).not.toContain(KEY);
    }
    for (const baseUrl of [
      "http://api.example.com",
      "https://user:pass@api.example.com",
      "https://api.example.com?x=1",
      "not an address",
      "",
    ]) {
      expect(() => provider(baseUrl)).toThrow(RangeError);
    }
    // At the edges, which are valid.
    expect(() =>
      createOpenAiCompatibleProvider({
        apiKey: new Secret("k".repeat(16)),
        model: "m",
        price: FREE,
        maxContextTokens: 1,
        maxOutputTokens: 1,
        dataClasses: [],
        baseUrl: "https://api.example.com",
      }),
    ).not.toThrow();
  });

  it("is not a place that the key can be read from", () => {
    const made = provider("http://127.0.0.1:1");
    expect(JSON.stringify(made)).not.toContain(KEY);
    expect(JSON.stringify(Object.getOwnPropertyNames(made))).not.toContain("key");
  });
});

describe("Groq and the Gemini API", () => {
  const rest = {
    apiKey: new Secret(KEY),
    model: "a-model",
    price: FREE,
    maxContextTokens: 100_000,
    maxOutputTokens: 4_000,
    dataClasses: [] as DataClass[],
  };

  function capture() {
    const urls: string[] = [];
    const fetch = ((url: string) => {
      urls.push(url);
      return Promise.resolve(
        new Response(JSON.stringify(completion()), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as unknown as typeof globalThis.fetch;
    return { urls, fetch };
  }

  it("write their own addresses and names, which can be changed", async () => {
    expect(GROQ_BASE_URL).toBe("https://api.groq.com/openai/v1");
    expect(GEMINI_BASE_URL).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    const groq = capture();
    const g = createGroqProvider({ ...rest, fetch: groq.fetch });
    expect(g.name).toBe("groq");
    await g.complete(request());
    expect(groq.urls).toEqual(["https://api.groq.com/openai/v1/chat/completions"]);

    const gemini = capture();
    const m = createGeminiProvider({ ...rest, fetch: gemini.fetch });
    expect(m.name).toBe("gemini");
    await m.complete(request());
    expect(gemini.urls).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    ]);

    // What is said wins over what is written out, for the one and the other.
    const api = await respondWith(completion());
    for (const make of [createGroqProvider, createGeminiProvider]) {
      const renamed = make({ ...rest, name: "free-tier", baseUrl: `${api.url}/x` });
      expect(renamed.name).toBe("free-tier");
      await renamed.complete(request());
    }
    expect(api.seen.map((note) => note.url)).toEqual([
      "/x/chat/completions",
      "/x/chat/completions",
    ]);
  });

  it("ask Groq for a JSON object and the Gemini API for the schema, unless they are told otherwise", async () => {
    const formats = async (
      make: typeof createGroqProvider,
      extra: { structuredOutput?: "json_object" | "json_schema" | undefined } = {},
    ): Promise<string> => {
      const api = await respondWith(completion());
      await make({ ...rest, baseUrl: api.url, ...extra }).complete(request());
      const sent = JSON.parse(api.seen[0]?.body ?? "{}") as { response_format: { type: string } };
      return sent.response_format.type;
    };
    expect(await formats(createGroqProvider)).toBe("json_object");
    expect(await formats(createGeminiProvider)).toBe("json_schema");
    expect(await formats(createGroqProvider, { structuredOutput: "json_schema" })).toBe(
      "json_schema",
    );
    expect(await formats(createGeminiProvider, { structuredOutput: "json_object" })).toBe(
      "json_object",
    );
    // Said as nothing is not said.
    expect(await formats(createGeminiProvider, { structuredOutput: undefined })).toBe(
      "json_schema",
    );
    expect(createGeminiProvider({ ...rest }).capabilities.structuredOutput).toBe("native");
    expect(createGroqProvider({ ...rest }).capabilities.structuredOutput).toBe("prompted");
  });

  it("still need their terms and their price said, as every adapter does", () => {
    expect(() =>
      createGroqProvider({ ...rest, dataClasses: undefined as unknown as DataClass[] }),
    ).toThrow(RangeError);
    expect(() =>
      createGeminiProvider({
        ...rest,
        price: { inputMicrosPerMillionTokens: -1, outputMicrosPerMillionTokens: 0 },
      }),
    ).toThrow(RangeError);
  });
});

describe("under the gateway", () => {
  const shape = z.object({ summary: z.string().min(1) });
  const ask = {
    task: "diagnose",
    instructions: "Say what is wrong.",
    data: [],
    output: shape,
    maxOutputTokens: 500,
  };
  const context = { organisationId: "4b0f1b9e-6f6a-4d8e-9b0a-2f1e6c7d8a90" };
  const gatewayFor = (url: string, overrides: Partial<OpenAiCompatibleOptions> = {}) =>
    createModelGateway({
      providers: [provider(url, overrides)],
      policy: permitClasses(["source_code", "platform_metadata"]),
      budget: unlimitedBudget(),
    });

  it("answers a call, which costs nothing on a free price, with the usage that the provider reported", async () => {
    const api = await respondWith(completion());
    const result = await gatewayFor(api.url).call(context, ask);
    expect(result.value).toEqual({ summary: "ok" });
    expect(result.provider).toBe("openai-compatible");
    expect(result.costMicros).toBe(0);
  });

  it("prices the thinking of a model whose count of output leaves it out", async () => {
    const api = await respondWith(
      completion({ usage: { prompt_tokens: 1_000, completion_tokens: 100, total_tokens: 1_300 } }),
    );
    const result = await gatewayFor(api.url, {
      price: { inputMicrosPerMillionTokens: 150_000, outputMicrosPerMillionTokens: 600_000 },
    }).call(context, ask);
    // 1,000 tokens in and 300 out (100 answered, 200 thought, within the 500 that were allowed): 150 and 180 millionths of a dollar.
    expect(result.outputTokens).toBe(300);
    expect(result.costMicros).toBe(150 + 180);
  });

  it("prices a call from the usage when there is a price", async () => {
    const api = await respondWith(
      completion({ usage: { prompt_tokens: 1_000, completion_tokens: 400 } }),
    );
    const result = await gatewayFor(api.url, {
      price: { inputMicrosPerMillionTokens: 150_000, outputMicrosPerMillionTokens: 600_000 },
    }).call(context, ask);
    // 1000 tokens at 0.15 and 400 at 0.60 per million, in millionths of a dollar, rounded up.
    expect(result.costMicros).toBe(150 + 240);
  });

  it("turns a refusal, a cut-off answer and an invalid one into the gateway's own errors", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [choice({ content: null, refusal: "No." }), "refused"],
      [choice({ content: '{"summary":"ok' }, "length"), "output_truncated"],
      [choice({ content: "not json" }), "output_invalid"],
      [choice({ content: '{"summary":""}' }), "output_invalid"],
    ];
    for (const [body, code] of cases) {
      const api = await respondWith(body);
      const error = await failureOf(gatewayFor(api.url).call(context, ask));
      expect(error).toBeInstanceOf(ModelError);
      expect((error as ModelError).code).toBe(code);
    }
  });

  it("is sent no data that its terms do not allow, and the call is refused before anything is sent", async () => {
    const api = await respondWith(completion());
    const withCode = {
      ...ask,
      data: [
        {
          label: "file",
          content: "const a = 1;",
          dataClass: "source_code" as const,
          origin: "repository" as const,
        },
      ],
    };
    const error = await failureOf(gatewayFor(api.url).call(context, withCode));
    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).code).toBe("no_permitted_provider");
    expect(api.seen).toHaveLength(0);
    // The same terms, widened by the deployment, send it.
    const allowed = await gatewayFor(api.url, { dataClasses: ["source_code"] }).call(
      context,
      withCode,
    );
    expect(allowed.value).toEqual({ summary: "ok" });
    expect(api.seen).toHaveLength(1);
  });

  it("charges the worst case for an answer that cannot be used, because it may have been billed", async () => {
    const api = await respondWith("not json");
    const error = await failureOf(
      gatewayFor(api.url, {
        price: { inputMicrosPerMillionTokens: 150_000, outputMicrosPerMillionTokens: 600_000 },
      }).call(context, ask),
    );
    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).code).toBe("provider_unavailable");
  });
});
