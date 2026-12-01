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

  it("asks Groq for a JSON object and Gemini for the schema unless told otherwise, and does as it is told", async () => {
    const typeOf = async (
      kind: "groq" | "gemini",
      structuredOutput?: "json_object" | "json_schema",
    ): Promise<string> =>
      (
        JSON.parse(
          (await sendOne(kind, structuredOutput === undefined ? {} : { structuredOutput })).body,
        ) as { response_format: { type: string } }
      ).response_format.type;
    expect(await typeOf("groq")).toBe("json_object");
    expect(await typeOf("gemini")).toBe("json_schema");
    expect(await typeOf("groq", "json_schema")).toBe("json_schema");
    expect(await typeOf("gemini", "json_object")).toBe("json_object");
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

  it("declares the classes of data that it is told to, for each provider, and only then", () => {
    const settings = {
      apiKey: new Secret(KEY),
      model: "a-model",
      price: FREE,
      fetch: globalThis.fetch,
      dataClasses: ["source_code", "telemetry"] as const,
    };
    for (const kind of LIVE_PROVIDERS) {
      expect(makeLiveProvider(kind, settings).capabilities.dataClasses).toEqual([
        "source_code",
        "telemetry",
      ]);
    }
    // A declared list is a copy: the caller's list is not the provider's.
    const mine: ("source_code" | "telemetry")[] = ["source_code"];
    const provider = makeLiveProvider("groq", { ...settings, dataClasses: mine });
    mine.push("telemetry");
    expect(provider.capabilities.dataClasses).toEqual(["source_code"]);
    // An empty list is a provider that is sent no data, said on purpose.
    expect(
      makeLiveProvider("anthropic", { ...settings, dataClasses: [] }).capabilities.dataClasses,
    ).toEqual([]);
  });

  it("keeps the sizes that the check has always used unless it is given others", () => {
    const settings = {
      apiKey: new Secret(KEY),
      model: "a-model",
      price: FREE,
      fetch: globalThis.fetch,
    };
    const sizes = (kind: (typeof LIVE_PROVIDERS)[number], more: object = {}) => {
      const { maxContextTokens, maxOutputTokens } = makeLiveProvider(kind, {
        ...settings,
        ...more,
      }).capabilities;
      return { maxContextTokens, maxOutputTokens };
    };
    expect(sizes("anthropic")).toEqual({ maxContextTokens: 200_000, maxOutputTokens: 1_000 });
    expect(sizes("groq")).toEqual({ maxContextTokens: 100_000, maxOutputTokens: 1_000 });
    expect(sizes("gemini")).toEqual({ maxContextTokens: 100_000, maxOutputTokens: 1_000 });
    for (const kind of LIVE_PROVIDERS) {
      expect(sizes(kind, { maxContextTokens: 50_000, maxOutputTokens: 4_000 })).toEqual({
        maxContextTokens: 50_000,
        maxOutputTokens: 4_000,
      });
    }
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
