import type { Secret } from "@codemugs/configuration";
import type { DataClass, ModelProvider, ProviderPrice } from "@codemugs/model-gateway";
import { createAnthropicProvider } from "@codemugs/model-provider-anthropic";
import {
  createGeminiProvider,
  createGroqProvider,
  type ReasoningEffort,
  type StructuredOutput,
} from "@codemugs/model-provider-openai-compatible";

/** The providers that the check knows how to reach. Adding one is a line here and a settings case in `config.ts`. */
export const LIVE_PROVIDERS = ["anthropic", "groq", "gemini"] as const;
export type LiveProviderKind = (typeof LIVE_PROVIDERS)[number];

export function isLiveProviderKind(text: unknown): text is LiveProviderKind {
  return typeof text === "string" && (LIVE_PROVIDERS as readonly string[]).includes(text);
}

export interface LiveProviderSettings {
  readonly apiKey: Secret;
  readonly model: string;
  readonly price: ProviderPrice;
  /** Only for the OpenAI-compatible providers. Default: the adapter's own, `json_object`. */
  readonly structuredOutput?: StructuredOutput | undefined;
  /** Only for the OpenAI-compatible providers. Default: not sent, and the model's own default applies. */
  readonly reasoningEffort?: ReasoningEffort | undefined;
  /** Where the API is. Only a test changes this. */
  readonly baseUrl?: string | undefined;
  /**
   * The classes of data that the provider is declared to be allowed (ADR 0044). **Default: none** for Groq and
   * Gemini (`[]`, a provider that is sent no data) and not declared for Anthropic. Only a run that sends
   * nothing but the platform's own synthetic data says more (ADR 0051).
   */
  readonly dataClasses?: readonly DataClass[] | undefined;
  /** The most that the provider may be asked to answer with. Default 1,000, which is enough for the check. */
  readonly maxOutputTokens?: number | undefined;
  /** The most that the provider may be sent. Default 200,000 for Anthropic and 100,000 for the others. */
  readonly maxContextTokens?: number | undefined;
  readonly fetch: typeof globalThis.fetch;
}

/**
 * The provider as the check sends to it. A free tier is given **no data classes** (`[]`) unless it is
 * told otherwise: the check sends the platform's own synthetic text and nothing else, and the gateway
 * would refuse anything more (ADR 0044).
 */
export function makeLiveProvider(
  kind: LiveProviderKind,
  settings: LiveProviderSettings,
): ModelProvider {
  const { apiKey, model, price, baseUrl, fetch } = settings;
  const where = baseUrl === undefined ? {} : { baseUrl };
  if (kind === "anthropic") {
    return createAnthropicProvider({
      apiKey,
      model,
      price,
      maxContextTokens: settings.maxContextTokens ?? 200_000,
      maxOutputTokens: settings.maxOutputTokens ?? 1_000,
      ...(settings.dataClasses === undefined ? {} : { dataClasses: settings.dataClasses }),
      ...where,
      fetch,
    });
  }
  const common = {
    apiKey,
    model,
    price,
    maxContextTokens: settings.maxContextTokens ?? 100_000,
    maxOutputTokens: settings.maxOutputTokens ?? 1_000,
    dataClasses: settings.dataClasses ?? [],
    ...(settings.structuredOutput === undefined
      ? {}
      : { structuredOutput: settings.structuredOutput }),
    ...(settings.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: settings.reasoningEffort }),
    ...where,
    fetch,
  };
  return kind === "groq" ? createGroqProvider(common) : createGeminiProvider(common);
}
