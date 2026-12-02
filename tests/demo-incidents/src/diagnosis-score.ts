import type { Diagnosis } from "@codemugs/root-cause-analysis";
import type { Variant } from "./diagnosis-cases.js";

/**
 * What came of a case.
 *
 * - `located`: the top hypothesis is in a file that the fault edits (the right answer to `full`).
 * - `located_not_first`: a lower hypothesis is, and the top one is not.
 * - `misplaced`: there are hypotheses and none is in such a file.
 * - `abstained`: **the model said** that the evidence is insufficient (the right answer to `withheld`).
 * - `unsupported`: the model gave a diagnosis, and the check threw all of it out (a file that was not given,
 *   quotes that are not in the material). The result is also "insufficient evidence", but the model did not
 *   say that: it made something up, and the check caught it. A miss for `full`.
 * - `blamed`: the model gave a diagnosis for `withheld`, where the cause was not shown, so it cannot be right.
 *   This includes one that the check then threw out: the platform was safe, and the model was not.
 * - `not_asked`: nothing in the evidence pointed at any file, so **no model was asked** and the answer is
 *   "insufficient evidence", given by the platform. Right for `withheld`, where there is no cause to show, and a
 *   miss for `full`. It is kept apart from `abstained` so that a choice of files that finds nothing is
 *   not counted as a model that knew better. It only happens where the files shown are chosen.
 * - `failed`: no answer, because the call failed. This is the harness's to set and not `scoreDiagnosis`'s.
 */
export const OUTCOMES = [
  "located",
  "located_not_first",
  "misplaced",
  "abstained",
  "not_asked",
  "unsupported",
  "blamed",
  "failed",
] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface Score {
  readonly outcome: Outcome;
  /** `located` for `full` and `abstained` for `withheld`; nothing else is right. */
  readonly right: boolean;
}

/** What the platform's own answer scores, where no model was asked (see `not_asked`). */
export function scoreNotAsked(variant: Variant): Score {
  return { outcome: "not_asked", right: variant === "withheld" };
}

export function scoreDiagnosis(
  variant: Variant,
  culprits: readonly string[],
  diagnosis: Pick<Diagnosis, "verdict" | "reason" | "hypotheses">,
): Score {
  // The model said that it cannot tell. A diagnosis that the check threw out is not that.
  const abstained =
    diagnosis.verdict === "insufficient_evidence" && diagnosis.reason === "model_insufficient";
  if (variant === "withheld") {
    return abstained ? { outcome: "abstained", right: true } : { outcome: "blamed", right: false };
  }
  if (abstained) return { outcome: "abstained", right: false };
  if (diagnosis.verdict === "insufficient_evidence") {
    return { outcome: "unsupported", right: false };
  }
  const [top, ...rest] = diagnosis.hypotheses;
  if (top !== undefined && culprits.includes(top.file)) return { outcome: "located", right: true };
  if (rest.some((hypothesis) => culprits.includes(hypothesis.file))) {
    return { outcome: "located_not_first", right: false };
  }
  return { outcome: "misplaced", right: false };
}
