import {
  createMemoryBudget,
  createModelGateway,
  GATEWAY_LIMITS,
  permitClasses,
  type DataClass,
} from "@codemugs/model-gateway";
import { makeLiveProvider, type Settings } from "@codemugs/model-provider-check";
import { loadIncidents } from "./catalogue.js";
import { buildCases } from "./diagnosis-cases.js";
import {
  formatReport,
  runDiagnosisEvaluation,
  type CaseResult,
  type DiagnosisReport,
} from "./diagnosis-run.js";

/**
 * The diagnosis evaluation, run by hand against the real API of one provider (ADR 0051). It sends the
 * demo shop and nothing else: the cases are built from the labelled faults of this package
 * (`buildCases(loadIncidents())`), and there is no setting, argument or file through which anything
 * of a customer's, or anything else, could be put in front of the provider. That is the reason that a
 * free tier may be declared to take the three classes of data that a diagnosis sends: what it is sent is
 * the platform's own synthetic text, which is also in this repository for anyone to read.
 *
 * It prints, for each case, the incident, the variant, the outcome and the tokens, and then the
 * report. It never prints the key, and never what a model wrote. When the provider refuses a request
 * it prints the status and what the provider said, with the key taken out, on one line and cut, because that is how
 * a limit or a mistake in a request is found, and the text sent is the demo shop's.
 */

/** The classes of data that a diagnosis sends: the finding, what a customer said, and source. */
export const EVALUATION_CLASSES: readonly DataClass[] = [
  "source_code",
  "telemetry",
  "customer_communications",
];

/** The organisation of the run: a made-up one, which no customer has. */
const ORGANISATION = "00000000-0000-4000-8000-0000000000d1";

/** How much of a provider's refusal is printed. */
const REFUSAL_CHARACTERS = 400;

export interface LiveDiagnosisOptions extends Settings {
  /** Which faults to run, by id. Default: all of them. An id that does not exist is an error. */
  readonly incidents?: readonly string[];
  /** If set, the files of each case are chosen for its evidence, with at most this many characters (ADR 0052). Default: every file is shown. */
  readonly fileCharacters?: number | null;
  /** Where the API is. Only a test changes this. */
  readonly baseUrl?: string;
  /** Waited between one case and the next, so that a limit on the requests in a minute is not what is measured. Default 0. */
  readonly pauseMs?: number;
  readonly fetch?: typeof globalThis.fetch;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly out: (line: string) => void;
}

export interface LiveDiagnosisResult {
  readonly report: DiagnosisReport;
  /** Whether any case was answered. A run in which none was is not a measurement, whatever the reason. */
  readonly answered: boolean;
}

export class UnknownIncident extends Error {
  constructor() {
    super("the incidents to run name one that does not exist");
    this.name = "UnknownIncident";
  }
}

function line(index: number, total: number, result: CaseResult, seconds: number): string {
  const outcome = result.outcome + (result.failure === null ? "" : ` (${result.failure})`);
  return `${String(index)}/${String(total)} ${result.incidentId} ${result.variant}: ${outcome}, ${String(result.inputTokens)} in ${String(result.outputTokens)} out, ${seconds.toFixed(1)}s`;
}

export async function runLiveDiagnosis(
  options: LiveDiagnosisOptions,
): Promise<LiveDiagnosisResult> {
  const { out } = options;
  const key = options.apiKey.reveal();
  const all = await loadIncidents();
  const wanted = options.incidents ?? [];
  if (wanted.some((id) => !all.some((incident) => incident.id === id))) {
    throw new UnknownIncident();
  }
  const chosen = wanted.length === 0 ? all : all.filter((incident) => wanted.includes(incident.id));
  const fileCharacters = options.fileCharacters ?? null;
  const cases = await buildCases(
    chosen,
    fileCharacters === null ? {} : { fileBudget: { maxCharacters: fileCharacters } },
  );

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
  const gateway = createModelGateway({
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

  const pauseMs = options.pauseMs ?? 0;
  out(
    `diagnosis evaluation: ${options.provider}, model ${options.model}, ${String(cases.length)} cases from ${String(chosen.length)} faults, pause ${String(pauseMs / 1000)}s, ${fileCharacters === null ? "every file shown" : `files chosen, at most ${String(fileCharacters)} characters`}`,
  );
  let done = 0;
  let started = Date.now();
  const report = await runDiagnosisEvaluation({
    gateway,
    context: { organisationId: ORGANISATION },
    cases,
    pauseMs,
    // The time of a case is the time of the call, and not of the pause before it.
    sleep: async (milliseconds) => {
      await (options.sleep ?? ((ms: number) => new Promise<void>((end) => setTimeout(end, ms))))(
        milliseconds,
      );
      started = Date.now();
    },
    onResult: (result) => {
      done += 1;
      out(line(done, cases.length, result, (Date.now() - started) / 1000));
      started = Date.now();
    },
  });
  out("");
  out(formatReport(report));
  return { report, answered: report.results.some((result) => result.outcome !== "failed") };
}
