import { describe, expect, it } from "vitest";
import type { Answer } from "./answer.js";
import { checkAnswer, MIN_QUOTE_CHARACTERS } from "./check.js";
import { prepareInput } from "./input.js";
import { GOOD, INPUT } from "./test-fixtures.js";

const prepared = prepareInput(INPUT);
const hypothesis = (
  overrides: Partial<Answer["hypotheses"][number]> = {},
): Answer["hypotheses"][number] => ({
  file: "src/orders.ts",
  explanation: "e",
  confidence: 0.8,
  evidence: [{ source: "src/orders.ts", quote: "this.#byKey.get(request.idempotencyKey)" }],
  ...overrides,
});
const diagnosed = (...hypotheses: Answer["hypotheses"]): Answer => ({
  verdict: "diagnosed",
  hypotheses,
  missing: "",
});

describe("checkAnswer", () => {
  it("keeps a hypothesis whose quotes are in their sources", () => {
    const checked = checkAnswer(GOOD, prepared);
    expect(checked.verdict).toBe("diagnosed");
    expect(checked.hypotheses[0]?.evidence).toEqual(GOOD.hypotheses[0]?.evidence);
    expect(checked.checks).toEqual({
      proposed: 1,
      unknownFile: 0,
      unsupported: 0,
      quotesNotFound: 0,
    });
  });

  it("finds a quote that was copied with other spaces and lines", () => {
    const quote = "const key =\n      `${customerId}:${request.idempotencyKey}`;";
    const checked = checkAnswer(
      diagnosed(hypothesis({ evidence: [{ source: "src/orders.ts", quote }] })),
      prepared,
    );
    expect(checked.verdict).toBe("diagnosed");
  });

  it("does not find a quote that differs in case or in a character", () => {
    for (const quote of [
      "THIS.#BYKEY.GET(REQUEST.IDEMPOTENCYKEY)",
      "this.#byKey.get(request.idempotencyKe)",
      "this.#byKey.get(request .idempotencyKey)",
    ]) {
      const checked = checkAnswer(
        diagnosed(hypothesis({ evidence: [{ source: "src/orders.ts", quote }] })),
        prepared,
      );
      expect(checked.verdict).toBe("insufficient_evidence");
      expect(checked.checks.quotesNotFound).toBe(1);
    }
  });

  it("does not take a quote that is too short to show anything, counted without its spaces", () => {
    const quoted = (quote: string) =>
      checkAnswer(
        diagnosed(hypothesis({ evidence: [{ source: "src/orders.ts", quote }] })),
        prepared,
      ).verdict;
    // "this.#byKey" is in the file and has the least that counts; one character less does not.
    expect("this.#byKey".length).toBe(MIN_QUOTE_CHARACTERS + 1);
    expect(quoted("this.#byKey")).toBe("diagnosed");
    expect(quoted("this.#byKe".slice(0, MIN_QUOTE_CHARACTERS))).toBe("diagnosed");
    expect(quoted("this.#byKe".slice(0, MIN_QUOTE_CHARACTERS - 1))).toBe("insufficient_evidence");
    expect(quoted("   async cr   ")).toBe("insufficient_evidence");
    // Eleven characters with their spaces and nine without: what counts is the quote that is looked for.
    expect(quoted("const key =")).toBe("diagnosed");
    expect(quoted("\n  const key \n")).toBe("insufficient_evidence");
  });

  it("looks for a quote in the source that it names and in no other", () => {
    const checked = checkAnswer(
      diagnosed(
        hypothesis({ evidence: [{ source: "src/pricing.ts", quote: "this.#byKey.get(request" }] }),
      ),
      prepared,
    );
    expect(checked.verdict).toBe("insufficient_evidence");
  });

  it("finds the quotes of the finding and of the message", () => {
    const checked = checkAnswer(
      diagnosed(
        hypothesis({
          evidence: [
            { source: "finding", quote: '"customerId": "c-17"' },
            { source: "report", quote: "charged twice for the same mug" },
          ],
        }),
      ),
      prepared,
    );
    expect(checked.hypotheses[0]?.evidence).toHaveLength(2);
  });

  it("does not find a quote of a message when there was none", () => {
    const without = prepareInput({ finding: INPUT.finding, files: INPUT.files });
    const checked = checkAnswer(
      diagnosed(
        hypothesis({ evidence: [{ source: "report", quote: "charged twice for the same mug" }] }),
      ),
      without,
    );
    expect(checked.verdict).toBe("insufficient_evidence");
  });

  it("does not take a source that is none of the three, or a file that was not given", () => {
    for (const source of ["src/other.ts", "", "FINDING", "Report", "src/orders.ts/"]) {
      const checked = checkAnswer(
        diagnosed(hypothesis({ evidence: [{ source, quote: "this.#byKey.get(request" }] })),
        prepared,
      );
      expect(checked.verdict).toBe("insufficient_evidence");
    }
  });

  it("drops a hypothesis about a file that was not given, even with quotes that are true", () => {
    const checked = checkAnswer(diagnosed(hypothesis({ file: "src/other.ts" })), prepared);
    expect(checked).toMatchObject({
      verdict: "insufficient_evidence",
      reason: "no_supported_hypothesis",
      checks: { proposed: 1, unknownFile: 1, unsupported: 0, quotesNotFound: 0 },
    });
  });

  it("keeps the quotes that were found and lowers the confidence to their share", () => {
    const checked = checkAnswer(
      diagnosed(
        hypothesis({
          confidence: 0.9,
          evidence: [
            { source: "src/orders.ts", quote: "this.#byKey.get(request.idempotencyKey)" },
            { source: "src/orders.ts", quote: "a line that is not in the file" },
            { source: "finding", quote: "nothing like this in the finding" },
            { source: "report", quote: "charged twice for the same mug" },
          ],
        }),
      ),
      prepared,
    );
    expect(checked.hypotheses[0]?.evidence).toHaveLength(2);
    expect(checked.hypotheses[0]?.confidence).toBe(0.5);
    expect(checked.checks.quotesNotFound).toBe(2);
  });

  it("never raises a confidence", () => {
    const checked = checkAnswer(diagnosed(hypothesis({ confidence: 0.2 })), prepared);
    expect(checked.hypotheses[0]?.confidence).toBe(0.2);
  });

  it("ranks by confidence after the check, and keeps the model's order for equal ones", () => {
    const checked = checkAnswer(
      diagnosed(
        hypothesis({
          file: "src/pricing.ts",
          explanation: "first",
          confidence: 0.6,
          evidence: [{ source: "src/pricing.ts", quote: "export function total" }],
        }),
        hypothesis({
          explanation: "second",
          confidence: 0.95,
          evidence: [
            { source: "src/orders.ts", quote: "this.#byKey.get(request.idempotencyKey)" },
            { source: "src/orders.ts", quote: "this is not in the file at all" },
          ],
        }),
        hypothesis({ explanation: "third", confidence: 0.6 }),
      ),
      prepared,
    );
    expect(checked.hypotheses.map((item) => item.explanation)).toEqual([
      "first",
      "third",
      "second",
    ]);
    expect(checked.hypotheses.map((item) => item.confidence)).toEqual([0.6, 0.6, 0.5]);
  });

  it("keeps what is supported when another hypothesis is not", () => {
    const checked = checkAnswer(
      diagnosed(
        hypothesis({ file: "src/other.ts" }),
        hypothesis({ explanation: "kept" }),
        hypothesis({ evidence: [{ source: "src/orders.ts", quote: "not in the file anywhere" }] }),
      ),
      prepared,
    );
    expect(checked.verdict).toBe("diagnosed");
    expect(checked.hypotheses.map((item) => item.explanation)).toEqual(["kept"]);
    expect(checked.checks).toEqual({
      proposed: 3,
      unknownFile: 1,
      unsupported: 1,
      quotesNotFound: 1,
    });
  });

  it("is insufficient with no hypothesis at all, and says so with a reason", () => {
    expect(checkAnswer(diagnosed(), prepared)).toMatchObject({
      verdict: "insufficient_evidence",
      reason: "no_supported_hypothesis",
      hypotheses: [],
    });
  });

  it("takes the model at its word when it says the evidence is insufficient", () => {
    const checked = checkAnswer(
      { verdict: "insufficient_evidence", hypotheses: [hypothesis()], missing: "the stock code" },
      prepared,
    );
    expect(checked).toMatchObject({
      verdict: "insufficient_evidence",
      reason: "model_insufficient",
      hypotheses: [],
      missing: "the stock code",
      checks: { proposed: 1, unknownFile: 0, unsupported: 0, quotesNotFound: 0 },
    });
  });

  it("does not show what the model said was missing for a diagnosis", () => {
    const checked = checkAnswer({ ...diagnosed(hypothesis()), missing: "something" }, prepared);
    expect(checked.missing).toBe("");
  });
});
