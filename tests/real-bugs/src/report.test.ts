import { PROPOSAL_LIMITS } from "@codemugs/change-proposal";
import { describe, expect, it } from "vitest";
import { escapeCommandData, failure, formatSummary, notice } from "./report.js";
import { parseBug, type Bug } from "./rows.js";
import { summarise } from "./summarise.js";
import { diffOf, rowOf } from "./test-fixtures.js";

function bugOf(parts: Record<string, unknown>): Bug {
  const parsed = parseBug(rowOf(parts));
  if (!parsed.ok) throw new Error("not usable");
  return parsed.bug;
}

const bugs = [
  bugOf({ instance_id: "secret-id-1", repo: "o/a", patch: diffOf([{ path: "src/a.ts" }]) }),
  bugOf({ instance_id: "secret-id-2", repo: "o/a", patch: diffOf([{ path: "src/b.js" }]) }),
  bugOf({ instance_id: "secret-id-3", repo: "o/b", patch: diffOf([{ path: "main.go" }]) }),
  bugOf({
    instance_id: "secret-id-4",
    repo: "o/c",
    patch: diffOf([{ path: "x.ts" }, { path: "y.ts" }]),
    FAIL_TO_PASS: [],
  }),
];

describe("the report of a run", () => {
  const text = formatSummary(summarise(bugs, [["repo"]]), "mit", {
    "o/a": "MIT",
    "o/c": "none",
  });
  const lines = text.split("\n");

  it("says what the dataset is and what it says about its licence", () => {
    expect(lines[0]).toBe(
      "Real bugs: the shape of SWE-bench Multilingual (the dataset says: licence mit)",
    );
  });

  it("says how many rows were read and how many could be used", () => {
    expect(lines[1]).toBe("read 5 rows: 4 usable, 1 not, 0 with a field that the source cut short");
    expect(lines[2]).toBe("fields that made rows unusable: repo 1");
  });

  it("gives the languages, the most first", () => {
    expect(lines[3]).toBe(
      "usable rows by the language of the fix: TypeScript 2, Go 1, JavaScript 1",
    );
  });

  it("lists each repository of the scope with its licence, and says when it did not ask", () => {
    expect(text).toContain("JavaScript or TypeScript: 3 rows in 2 repositories");
    expect(text).toContain("  o/a: 2 rows, licence MIT");
    expect(text).toContain("  o/c: 1 rows, licence none");
    const unasked = formatSummary(summarise(bugs), "mit", {});
    expect(unasked).toContain("  o/a: 2 rows, licence not asked");
  });

  it("says how the fixes measure up against what a proposal may be today, with the numbers of the limits", () => {
    expect(text).toContain(
      `at most ${PROPOSAL_LIMITS.maxEdits} hunks, ${PROPOSAL_LIMITS.maxEditSideCharacters} characters a side, ${PROPOSAL_LIMITS.maxEditCharacters} in all; a rough measure): 3 of 3`,
    );
    expect(text).toContain("the fix is in one file: 2 of 3");
    expect(text).toContain("both: 2 of 3");
    expect(text).toContain("rows with none: 1");
  });

  it("leaves out the line about unusable fields when every row was usable", () => {
    const clean = formatSummary(summarise(bugs), "mit", {});
    expect(clean).not.toContain("fields that made rows unusable");
  });

  it("says that there are no dates when there are none", () => {
    expect(formatSummary(summarise([]), "unknown", {})).toContain(
      "created - to -; 0 distinct versions",
    );
  });

  it("repeats nothing that a row said", () => {
    for (const word of [
      "secret-id",
      "PROBLEM TEXT",
      "TEST PATCH TEXT",
      "a test that",
      "src/a.ts",
      "diff --git",
      "aaaaaaaa",
    ]) {
      expect(text).not.toContain(word);
    }
  });
});

describe("a command for the workflow", () => {
  it.each([
    ["a percent sign", "50%", "50%25"],
    ["a line break", "a\nb", "a%0Ab"],
    ["a carriage return", "a\r\nb", "a%0D%0Ab"],
    ["what already looks like an escape", "%0A", "%250A"],
    ["nothing to escape", "plain words", "plain words"],
  ])("writes %s so that it reads back as it was", (_name, from, to) => {
    expect(escapeCommandData(from)).toBe(to);
  });

  it("is one line, whatever the text", () => {
    const line = notice("Real bugs", "first\nsecond\n::error::injected");
    expect(line).toBe("::notice title=Real bugs::first%0Asecond%0A::error::injected");
    expect(line.split("\n")).toHaveLength(1);
    expect(failure("Real bugs", "a\nb")).toBe("::error title=Real bugs::a%0Ab");
  });
});
