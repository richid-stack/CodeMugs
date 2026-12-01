import type { Diagnosis } from "@codemugs/root-cause-analysis";
import type { Variant } from "./diagnosis-cases.js";

/**
 * What came of a case.
 *
 * - `located`: the top hypothesis is in a file that the fault edits (the right answer to `full`).
 * - `located_not_first`: a lower hypothesis is, and the top one is not.
 * - `misplaced`: there are hypotheses and none is in such a file.
 * - `abstained`: the evidence was called insufficient (the right answer to `withheld`).
 * - `blamed`: a diagnosis was given for `withheld`, where the cause was not shown, so it cannot be right.
 * - `failed`: no answer, because the call failed. This is the harness's to set and not `scoreDiagnosis`'s.
 */
export const OUTCOMES = [
  "located",
  "located_not_first",
  "misplaced",
  "abstained",
  "blamed",
  "failed",
] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface Score {
  readonly outcome: Outcome;
  /** `located` for `full` and `abstained` for `withheld`; nothing else is right. */
  readonly right: boolean;
}

export function scoreDiagnosis(
  variant: Variant,
  culprits: readonly string[],
  diagnosis: Pick<Diagnosis, "verdict" | "hypotheses">,
): Score {
  const abstained = diagnosis.verdict === "insufficient_evidence";
  if (variant === "withheld") {
    return abstained ? { outcome: "abstained", right: true } : { outcome: "blamed", right: false };
  }
  if (abstained) return { outcome: "abstained", right: false };
  const [top, ...rest] = diagnosis.hypotheses;
  if (top !== undefined && culprits.includes(top.file)) return { outcome: "located", right: true };
  if (rest.some((hypothesis) => culprits.includes(hypothesis.file))) {
    return { outcome: "located_not_first", right: false };
  }
  return { outcome: "misplaced", right: false };
}
