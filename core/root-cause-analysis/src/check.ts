import type { Answer } from "./answer.js";
import type { PreparedInput } from "./input.js";

export interface Evidence {
  readonly source: string;
  readonly quote: string;
}

export interface Hypothesis {
  readonly file: string;
  readonly explanation: string;
  /** What the model said, or less: lowered by the share of its quotes that were found. */
  readonly confidence: number;
  /** Only the quotes that were found in the source that they name. */
  readonly evidence: readonly Evidence[];
}

export interface Checks {
  /** How many hypotheses the model gave. */
  readonly proposed: number;
  /** Dropped because the file is not one that was given. */
  readonly unknownFile: number;
  /** Dropped because none of its quotes was found. */
  readonly unsupported: number;
  /** Quotes that were not found, in hypotheses that were kept or dropped. */
  readonly quotesNotFound: number;
}

export interface CheckedAnswer {
  readonly verdict: "diagnosed" | "insufficient_evidence";
  /** Why there is no diagnosis: the model said so, or nothing it said could be checked. `null` when there is one. */
  readonly reason: "model_insufficient" | "no_supported_hypothesis" | null;
  readonly hypotheses: readonly Hypothesis[];
  readonly missing: string;
  readonly checks: Checks;
}

/** A quote shorter than this says too little to show anything. */
export const MIN_QUOTE_CHARACTERS = 10;

/** Whitespace is not part of what a quote says: a model copies code across lines and indentation. Case and everything else is. */
function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function sourceText(source: string, input: PreparedInput): string | undefined {
  if (source === "finding") return input.findingText;
  if (source === "report") return input.reportText;
  return input.files.get(source);
}

function found(evidence: Evidence, input: PreparedInput, cache: Map<string, string>): boolean {
  const quote = collapse(evidence.quote);
  if (quote.length < MIN_QUOTE_CHARACTERS) return false;
  const text = sourceText(evidence.source, input);
  if (text === undefined) return false;
  let collapsed = cache.get(evidence.source);
  if (collapsed === undefined) {
    collapsed = collapse(text);
    cache.set(evidence.source, collapsed);
  }
  return collapsed.includes(quote);
}

/**
 * Checks what the model said against what it was shown. A hypothesis stays if its file is one that was
 * given and at least one of its quotes is in the source that it names; it keeps only the quotes that
 * are, and its confidence is no more than the share of its quotes that were. If nothing stays, or the
 * model said the material was not enough, the answer is that the evidence is insufficient: a model
 * that guesses is not a diagnosis, and the platform does not turn one into one.
 */
export function checkAnswer(answer: Answer, input: PreparedInput): CheckedAnswer {
  const proposed = answer.hypotheses.length;
  if (answer.verdict === "insufficient_evidence") {
    // Whatever else it said, it said that it cannot say.
    return {
      verdict: "insufficient_evidence",
      reason: "model_insufficient",
      hypotheses: [],
      missing: answer.missing,
      checks: { proposed, unknownFile: 0, unsupported: 0, quotesNotFound: 0 },
    };
  }

  const cache = new Map<string, string>();
  let unknownFile = 0;
  let unsupported = 0;
  let quotesNotFound = 0;
  const kept: Hypothesis[] = [];
  for (const hypothesis of answer.hypotheses) {
    if (!input.files.has(hypothesis.file)) {
      unknownFile += 1;
      continue;
    }
    const evidence = hypothesis.evidence.filter((item) => found(item, input, cache));
    quotesNotFound += hypothesis.evidence.length - evidence.length;
    if (evidence.length === 0) {
      unsupported += 1;
      continue;
    }
    kept.push({
      file: hypothesis.file,
      explanation: hypothesis.explanation,
      confidence: Math.min(hypothesis.confidence, evidence.length / hypothesis.evidence.length),
      evidence,
    });
  }
  // Most likely first; equal ones stay in the order that the model gave them (the sort is stable).
  kept.sort((a, b) => b.confidence - a.confidence);

  const checks: Checks = { proposed, unknownFile, unsupported, quotesNotFound };
  if (kept.length === 0) {
    return {
      verdict: "insufficient_evidence",
      reason: "no_supported_hypothesis",
      hypotheses: [],
      missing: "",
      checks,
    };
  }
  return { verdict: "diagnosed", reason: null, hypotheses: kept, missing: "", checks };
}
