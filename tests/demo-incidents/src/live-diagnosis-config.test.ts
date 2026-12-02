import { CHOOSE_LIMITS } from "@codemugs/root-cause-analysis";
import { describe, expect, it } from "vitest";
import { DEFAULT_PAUSE_MS, readEvaluationSettings } from "./live-diagnosis-config.js";

// Made of pieces, so that no scanner takes it for a key; it is not one.
const KEY = ["a", "key", "for", "the", "tests", "of", "the", "evaluation", "2468024680"].join("-");

const GOOD = {
  CODEMUGS_MODEL_PROVIDER: "groq",
  CODEMUGS_MODEL_API_KEY: KEY,
  CODEMUGS_MODEL_NAME: "a-model",
};

function settingsOf(env: Record<string, string | undefined>) {
  const read = readEvaluationSettings(env);
  if (!read.ok) throw new Error(read.error);
  return read.settings;
}

function errorOf(env: Record<string, string | undefined>): string {
  const read = readEvaluationSettings(env);
  if (read.ok) throw new Error("the settings were taken");
  return read.error;
}

describe("the settings of the diagnosis evaluation, from the environment", () => {
  it("takes the settings of the provider check, a pause of ten seconds and every fault", () => {
    const settings = settingsOf(GOOD);
    expect(settings.provider).toBe("groq");
    expect(settings.apiKey.reveal()).toBe(KEY);
    expect(settings.model).toBe("a-model");
    expect(settings.price.inputMicrosPerMillionTokens).toBe(0);
    expect(settings.pauseMs).toBe(DEFAULT_PAUSE_MS);
    expect(DEFAULT_PAUSE_MS).toBe(10_000);
    expect(settings.incidents).toEqual([]);
    expect(settings.fileCharacters).toBeNull();
  });

  it("takes a number of characters for the files that are chosen, from one to what an investigation takes, and empty is every file", () => {
    const most = CHOOSE_LIMITS.maxCharacters;
    expect(
      settingsOf({ ...GOOD, CODEMUGS_EVALUATION_FILE_CHARACTERS: "12000" }).fileCharacters,
    ).toBe(12_000);
    expect(settingsOf({ ...GOOD, CODEMUGS_EVALUATION_FILE_CHARACTERS: "1" }).fileCharacters).toBe(
      1,
    );
    expect(
      settingsOf({ ...GOOD, CODEMUGS_EVALUATION_FILE_CHARACTERS: String(most) }).fileCharacters,
    ).toBe(most);
    expect(
      settingsOf({ ...GOOD, CODEMUGS_EVALUATION_FILE_CHARACTERS: "" }).fileCharacters,
    ).toBeNull();
    for (const bad of [
      "0",
      String(most + 1),
      "-5",
      "1.5",
      "12k",
      " 5",
      "1e4",
      "9999999999",
      "00x",
    ]) {
      expect(errorOf({ ...GOOD, CODEMUGS_EVALUATION_FILE_CHARACTERS: bad }), bad).toBe(
        `CODEMUGS_EVALUATION_FILE_CHARACTERS is not a whole number from 1 to ${String(most)}`,
      );
    }
    expect(errorOf({ ...GOOD, CODEMUGS_EVALUATION_FILE_CHARACTERS: KEY })).not.toContain(KEY);
  });

  it("takes a pause in whole seconds, up to two minutes, and nothing else", () => {
    expect(settingsOf({ ...GOOD, CODEMUGS_EVALUATION_PAUSE_SECONDS: "0" }).pauseMs).toBe(0);
    expect(settingsOf({ ...GOOD, CODEMUGS_EVALUATION_PAUSE_SECONDS: "7" }).pauseMs).toBe(7_000);
    expect(settingsOf({ ...GOOD, CODEMUGS_EVALUATION_PAUSE_SECONDS: "120" }).pauseMs).toBe(120_000);
    // Empty is the default, as it is when a workflow input is left empty.
    expect(settingsOf({ ...GOOD, CODEMUGS_EVALUATION_PAUSE_SECONDS: "" }).pauseMs).toBe(10_000);
    for (const bad of [
      "121",
      "601",
      "1000",
      "99999999999999999999999",
      "-1",
      "1.5",
      "ten",
      "5s",
      " 5",
      "1e2",
    ]) {
      expect(errorOf({ ...GOOD, CODEMUGS_EVALUATION_PAUSE_SECONDS: bad }), bad).toBe(
        "CODEMUGS_EVALUATION_PAUSE_SECONDS is not a whole number of seconds up to 120",
      );
    }
  });

  it("takes the faults to run as ids separated by commas, ignoring spaces and empty places", () => {
    expect(
      settingsOf({ ...GOOD, CODEMUGS_EVALUATION_INCIDENTS: " a-fault , another-fault,,  " })
        .incidents,
    ).toEqual(["a-fault", "another-fault"]);
    expect(settingsOf({ ...GOOD, CODEMUGS_EVALUATION_INCIDENTS: "" }).incidents).toEqual([]);
  });

  it("refuses what the provider check refuses, in its own words", () => {
    expect(errorOf({})).toBe("CODEMUGS_MODEL_PROVIDER is not set");
    expect(errorOf({ ...GOOD, CODEMUGS_MODEL_NAME: "" })).toBe("CODEMUGS_MODEL_NAME is not set");
  });

  it("names a variable and never a value, so that a key put in the wrong place is not printed", () => {
    const messages = [
      errorOf({ ...GOOD, CODEMUGS_EVALUATION_PAUSE_SECONDS: KEY }),
      errorOf({ ...GOOD, CODEMUGS_MODEL_INPUT_MICROS_PER_MILLION: KEY }),
    ];
    for (const message of messages) expect(message).not.toContain(KEY);
  });
});
