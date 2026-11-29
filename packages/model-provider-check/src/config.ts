import { Secret } from "@codemugs/configuration";
import type { ProviderPrice } from "@codemugs/model-gateway";
import type { ReasoningEffort, StructuredOutput } from "@codemugs/model-provider-openai-compatible";
import { isLiveProviderKind, LIVE_PROVIDERS, type LiveProviderKind } from "./providers.js";

/**
 * What the check is told, from the environment of the step that runs it. The key, the provider and the
 * model are required; nothing is guessed. A message names a variable and never a value, because a value
 * can be the key.
 */

export interface Settings {
  readonly provider: LiveProviderKind;
  readonly apiKey: Secret;
  readonly model: string;
  readonly price: ProviderPrice;
  readonly capMicros: number;
  readonly structuredOutput?: StructuredOutput;
  readonly reasoningEffort?: ReasoningEffort;
}

export type SettingsResult =
  | { readonly ok: true; readonly settings: Settings }
  | { readonly ok: false; readonly error: string };

type Environment = Readonly<Record<string, string | undefined>>;

// Upper bounds for a model that is paid for, so that what a step is reserved for under the cap is more than it
// can cost. A free tier costs nothing and its price is said as 0.
const PAID_PRICE: ProviderPrice = {
  inputMicrosPerMillionTokens: 15_000_000,
  outputMicrosPerMillionTokens: 75_000_000,
};
const FREE_PRICE: ProviderPrice = {
  inputMicrosPerMillionTokens: 0,
  outputMicrosPerMillionTokens: 0,
};

const EFFORTS: readonly ReasoningEffort[] = ["none", "minimal", "low", "medium", "high"];

function whole(env: Environment, name: string, fallback: number): number | undefined {
  const text = env[name];
  if (text === undefined || text === "") return fallback;
  if (!/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

export function readSettings(env: Environment): SettingsResult {
  const fail = (error: string): SettingsResult => ({ ok: false, error });

  const provider = env["CODEMUGS_MODEL_PROVIDER"];
  if (provider === undefined || provider === "") return fail("CODEMUGS_MODEL_PROVIDER is not set");
  if (!isLiveProviderKind(provider)) {
    return fail(`CODEMUGS_MODEL_PROVIDER is not one of ${LIVE_PROVIDERS.join(", ")}`);
  }
  const key = env["CODEMUGS_MODEL_API_KEY"];
  if (key === undefined || key === "") return fail("CODEMUGS_MODEL_API_KEY is not set");
  const model = env["CODEMUGS_MODEL_NAME"];
  if (model === undefined || model === "") return fail("CODEMUGS_MODEL_NAME is not set");

  const fallback = provider === "anthropic" ? PAID_PRICE : FREE_PRICE;
  const input = whole(
    env,
    "CODEMUGS_MODEL_INPUT_MICROS_PER_MILLION",
    fallback.inputMicrosPerMillionTokens,
  );
  if (input === undefined)
    return fail("CODEMUGS_MODEL_INPUT_MICROS_PER_MILLION is not a whole number");
  const output = whole(
    env,
    "CODEMUGS_MODEL_OUTPUT_MICROS_PER_MILLION",
    fallback.outputMicrosPerMillionTokens,
  );
  if (output === undefined)
    return fail("CODEMUGS_MODEL_OUTPUT_MICROS_PER_MILLION is not a whole number");
  const capMicros = whole(env, "CODEMUGS_MODEL_CHECK_CAP_MICROS", 200_000);
  if (capMicros === undefined) return fail("CODEMUGS_MODEL_CHECK_CAP_MICROS is not a whole number");

  const mode = env["CODEMUGS_MODEL_STRUCTURED_OUTPUT"];
  let structuredOutput: StructuredOutput | undefined;
  if (mode !== undefined && mode !== "") {
    if (mode !== "json_object" && mode !== "json_schema") {
      return fail("CODEMUGS_MODEL_STRUCTURED_OUTPUT is not json_object or json_schema");
    }
    if (provider === "anthropic") {
      return fail("CODEMUGS_MODEL_STRUCTURED_OUTPUT is only for groq and gemini");
    }
    structuredOutput = mode;
  }

  const effort = env["CODEMUGS_MODEL_REASONING_EFFORT"];
  let reasoningEffort: ReasoningEffort | undefined;
  if (effort !== undefined && effort !== "") {
    if (!EFFORTS.includes(effort as ReasoningEffort)) {
      return fail(`CODEMUGS_MODEL_REASONING_EFFORT is not one of ${EFFORTS.join(", ")}`);
    }
    if (provider === "anthropic") {
      return fail("CODEMUGS_MODEL_REASONING_EFFORT is only for groq and gemini");
    }
    reasoningEffort = effort as ReasoningEffort;
  }

  return {
    ok: true,
    settings: {
      provider,
      apiKey: new Secret(key),
      model,
      price: { inputMicrosPerMillionTokens: input, outputMicrosPerMillionTokens: output },
      capMicros,
      ...(structuredOutput === undefined ? {} : { structuredOutput }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    },
  };
}
