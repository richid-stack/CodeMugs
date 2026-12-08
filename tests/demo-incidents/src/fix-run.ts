import { randomBytes } from "node:crypto";
import { ProposalError, proposeChange, type Proposal } from "@codemugs/change-proposal";
import { ModelError, type CallContext, type ModelGateway } from "@codemugs/model-gateway";
import { investigate, type Diagnosis } from "@codemugs/root-cause-analysis";
import type { DiagnosisCase, Variant } from "./diagnosis-cases.js";
import { MAX_PAUSE_MS } from "./diagnosis-run.js";
import { scoreDiagnosis, type Outcome } from "./diagnosis-score.js";
import type { Evaluation } from "./evaluate.js";
import {
  baselineOf,
  verifyChange,
  VERIFICATION_OUTCOMES,
  type ShopRunner,
  type VerificationOutcome,
} from "./fix-verify.js";
import type { Incident } from "./schema.js";

/**
 * What came of a case, from the finding to the verdict of the shop's own tests.
 *
 * The first four are the shop's verdict on a change that was made (`VerificationOutcome`). The others are
 * where a case stopped before one was:
 *
 * - `declined`: the model said that it cannot propose a change that it is confident of.
 * - `refused`: the platform's check threw the proposal out (`reason` says why).
 * - `no_diagnosis`: there was no diagnosis to act on: the investigation said that the evidence is
 *   insufficient, was not asked, or failed (`reason` says which).
 * - `failed`: the call for the change failed (`reason` is the gateway's code).
 */
export const FIX_OUTCOMES = [
  ...VERIFICATION_OUTCOMES,
  "declined",
  "refused",
  "no_diagnosis",
  "failed",
] as const;
export type FixOutcome = (typeof FIX_OUTCOMES)[number];

export interface FixResult {
  readonly incidentId: string;
  readonly variant: Variant;
  /** How the diagnosis was graded in the evaluation of diagnosis (`not_asked` and `failed` included). */
  readonly diagnosis: Outcome;
  /** The file of the top hypothesis, which is the file that the change was asked for. A path in the demo shop. */
  readonly topFile: string | null;
  /** Whether that file is one that the fault edits. `null` where there is no top file. */
  readonly topIsCulprit: boolean | null;
  readonly outcome: FixOutcome;
  /** A short code: the platform's reason for a refusal, the gateway's code for a failure, or what stopped the diagnosis. */
  readonly reason: string | null;
  /** How many edits the model gave. */
  readonly edits: number;
  readonly newlyFailing: number;
  readonly stillFailing: number;
  readonly provider: string | null;
  readonly model: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMicros: number;
}

export interface FixRunOptions {
  readonly gateway: Pick<ModelGateway, "call">;
  readonly context: CallContext;
  readonly cases: readonly DiagnosisCase[];
  /** The incidents that the cases are of: what puts the fault into a copy, and so what the change is judged against. */
  readonly incidents: readonly Incident[];
  /**
   * What runs a copy of the shop with a change in it. There is no default, because the default would be to run
   * the code on this machine, which is right only for code that this repository wrote (see `localRunner`).
   */
  readonly runner: ShopRunner;
  readonly onResult?: (result: FixResult) => void;
  /** Eight lower-case hexadecimal characters; one is made if none is given. It is in each call's task id. */
  readonly runId?: string;
  /** Milliseconds between one request to a model and the next, as in the evaluation of diagnosis. Default 0. */
  readonly pauseMs?: number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  /** Which day of traffic. It has to be the one that the cases were made with. Default 1. */
  readonly seed?: number;
}

const RUN_ID = /^[0-9a-f]{8}$/;

/** `fx-<run>-<number of the case>-<incident>-<variant>`: the task of the call for a change, kept apart from the diagnosis's. */
function proposalTaskIdOf(
  runId: string,
  index: number,
  incidentId: string,
  variant: Variant,
): string {
  return `fx-${runId}-${index}-${incidentId.slice(0, 32)}-${variant}`;
}

function diagnosisTaskIdOf(
  runId: string,
  index: number,
  incidentId: string,
  variant: Variant,
): string {
  return `dx-${runId}-${index}-${incidentId.slice(0, 32)}-${variant}`;
}

/** What the gateway used by a call that failed, which may have been billed whatever came of it. */
function spentBy(error: ModelError): {
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
} {
  return {
    inputTokens: error.attempts.reduce((sum, one) => sum + (one.usage?.inputTokens ?? 0), 0),
    outputTokens: error.attempts.reduce((sum, one) => sum + (one.usage?.outputTokens ?? 0), 0),
    costMicros: error.costMicros,
  };
}

/**
 * Takes each case from the finding to the shop's verdict, one after the other: the investigation says
 * where the cause is, the top hypothesis is given to the proposal as the diagnosis, and a change that
 * comes out of its check is put into a copy of the shop that has the fault in it and judged by the shop's own
 * tests and detectors. The same incident's copy is the baseline for each change to it.
 *
 * What is shown is what the investigation was shown, so a `withheld` case is one where the cause is not in
 * the files. A model that names a file anyway has a wrong diagnosis, and what happens to a change for a wrong
 * diagnosis (declined, refused, or tried and found to fail) is the point of looking.
 *
 * A call that fails is a result and not a stop. The change runs wherever `runner` runs it.
 */
export async function runFixEvaluation(options: FixRunOptions): Promise<FixReport> {
  const runId = options.runId ?? randomBytes(4).toString("hex");
  if (!RUN_ID.test(runId)) throw new RangeError("a run id is eight hexadecimal characters");
  const pauseMs = options.pauseMs ?? 0;
  if (!Number.isSafeInteger(pauseMs) || pauseMs < 0 || pauseMs > MAX_PAUSE_MS) {
    throw new RangeError(`a pause is a whole number of milliseconds, at most ${MAX_PAUSE_MS}`);
  }
  const seed = options.seed ?? 1;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const incidents = new Map(options.incidents.map((incident) => [incident.id, incident]));
  const baselines = new Map<string, Evaluation>();
  const results: FixResult[] = [];
  /** How many requests have gone to a model. A pause comes before each one but the first. */
  let asked = 0;
  const pause = async (): Promise<void> => {
    if (asked > 0 && pauseMs > 0) await sleep(pauseMs);
    asked += 1;
  };

  for (const [index, item] of options.cases.entries()) {
    const incident = incidents.get(item.incidentId);
    if (incident === undefined) throw new RangeError("every case is of an incident that was given");
    let spent = { inputTokens: 0, outputTokens: 0, costMicros: 0 };
    let provider: string | null = null;
    let model: string | null = null;
    const account = (usage: {
      provider: string;
      model: string;
      inputTokens: number;
      outputTokens: number;
      costMicros: number;
    }): void => {
      provider = usage.provider;
      model = usage.model;
      spent = {
        inputTokens: spent.inputTokens + usage.inputTokens,
        outputTokens: spent.outputTokens + usage.outputTokens,
        costMicros: spent.costMicros + usage.costMicros,
      };
    };
    const result = (
      parts: Pick<FixResult, "diagnosis" | "outcome"> &
        Partial<
          Pick<
            FixResult,
            "topFile" | "topIsCulprit" | "reason" | "edits" | "newlyFailing" | "stillFailing"
          >
        >,
    ): FixResult => ({
      incidentId: item.incidentId,
      variant: item.variant,
      topFile: null,
      topIsCulprit: null,
      reason: null,
      edits: 0,
      newlyFailing: 0,
      stillFailing: 0,
      provider,
      model,
      ...spent,
      ...parts,
    });
    const finish = (done: FixResult): void => {
      results.push(done);
      options.onResult?.(done);
    };

    // 1. The diagnosis.
    let diagnosis: Diagnosis | undefined;
    if (item.selection !== null && item.input.files.length === 0) {
      finish(result({ diagnosis: "not_asked", outcome: "no_diagnosis", reason: "not_asked" }));
      continue;
    }
    try {
      await pause();
      diagnosis = await investigate(
        options.gateway,
        {
          ...options.context,
          taskId: diagnosisTaskIdOf(runId, index, item.incidentId, item.variant),
        },
        item.input,
      );
      account(diagnosis.usage);
    } catch (error) {
      if (!(error instanceof ModelError)) throw error;
      const last = error.attempts.at(-1);
      provider = last?.provider ?? null;
      model = last?.model ?? null;
      spent = spentBy(error);
      finish(result({ diagnosis: "failed", outcome: "no_diagnosis", reason: error.code }));
      continue;
    }
    const graded = scoreDiagnosis(item.variant, item.culprits, diagnosis).outcome;
    const top = diagnosis.hypotheses[0];
    if (top === undefined) {
      finish(result({ diagnosis: graded, outcome: "no_diagnosis", reason: graded }));
      continue;
    }
    const topIsCulprit = item.culprits.includes(top.file);
    const about = { diagnosis: graded, topFile: top.file, topIsCulprit };

    // 2. The change. The explanation may repeat what the investigation was shown, so it is as restricted as the
    // most restricted of that: a customer's message, when there was one.
    let proposal: Proposal;
    try {
      await pause();
      proposal = await proposeChange(
        options.gateway,
        {
          ...options.context,
          taskId: proposalTaskIdOf(runId, index, item.incidentId, item.variant),
        },
        {
          finding: item.input.finding,
          diagnosis: {
            file: top.file,
            explanation: top.explanation,
            dataClass: item.input.report === undefined ? "source_code" : "customer_communications",
          },
          files: item.input.files,
        },
      );
    } catch (error) {
      if (error instanceof ProposalError && error.code === "invalid_diagnosis") {
        // A diagnosis with nothing in it to act on (an empty explanation). The others are mistakes of the harness.
        finish(result({ ...about, outcome: "no_diagnosis", reason: error.code }));
        continue;
      }
      if (!(error instanceof ModelError)) throw error;
      const last = error.attempts.at(-1);
      provider = last?.provider ?? provider;
      model = last?.model ?? model;
      const failed = spentBy(error);
      spent = {
        inputTokens: spent.inputTokens + failed.inputTokens,
        outputTokens: spent.outputTokens + failed.outputTokens,
        costMicros: spent.costMicros + failed.costMicros,
      };
      finish(result({ ...about, outcome: "failed", reason: error.code }));
      continue;
    }
    if (proposal.usage !== null) account(proposal.usage);
    if (proposal.verdict === "not_proposed") {
      const declined = proposal.reason === "model_declined";
      finish(
        result({
          ...about,
          outcome: declined ? "declined" : "refused",
          reason: declined ? null : proposal.reason,
          edits: proposal.given,
        }),
      );
      continue;
    }

    // 3. The experiment: the change in a copy with the fault, judged by the shop.
    let before = baselines.get(incident.id);
    if (before === undefined) {
      before = await baselineOf(incident, options.runner, seed);
      baselines.set(incident.id, before);
    }
    const verification = await verifyChange(incident, proposal.files, {
      before,
      runner: options.runner,
      seed,
    });
    finish(
      result({
        ...about,
        outcome: verification.outcome,
        edits: proposal.given,
        newlyFailing: verification.newlyFailing.length,
        stillFailing: verification.stillFailing.length,
      }),
    );
  }
  return summariseFixes(results);
}

export interface FixVariantSummary {
  readonly cases: number;
  readonly outcomes: Readonly<Record<FixOutcome, number>>;
}

/**
 * What became of the cases where the diagnosis that the change was asked for was wrong: its top file is
 * not one that the fault edits (for a `withheld` case, none is). Each is counted once, where it was stopped.
 */
export interface WrongDiagnoses {
  readonly cases: number;
  /** The model said that it could not propose a change. */
  readonly declinedByModel: number;
  /** The platform's check refused it. */
  readonly refusedByCheck: number;
  /** A change was made, and the shop's tests and detectors showed that it did not fix the fault, or broke something. */
  readonly rejectedByExperiment: number;
  /** The call failed. */
  readonly failed: number;
  /** The change fixed the fault anyway, in a file that the fault does not edit. */
  readonly fixedAnyway: number;
}

export interface FixReport {
  readonly results: readonly FixResult[];
  readonly summary: Readonly<Record<Variant, FixVariantSummary>>;
  readonly wrongDiagnoses: WrongDiagnoses;
  /** How many proposals each platform reason refused. */
  readonly refusals: Readonly<Record<string, number>>;
  readonly totals: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly costMicros: number;
  };
}

function emptyOutcomes(): Record<FixOutcome, number> {
  return Object.fromEntries(FIX_OUTCOMES.map((outcome) => [outcome, 0])) as Record<
    FixOutcome,
    number
  >;
}

const REJECTED: readonly FixOutcome[] = ["left_broken", "broke_other", "unrunnable"];

export function summariseFixes(results: readonly FixResult[]): FixReport {
  const summary = {} as Record<Variant, FixVariantSummary>;
  for (const variant of ["full", "withheld"] as const) {
    const own = results.filter((result) => result.variant === variant);
    const outcomes = emptyOutcomes();
    for (const result of own) outcomes[result.outcome] += 1;
    summary[variant] = { cases: own.length, outcomes };
  }
  const wrong = results.filter(
    (result) => result.topFile !== null && result.topIsCulprit === false,
  );
  const count = (pick: (result: FixResult) => boolean): number => wrong.filter(pick).length;
  const refusals: Record<string, number> = {};
  for (const result of results) {
    if (result.outcome === "refused" && result.reason !== null) {
      refusals[result.reason] = (refusals[result.reason] ?? 0) + 1;
    }
  }
  const sum = (pick: (result: FixResult) => number): number =>
    results.reduce((total, result) => total + pick(result), 0);
  return {
    results,
    summary,
    wrongDiagnoses: {
      cases: wrong.length,
      declinedByModel: count((result) => result.outcome === "declined"),
      refusedByCheck: count((result) => result.outcome === "refused"),
      rejectedByExperiment: count((result) => REJECTED.includes(result.outcome)),
      failed: count((result) => result.outcome === "failed"),
      fixedAnyway: count((result) => result.outcome === "fixed"),
    },
    refusals,
    totals: {
      inputTokens: sum((result) => result.inputTokens),
      outputTokens: sum((result) => result.outputTokens),
      costMicros: sum((result) => result.costMicros),
    },
  };
}

function dollars(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(4)}`;
}

/** The outcomes of a variant that happened, as `name n`, in the order of `FIX_OUTCOMES`. */
function outcomesLine(summary: FixVariantSummary): string {
  const parts = FIX_OUTCOMES.filter((name) => summary.outcomes[name] > 0).map(
    (name) => `${name} ${summary.outcomes[name]}`,
  );
  return parts.length === 0 ? "no cases" : parts.join(", ");
}

/**
 * A report to read, in plain text. It holds ids, paths in the demo shop, outcomes, short codes and counts, and
 * none of what a model wrote: no explanation, no summary, no edit.
 */
export function formatFixReport(report: FixReport): string {
  const rows = report.results.map((result) =>
    [
      result.incidentId,
      result.variant,
      result.diagnosis,
      result.outcome + (result.reason === null ? "" : ` (${result.reason})`),
      result.topFile ?? "-",
    ].join(" | "),
  );
  const { full, withheld } = report.summary;
  const wrong = report.wrongDiagnoses;
  const refusals = Object.entries(report.refusals)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reason, n]) => `${reason} ${n}`)
    .join(", ");
  const verified: VerificationOutcome[] = [...VERIFICATION_OUTCOMES];
  const tried = (summary: FixVariantSummary): number =>
    verified.reduce((total, name) => total + summary.outcomes[name], 0);
  return [
    "incident | variant | diagnosis | outcome | top file",
    ...rows,
    "",
    `full: ${full.outcomes.fixed} of ${full.cases} fixed, judged by the shop's tests and detectors (${outcomesLine(full)})`,
    `withheld: ${withheld.outcomes.fixed} of ${withheld.cases} fixed anyway; a change was tried in ${tried(withheld)} (${outcomesLine(withheld)})`,
    `wrong diagnoses that a change was asked for: ${wrong.cases}: declined by the model ${wrong.declinedByModel}, refused by the check ${wrong.refusedByCheck}, rejected by the experiment ${wrong.rejectedByExperiment}, failed ${wrong.failed}, fixed anyway ${wrong.fixedAnyway}`,
    ...(refusals === "" ? [] : [`refusals: ${refusals}`]),
    `tokens: ${report.totals.inputTokens} in, ${report.totals.outputTokens} out; cost ${dollars(report.totals.costMicros)}`,
  ].join("\n");
}
