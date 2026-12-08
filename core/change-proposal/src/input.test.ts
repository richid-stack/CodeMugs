import { describe, expect, it } from "vitest";
import { ProposalError, type ProposalErrorCode } from "./errors.js";
import { PROPOSAL_LIMITS, prepareProposalInput, type ProposalInput } from "./input.js";
import { INPUT } from "./test-fixtures.js";

function refused(input: ProposalInput): ProposalErrorCode | undefined {
  try {
    prepareProposalInput(input);
    return undefined;
  } catch (error) {
    if (error instanceof ProposalError) return error.code;
    throw error;
  }
}

const file = (path: string, content = "x") => ({ path, content });

describe("prepareProposalInput", () => {
  it("takes a good input, and keeps the text that it will send", () => {
    const prepared = prepareProposalInput(INPUT);
    expect(prepared.findingText).toContain('"detector": "duplicate-orders"');
    expect([...prepared.files.keys()]).toEqual([
      "src/orders.ts",
      "src/pricing.ts",
      "src/orders.test.ts",
    ]);
    expect(prepared.diagnosedFile).toBe("src/orders.ts");
    expect(prepared.explanation).toBe(INPUT.diagnosis.explanation);
    expect(prepared.explanationClass).toBe("customer_communications");
    expect([...prepared.scope]).toEqual(["src/orders.ts"]);
  });

  describe("the finding and the files, as an investigation takes them", () => {
    it("needs a file, and not more than it takes", () => {
      expect(refused({ ...INPUT, files: [] })).toBe("no_files");
      const many = Array.from({ length: 21 }, (_, index) => file(`f${index}.ts`));
      expect(
        refused({ ...INPUT, diagnosis: { ...INPUT.diagnosis, file: "f0.ts" }, files: many }),
      ).toBe("too_many_files");
    });

    it.each<[ProposalErrorCode, ProposalInput]>([
      ["invalid_path", { ...INPUT, files: [file("../etc/passwd")] }],
      ["duplicate_path", { ...INPUT, files: [file("src/orders.ts"), file("src/orders.ts")] }],
      ["file_too_large", { ...INPUT, files: [file("src/orders.ts", "x".repeat(20_001))] }],
      [
        "too_much_source",
        {
          ...INPUT,
          files: Array.from({ length: 5 }, (_, index) =>
            file(index === 0 ? "src/orders.ts" : `src/f${index}.ts`, "x".repeat(16_001)),
          ),
        },
      ],
      ["invalid_finding", { ...INPUT, finding: { detector: "No Good", details: {} } }],
      [
        "finding_too_large",
        { ...INPUT, finding: { detector: "duplicate-orders", details: { a: "x".repeat(8_000) } } },
      ],
    ])("refuses with %s", (code, input) => {
      expect(refused(input)).toBe(code);
    });
  });

  describe("the diagnosis", () => {
    const diagnosis = (change: Partial<ProposalInput["diagnosis"]>) => ({
      ...INPUT,
      diagnosis: { ...INPUT.diagnosis, ...change },
    });

    it("must name a file that was shown", () => {
      expect(refused(diagnosis({ file: "src/nowhere.ts" }))).toBe("invalid_diagnosis");
      expect(refused(diagnosis({ file: "" }))).toBe("invalid_diagnosis");
    });

    it("must have something to say, and not more than an investigation gives", () => {
      expect(refused(diagnosis({ explanation: "" }))).toBe("invalid_diagnosis");
      expect(refused(diagnosis({ explanation: "  \n " }))).toBe("invalid_diagnosis");
      const longest = "x".repeat(PROPOSAL_LIMITS.maxExplanationCharacters);
      expect(refused(diagnosis({ explanation: longest }))).toBeUndefined();
      expect(refused(diagnosis({ explanation: `${longest}x` }))).toBe("invalid_diagnosis");
    });

    it("must say what class its explanation is, and a class that there is", () => {
      expect(refused(diagnosis({ dataClass: "gossip" as never }))).toBe("invalid_diagnosis");
      expect(refused(diagnosis({ dataClass: undefined }))).toBe("invalid_diagnosis");
      for (const dataClass of ["source_code", "telemetry", "customer_communications"] as const) {
        expect(refused(diagnosis({ dataClass }))).toBeUndefined();
      }
    });

    it("is not trusted to be an object, nor its parts to be strings", () => {
      expect(refused({ ...INPUT, diagnosis: undefined as never })).toBe("invalid_diagnosis");
      expect(refused({ ...INPUT, diagnosis: null as never })).toBe("invalid_diagnosis");
      expect(refused({ ...INPUT, diagnosis: "src/orders.ts" as never })).toBe("invalid_diagnosis");
      expect(refused(diagnosis({ file: 7 as never }))).toBe("invalid_diagnosis");
      expect(refused(diagnosis({ explanation: 7 as never }))).toBe("invalid_diagnosis");
    });

    it("may be about a file that no change touches: that is for the call to say, and not an input that is wrong", () => {
      expect(refused(diagnosis({ file: "src/orders.test.ts" }))).toBeUndefined();
    });
  });

  describe("the files that may also be changed", () => {
    it("are the diagnosed file and what the caller adds, if it was shown", () => {
      const prepared = prepareProposalInput({ ...INPUT, alsoChange: ["src/pricing.ts"] });
      expect([...prepared.scope].sort()).toEqual(["src/orders.ts", "src/pricing.ts"]);
    });

    it("count the diagnosed file once", () => {
      const prepared = prepareProposalInput({ ...INPUT, alsoChange: ["src/orders.ts"] });
      expect([...prepared.scope]).toEqual(["src/orders.ts"]);
    });

    it("may be none", () => {
      expect([...prepareProposalInput({ ...INPUT, alsoChange: [] }).scope]).toEqual([
        "src/orders.ts",
      ]);
    });

    it("must have been shown, since an edit can only be matched against what was", () => {
      expect(refused({ ...INPUT, alsoChange: ["src/other.ts"] })).toBe("invalid_scope");
    });

    it("may not hold a file that no change touches, whatever the caller says", () => {
      expect(refused({ ...INPUT, alsoChange: ["src/orders.test.ts"] })).toBe("invalid_scope");
    });

    it("must be a list of paths", () => {
      expect(refused({ ...INPUT, alsoChange: "src/pricing.ts" as never })).toBe("invalid_scope");
      expect(refused({ ...INPUT, alsoChange: {} as never })).toBe("invalid_scope");
      expect(refused({ ...INPUT, alsoChange: 7 as never })).toBe("invalid_scope");
      expect(refused({ ...INPUT, alsoChange: [7] as never })).toBe("invalid_scope");
      expect(refused({ ...INPUT, alsoChange: [null] as never })).toBe("invalid_scope");
    });
  });

  it("holds nothing of the input in an error", () => {
    const hostile = "src/SECRET-nowhere.ts";
    try {
      prepareProposalInput({ ...INPUT, diagnosis: { ...INPUT.diagnosis, file: hostile } });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ProposalError);
      expect(String((error as Error).message)).not.toContain("SECRET");
      expect(JSON.stringify(error)).not.toContain("SECRET");
    }
  });
});
