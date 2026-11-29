import { describe, expect, it } from "vitest";
import { readSettings } from "./config.js";

// Made of pieces, so that no scanner takes it for a key; it is not one.
const KEY = ["a", "key", "for", "the", "tests", "of", "the", "settings", "1357913579"].join("-");

const GOOD = {
  CODEMUGS_MODEL_PROVIDER: "groq",
  CODEMUGS_MODEL_API_KEY: KEY,
  CODEMUGS_MODEL_NAME: "a-model",
};

function settingsOf(env: Record<string, string | undefined>) {
  const read = readSettings(env);
  if (!read.ok) throw new Error(read.error);
  return read.settings;
}

describe("the settings of the check, from the environment", () => {
  it("takes a provider, a key and a model, and a free price for a free tier", () => {
    const settings = settingsOf(GOOD);
    expect(settings.provider).toBe("groq");
    expect(settings.apiKey.reveal()).toBe(KEY);
    expect(settings.model).toBe("a-model");
    expect(settings.price).toEqual({
      inputMicrosPerMillionTokens: 0,
      outputMicrosPerMillionTokens: 0,
    });
    expect(settings.capMicros).toBe(200_000);
    expect(settings.structuredOutput).toBeUndefined();
    expect(
      settingsOf({ ...GOOD, CODEMUGS_MODEL_PROVIDER: "gemini" }).price.inputMicrosPerMillionTokens,
    ).toBe(0);
  });

  it("takes upper bounds for the price of a paid provider", () => {
    const settings = settingsOf({ ...GOOD, CODEMUGS_MODEL_PROVIDER: "anthropic" });
    expect(settings.price).toEqual({
      inputMicrosPerMillionTokens: 15_000_000,
      outputMicrosPerMillionTokens: 75_000_000,
    });
  });

  it("takes the price, the cap and the way of asking for JSON when they are said", () => {
    const settings = settingsOf({
      ...GOOD,
      CODEMUGS_MODEL_INPUT_MICROS_PER_MILLION: "50",
      CODEMUGS_MODEL_OUTPUT_MICROS_PER_MILLION: "70",
      CODEMUGS_MODEL_CHECK_CAP_MICROS: "0",
      CODEMUGS_MODEL_STRUCTURED_OUTPUT: "json_schema",
      CODEMUGS_MODEL_REASONING_EFFORT: "low",
    });
    expect(settings.reasoningEffort).toBe("low");
    expect(settings.price).toEqual({
      inputMicrosPerMillionTokens: 50,
      outputMicrosPerMillionTokens: 70,
    });
    expect(settings.capMicros).toBe(0);
    expect(settings.structuredOutput).toBe("json_schema");
    expect(
      settingsOf({ ...GOOD, CODEMUGS_MODEL_STRUCTURED_OUTPUT: "json_object" }).structuredOutput,
    ).toBe("json_object");
  });

  it("treats a setting that is empty as one that was not said", () => {
    const settings = settingsOf({
      ...GOOD,
      CODEMUGS_MODEL_INPUT_MICROS_PER_MILLION: "",
      CODEMUGS_MODEL_OUTPUT_MICROS_PER_MILLION: "",
      CODEMUGS_MODEL_CHECK_CAP_MICROS: "",
      CODEMUGS_MODEL_STRUCTURED_OUTPUT: "",
      CODEMUGS_MODEL_REASONING_EFFORT: "",
    });
    expect(settings.reasoningEffort).toBeUndefined();
    expect(settings.price.inputMicrosPerMillionTokens).toBe(0);
    expect(settings.capMicros).toBe(200_000);
    expect(settings.structuredOutput).toBeUndefined();
  });

  it.each([
    ["CODEMUGS_MODEL_PROVIDER", undefined, "CODEMUGS_MODEL_PROVIDER is not set"],
    ["CODEMUGS_MODEL_PROVIDER", "", "CODEMUGS_MODEL_PROVIDER is not set"],
    [
      "CODEMUGS_MODEL_PROVIDER",
      "openai",
      "CODEMUGS_MODEL_PROVIDER is not one of anthropic, groq, gemini",
    ],
    ["CODEMUGS_MODEL_API_KEY", undefined, "CODEMUGS_MODEL_API_KEY is not set"],
    ["CODEMUGS_MODEL_API_KEY", "", "CODEMUGS_MODEL_API_KEY is not set"],
    ["CODEMUGS_MODEL_NAME", undefined, "CODEMUGS_MODEL_NAME is not set"],
    ["CODEMUGS_MODEL_NAME", "", "CODEMUGS_MODEL_NAME is not set"],
    [
      "CODEMUGS_MODEL_INPUT_MICROS_PER_MILLION",
      "1.5",
      "CODEMUGS_MODEL_INPUT_MICROS_PER_MILLION is not a whole number",
    ],
    [
      "CODEMUGS_MODEL_INPUT_MICROS_PER_MILLION",
      "-1",
      "CODEMUGS_MODEL_INPUT_MICROS_PER_MILLION is not a whole number",
    ],
    [
      "CODEMUGS_MODEL_INPUT_MICROS_PER_MILLION",
      "99999999999999999999",
      "CODEMUGS_MODEL_INPUT_MICROS_PER_MILLION is not a whole number",
    ],
    [
      "CODEMUGS_MODEL_OUTPUT_MICROS_PER_MILLION",
      "ten",
      "CODEMUGS_MODEL_OUTPUT_MICROS_PER_MILLION is not a whole number",
    ],
    [
      "CODEMUGS_MODEL_CHECK_CAP_MICROS",
      "1e3",
      "CODEMUGS_MODEL_CHECK_CAP_MICROS is not a whole number",
    ],
    [
      "CODEMUGS_MODEL_REASONING_EFFORT",
      "extreme",
      "CODEMUGS_MODEL_REASONING_EFFORT is not one of none, minimal, low, medium, high",
    ],
    [
      "CODEMUGS_MODEL_STRUCTURED_OUTPUT",
      "strict",
      "CODEMUGS_MODEL_STRUCTURED_OUTPUT is not json_object or json_schema",
    ],
  ])("refuses %s when it is %j, and names the variable", (name, value, error) => {
    const read = readSettings({ ...GOOD, [name]: value });
    expect(read).toEqual({ ok: false, error });
  });

  it("refuses a way of asking for JSON for the provider that has only one, and never says a value", () => {
    const read = readSettings({
      ...GOOD,
      CODEMUGS_MODEL_PROVIDER: "anthropic",
      CODEMUGS_MODEL_STRUCTURED_OUTPUT: "json_schema",
    });
    expect(read).toEqual({
      ok: false,
      error: "CODEMUGS_MODEL_STRUCTURED_OUTPUT is only for groq and gemini",
    });
    expect(
      readSettings({
        ...GOOD,
        CODEMUGS_MODEL_PROVIDER: "anthropic",
        CODEMUGS_MODEL_REASONING_EFFORT: "low",
      }),
    ).toEqual({
      ok: false,
      error: "CODEMUGS_MODEL_REASONING_EFFORT is only for groq and gemini",
    });
    for (const error of [
      readSettings({ ...GOOD, CODEMUGS_MODEL_REASONING_EFFORT: KEY }),
      readSettings({ ...GOOD, CODEMUGS_MODEL_INPUT_MICROS_PER_MILLION: KEY }),
      readSettings({ ...GOOD, CODEMUGS_MODEL_PROVIDER: KEY }),
      readSettings({ ...GOOD, CODEMUGS_MODEL_STRUCTURED_OUTPUT: KEY }),
    ]) {
      expect(JSON.stringify(error)).not.toContain(KEY);
    }
  });
});
