import { ModelError, type CallContext, type ModelGateway } from "@codemugs/model-gateway";
import { investigate, type Checks } from "@codemugs/root-cause-analysis";
import type { DiagnosisCase, Variant } from "./diagnosis-cases.js";
import { OUTCOMES, scoreDiagnosis, type Outcome } from "./diagnosis-score.js";

export interface CaseResult {
  readonly incidentId: string;
  readonly variant: Variant;
  readonly outcome: Outcome;
  readonly right: boolean;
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
  const results: CaseResult[] = [];
  for (const item of options.cases) {
    const context = { ...options.context, taskId: `diagnose-${item.incidentId}-${item.variant}` };
    let result: CaseResult;
    try {
      const diagnosis = await investigate(options.gateway, context, item.input);
      const score = scoreDiagnosis(item.variant, item.culprits, diagnosis);
      const top = diagnosis.hypotheses[0];
      result = {
        incidentId: item.incidentId,
        variant: item.variant,
        ...score,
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
      result = {
        incidentId: item.incidentId,
        variant: item.variant,
        outcome: "failed",
        right: false,
        topFile: null,
        topConfidence: null,
        hypotheses: 0,
        checks: null,
        failure: error.code,
        provider: null,
        model: null,
        inputTokens: 0,
        outputTokens: 0,
        costMicros: 0,
      };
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
  return [
    "incident | variant | outcome | | top file | confidence",
    ...rows,
    "",
    `full: ${full.right} of ${full.cases} located in a file the fault edits`,
    `withheld: ${withheld.right} of ${withheld.cases} correctly called insufficient evidence`,
    `hypotheses: ${report.totals.hypothesesProposed} proposed, ${report.totals.hypothesesDropped} dropped by the check; ${report.totals.quotesNotFound} quotes not found`,
    `tokens: ${report.totals.inputTokens} in, ${report.totals.outputTokens} out; cost ${dollars(report.totals.costMicros)}`,
  ].join("\n");
}
