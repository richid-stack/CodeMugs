import {
  createMemoryBudget,
  createModelGateway,
  GATEWAY_LIMITS,
  permitClasses,
  type DataClass,
  type ModelGateway,
} from "@codemugs/model-gateway";
import { makeLiveProvider, type Settings } from "@codemugs/model-provider-check";

/**
 * The gateway of the evaluations that are run by hand against a provider's real API (ADR 0051, ADR 0057):
 * one provider, only the three classes of data that the demo shop's own text is made of, the cap of the
 * run, and one attempt for each call. Nothing in it comes from a customer, and what the provider refused is
 * said with the key taken out.
 */

/** The classes of data that a diagnosis, and a change that follows from it, send: the finding, what a customer said, and source. */
export const EVALUATION_CLASSES: readonly DataClass[] = [
  "source_code",
  "telemetry",
  "customer_communications",
];

/** The organisation of the run: a made-up one, which no customer has. */
export const EVALUATION_ORGANISATION = "00000000-0000-4000-8000-0000000000d1";

/** How much of a provider's refusal is printed. */
const REFUSAL_CHARACTERS = 400;

export interface EvaluationGatewayOptions extends Settings {
  /** Where the API is. Only a test changes this. */
  readonly baseUrl?: string | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly out: (line: string) => void;
}

export function createEvaluationGateway(
  options: EvaluationGatewayOptions,
): Pick<ModelGateway, "call"> {
  const { out } = options;
  const key = options.apiKey.reveal();

  /** The real fetch, which says what the provider said about a refusal and nothing about what it answered. */
  const send = options.fetch ?? globalThis.fetch;
  const watched: typeof globalThis.fetch = async (input, init) => {
    const response = await send(input, init);
    if (response.status >= 400) {
      try {
        // In this order: the key is taken out of the whole body, so that one that crosses the cut is not
        // left in part; then anything that could end the line or forge another is made a space, because
        // the provider wrote it; and only then is it cut.
        const text = (await response.clone().text())
          .split(key)
          .join("[key]")
          .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
          .slice(0, REFUSAL_CHARACTERS);
        out(`      the provider answered ${String(response.status)}: ${text}`);
      } catch {
        out(`      the provider answered ${String(response.status)}`);
      }
    }
    return response;
  };

  const provider = makeLiveProvider(options.provider, {
    apiKey: options.apiKey,
    model: options.model,
    price: options.price,
    structuredOutput: options.structuredOutput,
    reasoningEffort: options.reasoningEffort,
    baseUrl: options.baseUrl,
    // What a provider is declared to take, and the most that a diagnosis asks of it: see ADR 0051.
    dataClasses: EVALUATION_CLASSES,
    maxContextTokens: 100_000,
    maxOutputTokens: 8_000,
    fetch: watched,
  });
  return createModelGateway({
    providers: [provider],
    policy: permitClasses(EVALUATION_CLASSES),
    budget: createMemoryBudget({
      limits: () => ({ organisationMonthlyMicros: options.capMicros }),
    }),
    // One attempt for each case, and a provider that keeps failing is still asked for the next case:
    // what is measured is the model, and a case that is not asked is not measured.
    maxAttempts: 1,
    timeoutMs: 120_000,
    breaker: { failureThreshold: GATEWAY_LIMITS.maxFailureThreshold },
  });
}
