import { randomBytes } from "node:crypto";
import { ModelError, type CallContext, type ModelGateway } from "@codemugs/model-gateway";
import { investigate, type Checks } from "@codemugs/root-cause-analysis";
import type { DiagnosisCase, SelectionStats, Variant } from "./diagnosis-cases.js";
import { OUTCOMES, scoreDiagnosis, scoreNotAsked, type Outcome } from "./diagnosis-score.js";

export interface CaseResult {
  readonly incidentId: string;
  readonly variant: Variant;
  readonly outcome: Outcome;
  readonly right: boolean;
  /** What choosing the files did, or `null` where every file was shown. */
  readonly selection: SelectionStats | null;
  /** The file of the top hypothesis, if there is one. It is a path in the demo shop. */
  readonly topFile: string | null;
  readonly topConfidence: number | null;
  readonly hypotheses: number;
  /** What the check threw away. `null` for a case that failed. */
  readonly checks: Checks | null;
  /** The gateway's code, for a case that failed. */
  readonly failure: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMicros: number;
}

export interface VariantSummary {
  readonly cases: number;
  readonly right: number;
  readonly outcomes: Readonly<Record<Outcome, number>>;
}

export interface DiagnosisReport {
  readonly results: readonly CaseResult[];
  readonly summary: Readonly<Record<Variant, VariantSummary>>;
  readonly totals: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly costMicros: number;
    readonly hypothesesProposed: number;
    readonly hypothesesDropped: number;
    readonly quotesNotFound: number;
  };
}

export interface RunOptions {
  readonly gateway: Pick<ModelGateway, "call">;
  readonly context: CallContext;
  readonly cases: readonly DiagnosisCase[];
  /** Called after each case, so that a long run can be followed. */
  readonly onResult?: (result: CaseResult) => void;
  /**
   * Tells this run from another. It is in each case's task id, because a task's budget is counted over
   * all time (ADR 0042) and a later run for the same organisation must not start with an earlier
   * one's spending. Eight lower-case hexadecimal characters; one is made if none is given.
   */
  readonly runId?: string;
  /**
   * How long to wait between one case and the next, in milliseconds, so that a free tier's limit on the
   * requests in a minute is not what the run measures. Not before the first request or after the last, and
   * not for a case that asks no model. Default 0.
   */
  readonly pauseMs?: number;
  /** Waits. Only a test changes this. */
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

/**
 * The longest pause between two cases that is accepted: two minutes, which outlasts any limit on requests
 * in a minute and keeps a run of ten cases (each of which may take two minutes) inside the workflow's hour.
 */
export const MAX_PAUSE_MS = 120_000;

const RUN_ID = /^[0-9a-f]{8}$/;

/** `dx-<run>-<number of the case>-<incident>-<variant>`: at most 58 characters, and different for every case of a run. */
export function taskIdOf(
  runId: string,
  index: number,
  incidentId: string,
  variant: Variant,
): string {
  return `dx-${runId}-${index}-${incidentId.slice(0, 32)}-${variant}`;
}

function emptyOutcomes(): Record<Outcome, number> {
  return Object.fromEntries(OUTCOMES.map((outcome) => [outcome, 0])) as Record<Outcome, number>;
}

/**
 * Asks about each case, one after the other (a free tier has a rate limit), and grades the answers.
 * A call that fails is a result and not a stop: the run goes on and the report says how many failed
 * and why. A case that the investigation will not take is a mistake in the harness, and is thrown.
 */
export async function runDiagnosisEvaluation(options: RunOptions): Promise<DiagnosisReport> {
  const runId = options.runId ?? randomBytes(4).toString("hex");
  if (!RUN_ID.test(runId)) throw new RangeError("a run id is eight hexadecimal characters");
  const pauseMs = options.pauseMs ?? 0;
  if (!Number.isSafeInteger(pauseMs) || pauseMs < 0 || pauseMs > MAX_PAUSE_MS) {
    throw new RangeError(`a pause is a whole number of milliseconds, at most ${MAX_PAUSE_MS}`);
  }
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const results: CaseResult[] = [];
  /** How many cases have asked a model. A pause is between one request and the next, and a case that asks none has no need of one. */
  let asked = 0;
  for (const [index, item] of options.cases.entries()) {
    let result: CaseResult;
    if (item.selection !== null && item.input.files.length === 0) {
      // Nothing was chosen to show, so there is nothing to ask a model about: the answer is the platform's.
      result = {
        incidentId: item.incidentId,
        variant: item.variant,
        ...scoreNotAsked(item.variant),
        selection: item.selection,
        topFile: null,
        topConfidence: null,
        hypotheses: 0,
        checks: null,
        failure: null,
        provider: null,
        model: null,
        inputTokens: 0,
        outputTokens: 0,
        costMicros: 0,
      };
    } else {
      if (asked > 0 && pauseMs > 0) await sleep(pauseMs);
      asked += 1;
      const context = {
        ...options.context,
        taskId: taskIdOf(runId, index, item.incidentId, item.variant),
      };
      try {
        const diagnosis = await investigate(options.gateway, context, item.input);
        const score = scoreDiagnosis(item.variant, item.culprits, diagnosis);
        const top = diagnosis.hypotheses[0];
        result = {
          incidentId: item.incidentId,
          variant: item.variant,
          ...score,
          selection: item.selection,
          topFile: top?.file ?? null,
          topConfidence: top?.confidence ?? null,
          hypotheses: diagnosis.hypotheses.length,
          checks: diagnosis.checks,
          failure: null,
          provider: diagnosis.usage.provider,
          model: diagnosis.usage.model,
          inputTokens: diagnosis.usage.inputTokens,
          outputTokens: diagnosis.usage.outputTokens,
          costMicros: diagnosis.usage.costMicros,
        };
      } catch (error) {
        if (!(error instanceof ModelError)) throw error;
        // A call that failed may still have been billed (an answer that was cut short, refused or not
        // valid), and the gateway keeps what each attempt used. A failure that cost nothing says zero.
        const last = error.attempts.at(-1);
        result = {
          incidentId: item.incidentId,
          variant: item.variant,
          outcome: "failed",
          right: false,
          selection: item.selection,
          topFile: null,
          topConfidence: null,
          hypotheses: 0,
          checks: null,
          failure: error.code,
          provider: last?.provider ?? null,
          model: last?.model ?? null,
          inputTokens: error.attempts.reduce((sum, one) => sum + (one.usage?.inputTokens ?? 0), 0),
          outputTokens: error.attempts.reduce(
            (sum, one) => sum + (one.usage?.outputTokens ?? 0),
            0,
          ),
          costMicros: error.costMicros,
        };
      }
    }
    results.push(result);
    options.onResult?.(result);
  }
  return summarise(results);
}

export function summarise(results: readonly CaseResult[]): DiagnosisReport {
  const summary = {} as Record<Variant, VariantSummary>;
  for (const variant of ["full", "withheld"] as const) {
    const own = results.filter((result) => result.variant === variant);
    const outcomes = emptyOutcomes();
    for (const result of own) outcomes[result.outcome] += 1;
    summary[variant] = {
      cases: own.length,
      right: own.filter((result) => result.right).length,
      outcomes,
    };
  }
  const sum = (pick: (result: CaseResult) => number): number =>
    results.reduce((total, result) => total + pick(result), 0);
  return {
    results,
    summary,
    totals: {
      inputTokens: sum((result) => result.inputTokens),
      outputTokens: sum((result) => result.outputTokens),
      costMicros: sum((result) => result.costMicros),
      hypothesesProposed: sum((result) => result.checks?.proposed ?? 0),
      hypothesesDropped: sum(
        (result) => (result.checks?.unknownFile ?? 0) + (result.checks?.unsupported ?? 0),
      ),
      quotesNotFound: sum((result) => result.checks?.quotesNotFound ?? 0),
    },
  };
}

function dollars(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(4)}`;
}

/** How the choice of files went, over the cases that had one. `null` where every file was shown. */
function selectionLine(results: readonly CaseResult[]): string | null {
  const chosen = results.flatMap((result) => (result.selection === null ? [] : [result.selection]));
  if (chosen.length === 0) return null;
  const sum = (pick: (stats: SelectionStats) => number): number =>
    chosen.reduce((total, stats) => total + pick(stats), 0);
  const full = chosen.filter((stats) => stats.culpritsKept !== null);
  const kept = full.filter((stats) => stats.culpritsKept === true).length;
  const notAsked = results.filter((result) => result.outcome === "not_asked").length;
  return `files: ${sum((s) => s.chosen)} of ${sum((s) => s.offered)} shown, ${sum((s) => s.chosenCharacters)} of ${sum((s) => s.offeredCharacters)} characters; the fault's file was among them in ${kept} of ${full.length} full cases; ${notAsked} cases not asked`;
}

/**
 * A report to read, in plain text. It holds ids, paths in the demo shop, outcomes and counts, and none of what
 * a model wrote: no explanation, no quote.
 */
export function formatReport(report: DiagnosisReport): string {
  const rows = report.results.map((result) =>
    [
      result.incidentId,
      result.variant,
      result.outcome + (result.failure === null ? "" : ` (${result.failure})`),
      result.right ? "right" : "wrong",
      result.topFile ?? "-",
      result.topConfidence === null ? "-" : result.topConfidence.toFixed(2),
    ].join(" | "),
  );
  const { full, withheld } = report.summary;
  const files = selectionLine(report.results);
  return [
    "incident | variant | outcome | | top file | confidence",
    ...rows,
    "",
    `full: ${full.right} of ${full.cases} located in a file the fault edits`,
    `withheld: ${withheld.right} of ${withheld.cases} correctly called insufficient evidence`,
    ...(files === null ? [] : [files]),
    `hypotheses: ${report.totals.hypothesesProposed} proposed, ${report.totals.hypothesesDropped} dropped by the check; ${report.totals.quotesNotFound} quotes not found`,
    `tokens: ${report.totals.inputTokens} in, ${report.totals.outputTokens} out; cost ${dollars(report.totals.costMicros)}`,
  ].join("\n");
}
