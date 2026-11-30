import { describe, expect, it } from "vitest";
import { InvestigationError, type InvestigationErrorCode } from "./errors.js";
import { INVESTIGATION_LIMITS, prepareInput, type InvestigationInput } from "./input.js";
import { INPUT } from "./test-fixtures.js";

function refused(input: InvestigationInput): InvestigationErrorCode | undefined {
  try {
    prepareInput(input);
    return undefined;
  } catch (error) {
    if (error instanceof InvestigationError) return error.code;
    throw error;
  }
}

const file = (path: string, content = "x") => ({ path, content });
const L = INVESTIGATION_LIMITS;

describe("prepareInput", () => {
  it("takes a good input, and keeps the text that it will send", () => {
    const prepared = prepareInput(INPUT);
    expect(prepared.findingText).toContain('"detector": "duplicate-orders"');
    expect(prepared.reportText).toBe(INPUT.report);
    expect([...prepared.files.keys()]).toEqual(["src/orders.ts", "src/pricing.ts"]);
  });

  it("needs a file, and not more than it takes", () => {
    expect(refused({ ...INPUT, files: [] })).toBe("no_files");
    const many = Array.from({ length: L.maxFiles + 1 }, (_, index) => file(`f${index}.ts`));
    expect(refused({ ...INPUT, files: many })).toBe("too_many_files");
    expect(refused({ ...INPUT, files: many.slice(0, L.maxFiles) })).toBeUndefined();
  });

  it.each([
    ["an empty path", ""],
    ["an absolute path", "/etc/passwd"],
    ["a parent", "../x.ts"],
    ["a parent in the middle", "src/../x.ts"],
    ["a current directory", "./x.ts"],
    ["an empty name", "src//x.ts"],
    ["a trailing slash", "src/"],
    ["a backslash", "src\\x.ts"],
    ["a space", "src/my file.ts"],
    ["a newline", "src/x\n.ts"],
    ["a quote", 'src/x".ts'],
    ["the name of the finding", "finding"],
    ["the name of the report", "report"],
    ["a path that is too long", `${"a/".repeat(L.maxPathCharacters)}x.ts`],
  ])("refuses %s as a path", (_name, path) => {
    expect(refused({ ...INPUT, files: [file(path)] })).toBe("invalid_path");
  });

  it("takes a path of the longest length and not a longer one", () => {
    const path = (length: number) => `${"a".repeat(length - 3)}.ts`;
    expect(refused({ ...INPUT, files: [file(path(L.maxPathCharacters))] })).toBeUndefined();
    expect(refused({ ...INPUT, files: [file(path(L.maxPathCharacters + 1))] })).toBe(
      "invalid_path",
    );
  });

  it("takes a path with the characters that real ones have", () => {
    expect(
      refused({ ...INPUT, files: [file("packages/@scope/a-b_c.d+e/~x.test.ts")] }),
    ).toBeUndefined();
  });

  it("refuses a path that is not text", () => {
    expect(refused({ ...INPUT, files: [{ path: 5 as unknown as string, content: "x" }] })).toBe(
      "invalid_path",
    );
    expect(
      refused({ ...INPUT, files: [{ path: undefined as unknown as string, content: "x" }] }),
    ).toBe("invalid_path");
  });

  it("refuses a file that is not text", () => {
    expect(refused({ ...INPUT, files: [{ path: "a.ts", content: 5 as unknown as string }] })).toBe(
      "invalid_path",
    );
  });

  it("refuses a path given twice", () => {
    expect(refused({ ...INPUT, files: [file("a.ts"), file("a.ts", "y")] })).toBe("duplicate_path");
  });

  it("refuses a file that is too large, and sources that are together", () => {
    expect(refused({ ...INPUT, files: [file("a.ts", "x".repeat(L.maxFileCharacters + 1))] })).toBe(
      "file_too_large",
    );
    expect(
      refused({ ...INPUT, files: [file("a.ts", "x".repeat(L.maxFileCharacters))] }),
    ).toBeUndefined();
    const together = Array.from({ length: 5 }, (_, index) =>
      file(`f${index}.ts`, "x".repeat(L.maxFileCharacters)),
    );
    expect(refused({ ...INPUT, files: together })).toBe("too_much_source");
    expect(refused({ ...INPUT, files: together.slice(0, 4) })).toBeUndefined();
  });

  it("refuses a finding that cannot be written as JSON, or that is not named by a detector", () => {
    const cycle: Record<string, unknown> = {};
    cycle["self"] = cycle;
    expect(refused({ ...INPUT, finding: { detector: "d", details: cycle } })).toBe(
      "invalid_finding",
    );
    expect(refused({ ...INPUT, finding: { detector: "d", details: { n: 10n } } })).toBe(
      "invalid_finding",
    );
    for (const detector of ["", "Duplicate", "a b", "a\nb", "-a", "x".repeat(65)]) {
      expect(refused({ ...INPUT, finding: { detector, details: {} } })).toBe("invalid_finding");
    }
    expect(
      refused({ ...INPUT, finding: { detector: undefined as unknown as string, details: {} } }),
    ).toBe("invalid_finding");
  });

  it("takes a finding of the largest size and not a larger one", () => {
    const sized = (length: number) => {
      const empty = { detector: "d", details: { text: "" } };
      const base = JSON.stringify(empty, null, 2).length;
      return { detector: "d", details: { text: "x".repeat(length - base) } };
    };
    expect(refused({ ...INPUT, finding: sized(L.maxFindingCharacters) })).toBeUndefined();
    expect(refused({ ...INPUT, finding: sized(L.maxFindingCharacters + 1) })).toBe(
      "finding_too_large",
    );
  });

  it("refuses a finding that is too large", () => {
    expect(
      refused({
        ...INPUT,
        finding: { detector: "d", details: { text: "x".repeat(L.maxFindingCharacters) } },
      }),
    ).toBe("finding_too_large");
  });

  it("refuses a message that is empty, not text, or too large", () => {
    expect(refused({ ...INPUT, report: "" })).toBe("invalid_report");
    expect(refused({ ...INPUT, report: "  \n " })).toBe("invalid_report");
    expect(refused({ ...INPUT, report: 5 as unknown as string })).toBe("invalid_report");
    expect(refused({ ...INPUT, report: "x".repeat(L.maxReportCharacters + 1) })).toBe(
      "report_too_large",
    );
    expect(refused({ ...INPUT, report: "x".repeat(L.maxReportCharacters) })).toBeUndefined();
  });

  it("says nothing of the input in an error", () => {
    const secretish = "hunter2-should-not-appear";
    try {
      prepareInput({ ...INPUT, files: [file(`../${secretish}`)] });
      expect.unreachable();
    } catch (error) {
      expect(String((error as Error).message)).not.toContain(secretish);
    }
  });
});
