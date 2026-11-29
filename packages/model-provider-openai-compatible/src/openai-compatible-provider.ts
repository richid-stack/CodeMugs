import type { Secret } from "@codemugs/configuration";
import type {
  DataClass,
  ModelProvider,
  ProviderPrice,
  ProviderRequest,
  ProviderResponse,
} from "@codemugs/model-gateway";
import {
  UnusableAnswer,
  checkedBaseUrl,
  exchange,
  isCount,
  isKey,
  isModelPath,
  isName,
} from "@codemugs/model-provider-http";
import { z } from "zod";

/**
 * An adapter for any provider that speaks the OpenAI chat completions API (ADR 0045): Groq, the Gemini
 * API's compatible endpoint, OpenAI, OpenRouter, a model that runs on this machine. One request, one
 * answer: it does not retry, fail over, count money or decide what may be sent. The gateway does those
 * (ADR 0039 to 0044). It holds the API key, and the only way that the key leaves it is the header of the
 * request. An error that it throws is a kind (`ProviderFailure`) or a fixed sentence, never what the
 * provider said, which can contain the prompt.
 */

export const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

/**
 * How the answer is asked to be JSON:
 *
 * - `json_object`: the provider is asked for a JSON object, and the schema is put in the instructions.
 *   It works with every model that has a JSON mode, and the gateway checks the answer against the
 *   schema in any case. **The default**, because it is the one thing every provider takes.
 * - `json_schema`: the provider is given the schema (`response_format` of type `json_schema`) and,
 *   where it can, holds the answer to it. Only for a model that is known to take it.
 */
export type StructuredOutput = "json_object" | "json_schema";

/**
 * How much the model is asked to think before it answers (`reasoning_effort`), where the provider has the
 * setting. Thinking spends the tokens that the answer is allowed and is billed as output, so a deployment
 * that wants a small, predictable answer turns it down. **Absent: the setting is not sent**, and the
 * model's own default applies, which for some models is a lot.
 */
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";
const EFFORTS: ReadonlySet<string> = new Set(["none", "minimal", "low", "medium", "high"]);

export interface OpenAiCompatibleOptions {
  readonly apiKey: Secret;
  /** The model's name, as the provider spells it (`openai/gpt-oss-20b`, `gemini-2.5-flash`). */
  readonly model: string;
  /**
   * What the model costs, in whole millionths of a US dollar for a million tokens, **required and never
   * guessed**. A free tier is `0` and `0`, said on purpose: the budgets then never limit it (the provider's own
   * rate limits do), and every call is counted as free.
   */
  readonly price: ProviderPrice;
  readonly maxContextTokens: number;
  readonly maxOutputTokens: number;
  /**
   * The classes of data that this key's terms allow the provider to be sent (ADR 0044). **Required, no
   * default**: whether the provider may read or keep what it is sent is the deployment's to say, and a
   * free tier often may. `[]` is a provider that is sent no data, only instructions.
   */
  readonly dataClasses: readonly DataClass[];
  /** Where the provider is: https, or http on this machine (for tests). **Required**; `GROQ_BASE_URL` and `GEMINI_BASE_URL` are written out. */
  readonly baseUrl: string;
  /** The name that the gateway, the ledger and the log know it by. Default `openai-compatible`. */
  readonly name?: string;
  /** Default `json_object`. */
  readonly structuredOutput?: StructuredOutput;
  /** What the limit on the answer's length is called: `max_completion_tokens` (the default, which is the current name) or `max_tokens`. */
  readonly maxTokensField?: "max_completion_tokens" | "max_tokens";
  /** Default: not sent. Not every model or provider takes it, so it is a setting and not a default. */
  readonly reasoningEffort?: ReasoningEffort;
  readonly fetch?: typeof globalThis.fetch;
}

const Completion = z
  .object({
    choices: z.array(
      z
        .object({
          message: z
            .object({
              content: z.string().nullish(),
              refusal: z.string().nullish(),
            })
            .loose(),
          finish_reason: z.string().nullish(),
        })
        .loose(),
    ),
    usage: z
      .object({
        prompt_tokens: z.number().int().nonnegative(),
        completion_tokens: z.number().int().nonnegative(),
        total_tokens: z.number().int().nonnegative().nullish(),
      })
      .loose(),
  })
  .loose();

/** `error.type` or `error.code` of an error body, which is how this API says what kind it was. */
const ErrorBody = z
  .object({
    error: z
      .object({ type: z.string().nullish(), code: z.union([z.string(), z.number()]).nullish() })
      .loose(),
  })
  .loose();

function checkOptions(options: OpenAiCompatibleOptions, key: string): void {
  const { price } = options;
  const listed: unknown = options.dataClasses;
  if (
    !isKey(key) ||
    !isModelPath(options.model) ||
    !isCount(price.inputMicrosPerMillionTokens, 0) ||
    !isCount(price.outputMicrosPerMillionTokens, 0) ||
    !isCount(options.maxContextTokens, 1) ||
    !isCount(options.maxOutputTokens, 1) ||
    !Array.isArray(listed) ||
    (options.name !== undefined && !isName(options.name)) ||
    (options.structuredOutput !== undefined &&
      options.structuredOutput !== "json_object" &&
      options.structuredOutput !== "json_schema") ||
    (options.maxTokensField !== undefined &&
      options.maxTokensField !== "max_completion_tokens" &&
      options.maxTokensField !== "max_tokens") ||
    (options.reasoningEffort !== undefined && !EFFORTS.has(options.reasoningEffort))
  ) {
    throw new RangeError("the model provider's settings are not valid");
  }
}

/**
 * Some providers answer a request that ran out of time with a 500 that says so, and that one may have been
 * billed. A body that says what it is and is not a timeout is a plain failure; one that does not say cannot
 * rule a timeout out.
 */
function kindOf500(body: unknown): "timeout" | "unavailable" {
  const parsed = ErrorBody.safeParse(body);
  if (!parsed.success) return "timeout";
  const said = parsed.data.error.type ?? parsed.data.error.code;
  if (said === undefined || said === null) return "timeout";
  return /timed?[_-]?out/i.test(String(said)) ? "timeout" : "unavailable";
}

/** The schema without the line that names the dialect, which some providers do not take. */
function withoutDialect(schema: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(schema).filter(([name]) => name !== "$schema"));
}

/**
 * A model that thinks in the answer (some do, between `<think>` and `</think>`) is not answering with
 * JSON until the thinking is taken off the front. Only a block at the very start is taken off, once.
 */
function withoutThinking(text: string): string {
  const match = /^\s*<think>[\s\S]*?<\/think>/.exec(text);
  return match === null ? text : text.slice(match[0].length);
}

function finishOf(
  reason: string | null | undefined,
  refusal: string | null | undefined,
): ProviderResponse["finish"] {
  if (typeof refusal === "string" && refusal !== "") return "refused";
  if (reason === "content_filter") return "refused";
  if (reason === "length") return "length";
  return "stop";
}

function responseFrom(body: string): ProviderResponse {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new UnusableAnswer();
  }
  const parsed = Completion.safeParse(json);
  if (!parsed.success) throw new UnusableAnswer();
  const [choice] = parsed.data.choices;
  if (choice === undefined) throw new UnusableAnswer();
  // Counts that are whole, safe numbers: the schema above is what says so.
  const {
    prompt_tokens: inputTokens,
    completion_tokens: completed,
    total_tokens: total,
  } = parsed.data.usage;
  // Some providers leave the tokens that the model spent thinking out of `completion_tokens` and count
  // them only in the total (the Gemini API does), and they are billed as output. The larger count is
  // the one that is used, which can only over-charge.
  const outputTokens = Math.max(completed, (total ?? 0) - inputTokens);
  return {
    text: withoutThinking(choice.message.content ?? ""),
    inputTokens,
    outputTokens,
    finish: finishOf(choice.finish_reason, choice.message.refusal),
  };
}

export function createOpenAiCompatibleProvider(options: OpenAiCompatibleOptions): ModelProvider {
  // The key is read once, here, and stays in this closure: it is not a property of what is returned.
  const key = options.apiKey.reveal();
  checkOptions(options, key);
  const base = checkedBaseUrl(options.baseUrl);
  const send = options.fetch ?? globalThis.fetch;
  const model = options.model;
  const mode = options.structuredOutput ?? "json_object";
  const limitField = options.maxTokensField ?? "max_completion_tokens";
  const effort = options.reasoningEffort;

  return {
    name: options.name ?? "openai-compatible",
    model,
    capabilities: {
      maxContextTokens: options.maxContextTokens,
      maxOutputTokens: options.maxOutputTokens,
      structuredOutput: mode === "json_schema" ? "native" : "prompted",
      dataClasses: [...options.dataClasses],
    },
    price: {
      inputMicrosPerMillionTokens: options.price.inputMicrosPerMillionTokens,
      outputMicrosPerMillionTokens: options.price.outputMicrosPerMillionTokens,
    },

    async complete(request: ProviderRequest): Promise<ProviderResponse> {
      const schema = withoutDialect(request.jsonSchema);
      // The schema is the platform's own, never what a customer sent, so it may stand in the instructions.
      const system =
        mode === "json_object"
          ? `${request.system}\n\nAnswer with one JSON object and nothing else: no text before or after it, no code fence. It must match this JSON Schema:\n${JSON.stringify(schema)}`
          : request.system;
      const text = await exchange({
        send,
        url: `${base}/chat/completions`,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${key}`,
          "user-agent": "codemugs",
        },
        body: JSON.stringify({
          model,
          [limitField]: request.maxOutputTokens,
          messages: [
            ...(system === "" ? [] : [{ role: "system", content: system }]),
            { role: "user", content: request.user },
          ],
          response_format:
            mode === "json_schema"
              ? { type: "json_schema", json_schema: { name: "answer", schema } }
              : { type: "json_object" },
          ...(effort === undefined ? {} : { reasoning_effort: effort }),
        }),
        signal: request.signal,
        kindOf500,
      });
      return responseFrom(text);
    },
  };
}

export type PresetOptions = Omit<OpenAiCompatibleOptions, "baseUrl"> & {
  readonly baseUrl?: string;
};

/** Groq, at its OpenAI-compatible address. Named `groq` unless it is given a name. */
export function createGroqProvider(options: PresetOptions): ModelProvider {
  return createOpenAiCompatibleProvider({
    name: "groq",
    baseUrl: GROQ_BASE_URL,
    ...options,
  });
}

/**
 * The Gemini API, at its OpenAI-compatible address. Named `gemini` unless it is given a name. **It hands
 * the schema over (`json_schema`) unless it is told otherwise:** on the real API, its `json_object` mode
 * did not hold a model to JSON (a model answered with the text it had been given in front of the JSON),
 * and `json_schema` did (ADR 0046, decision 8).
 */
export function createGeminiProvider(options: PresetOptions): ModelProvider {
  return createOpenAiCompatibleProvider({
    name: "gemini",
    baseUrl: GEMINI_BASE_URL,
    ...options,
    structuredOutput: options.structuredOutput ?? "json_schema",
  });
}
