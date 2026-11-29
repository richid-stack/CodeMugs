import { Secret } from "@codemugs/configuration";
import { describe, expect, it } from "vitest";
import { FREE, KEY, PAID } from "./dialects.js";
import { isLiveProviderKind, LIVE_PROVIDERS, makeLiveProvider } from "./providers.js";

const recorded = (): { fetch: typeof globalThis.fetch; urls: string[]; bodies: string[] } => {
  const urls: string[] = [];
  const bodies: string[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    bodies.push(typeof init?.body === "string" ? init.body : "");
    return Promise.resolve(new Response("{}", { status: 400 }));
  };
  return { fetch, urls, bodies };
};

const SCHEMA = { type: "object", properties: { word: { type: "string" } }, required: ["word"] };

async function sendOne(
  kind: (typeof LIVE_PROVIDERS)[number],
  extra: {
    structuredOutput?: "json_object" | "json_schema";
    reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high";
  } = {},
): Promise<{ name: string; url: string; body: string }> {
  const seen = recorded();
  const provider = makeLiveProvider(kind, {
    apiKey: new Secret(KEY),
    model: "a-model",
    price: kind === "anthropic" ? PAID : FREE,
    fetch: seen.fetch,
    ...extra,
  });
  await provider
    .complete({
      model: "a-model",
      system: "s",
      user: "u",
      jsonSchema: SCHEMA,
      maxOutputTokens: 10,
      signal: AbortSignal.timeout(5_000),
    })
    .catch(() => undefined);
  return { name: provider.name, url: seen.urls[0] ?? "", body: seen.bodies[0] ?? "" };
}

describe("the providers that the check can reach", () => {
  it("knows three, and nothing else", () => {
    expect(LIVE_PROVIDERS).toEqual(["anthropic", "groq", "gemini"]);
    for (const kind of LIVE_PROVIDERS) expect(isLiveProviderKind(kind)).toBe(true);
    for (const other of ["openai", "", "Groq", "anthropic ", undefined, 3, null]) {
      expect(isLiveProviderKind(other)).toBe(false);
    }
  });

  it("sends to each provider's own address, under its own name", async () => {
    const anthropic = await sendOne("anthropic");
    expect(anthropic.name).toBe("anthropic");
    expect(anthropic.url).toBe("https://api.anthropic.com/v1/messages");

    const groq = await sendOne("groq");
    expect(groq.name).toBe("groq");
    expect(groq.url).toBe("https://api.groq.com/openai/v1/chat/completions");

    const gemini = await sendOne("gemini");
    expect(gemini.name).toBe("gemini");
    expect(gemini.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    );
  });

  it("asks a free tier for JSON as a JSON object unless told otherwise, and hands over the schema when told to", async () => {
    for (const kind of ["groq", "gemini"] as const) {
      const plain = JSON.parse((await sendOne(kind)).body) as { response_format: { type: string } };
      expect(plain.response_format.type).toBe("json_object");
      const native = JSON.parse(
        (await sendOne(kind, { structuredOutput: "json_schema" })).body,
      ) as {
        response_format: { type: string };
      };
      expect(native.response_format.type).toBe("json_schema");
    }
  });

  it("asks a free tier to think a certain amount only when it is told to", async () => {
    for (const kind of ["groq", "gemini"] as const) {
      const plain = JSON.parse((await sendOne(kind)).body) as Record<string, unknown>;
      expect(plain).not.toHaveProperty("reasoning_effort");
      const low = JSON.parse((await sendOne(kind, { reasoningEffort: "low" })).body) as Record<
        string,
        unknown
      >;
      expect(low["reasoning_effort"]).toBe("low");
    }
  });

  it("gives a free tier no classes of data, and the first provider none that it declares", () => {
    const settings = {
      apiKey: new Secret(KEY),
      model: "a-model",
      price: FREE,
      fetch: globalThis.fetch,
    };
    expect(makeLiveProvider("groq", settings).capabilities.dataClasses).toEqual([]);
    expect(makeLiveProvider("gemini", settings).capabilities.dataClasses).toEqual([]);
    expect(makeLiveProvider("anthropic", settings).capabilities.dataClasses).toBeUndefined();
  });

  it("keeps the price that it is given, for each provider", () => {
    for (const kind of LIVE_PROVIDERS) {
      const provider = makeLiveProvider(kind, {
        apiKey: new Secret(KEY),
        model: "a-model",
        price: { inputMicrosPerMillionTokens: 5, outputMicrosPerMillionTokens: 7 },
        fetch: globalThis.fetch,
      });
      expect(provider.price).toEqual({
        inputMicrosPerMillionTokens: 5,
        outputMicrosPerMillionTokens: 7,
      });
    }
  });
});
