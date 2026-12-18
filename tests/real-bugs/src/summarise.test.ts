import { PROPOSAL_LIMITS } from "@codemugs/change-proposal";
import { describe, expect, it } from "vitest";
import { parseBug, type Bug } from "./rows.js";
import {
  filesOf,
  hunksOf,
  languageOfPatch,
  languageOfPath,
  spreadOf,
  summarise,
  withinProposalLimits,
} from "./summarise.js";
import { diffOf, rowOf } from "./test-fixtures.js";

function bugOf(parts: Record<string, unknown> = {}): Bug {
  const parsed = parseBug(rowOf(parts));
  if (!parsed.ok) throw new Error("not usable");
  return parsed.bug;
}

const line = (characters: number): string => "x".repeat(characters - 1);

describe("the files of a diff", () => {
  it("are the new name of each, once", () => {
    const patch = [
      diffOf([{ path: "src/a.ts" }, { path: "src/b.js" }]),
      "diff --git a/old/name.ts b/new/name.ts",
      "diff --git a/src/a.ts b/src/a.ts",
    ].join("\n");
    expect(filesOf(patch)).toEqual(["src/a.ts", "src/b.js", "new/name.ts"]);
  });

  it("are none for text that is not a diff", () => {
    expect(filesOf("just some words\nand more")).toEqual([]);
    expect(filesOf("")).toEqual([]);
  });
});

describe("the language of a file", () => {
  it.each([
    ["src/a.ts", "TypeScript"],
    ["src/A.TSX", "TypeScript"],
    ["lib/x.mts", "TypeScript"],
    ["src/a.js", "JavaScript"],
    ["x.min.js", "JavaScript"],
    ["a/b.jsx", "JavaScript"],
    ["lib/x.cjs", "JavaScript"],
    ["x.py", "Python"],
    ["x.go", "Go"],
    ["x.rs", "Rust"],
    ["x.java", "Java"],
    ["x.rb", "Ruby"],
    ["x.php", "PHP"],
    ["x.c", "C"],
    ["x.h", "C"],
    ["x.cpp", "C++"],
    ["x.cs", "C#"],
    ["x.md", "other"],
    ["Makefile", "other"],
    ["dir.ts/readme", "other"],
    [".hidden", "other"],
    [".ts", "other"],
    ["src/.js", "other"],
    ["src/.eslintrc.js", "JavaScript"],
    ["", "other"],
  ])("%s is %s", (path, language) => {
    expect(languageOfPath(path)).toBe(language);
  });

  it("of a fix is the language of most of its files, and the first by name when it is a tie", () => {
    expect(languageOfPatch(diffOf([{ path: "a.ts" }, { path: "b.ts" }, { path: "c.md" }]))).toBe(
      "TypeScript",
    );
    expect(languageOfPatch(diffOf([{ path: "a.ts" }, { path: "b.js" }]))).toBe("JavaScript");
    expect(languageOfPatch(diffOf([{ path: "a.go" }, { path: "b.md" }, { path: "c.md" }]))).toBe(
      "other",
    );
    expect(languageOfPatch("nothing like a diff")).toBe("unknown");
  });
});

describe("the hunks of a diff", () => {
  it("count the lines and the characters taken out and put in, line breaks included", () => {
    const patch = diffOf([
      {
        path: "a.ts",
        hunks: [
          { removed: ["abc", "de"], added: ["fghij"] },
          { removed: [], added: ["k", "l"] },
        ],
      },
    ]);
    expect(hunksOf(patch)).toEqual([
      { removedLines: 2, addedLines: 1, removedCharacters: 4 + 3, addedCharacters: 6 },
      { removedLines: 0, addedLines: 2, removedCharacters: 0, addedCharacters: 4 },
    ]);
  });

  it("do not count the header lines of a file, and do count a line that begins with dashes inside a hunk", () => {
    const patch = diffOf([
      { path: "a.sql", hunks: [{ removed: ["-- a comment"], added: ["++ not a header"] }] },
    ]);
    // The removed line is `--- a comment` in the diff, and the added one `+++ not a header`.
    expect(hunksOf(patch)).toEqual([
      { removedLines: 1, addedLines: 1, removedCharacters: 13, addedCharacters: 16 },
    ]);
  });

  it("start again for each file, and ignore what comes before the first hunk", () => {
    const patch = diffOf([{ path: "a.ts" }, { path: "b.ts" }]);
    expect(hunksOf(patch)).toHaveLength(2);
    expect(hunksOf("-not in a hunk\n+nor this\n")).toEqual([]);
  });

  it("are none for text that is not a diff", () => {
    expect(hunksOf("")).toEqual([]);
  });
});

describe("whether a fix is within what a proposal may be", () => {
  const side = PROPOSAL_LIMITS.maxEditSideCharacters;
  const oneHunk = (removed: number, added: number) =>
    diffOf([{ path: "a.ts", hunks: [{ removed: [line(removed)], added: [line(added)] }] }]);

  it("is yes for a small fix", () => {
    expect(withinProposalLimits(diffOf([{ path: "a.ts" }]))).toBe(true);
  });

  it("is no for text with no hunk", () => {
    expect(withinProposalLimits("")).toBe(false);
  });

  it("is yes at the limit for the number of edits, and no above it", () => {
    const hunks = (count: number) =>
      diffOf([
        {
          path: "a.ts",
          hunks: Array.from({ length: count }, () => ({ removed: ["a"], added: ["b"] })),
        },
      ]);
    expect(withinProposalLimits(hunks(PROPOSAL_LIMITS.maxEdits))).toBe(true);
    expect(withinProposalLimits(hunks(PROPOSAL_LIMITS.maxEdits + 1))).toBe(false);
  });

  it("is yes at the limit for the side of an edit, and no above it, for each side", () => {
    expect(withinProposalLimits(oneHunk(side, 10))).toBe(true);
    expect(withinProposalLimits(oneHunk(side + 1, 10))).toBe(false);
    expect(withinProposalLimits(oneHunk(10, side))).toBe(true);
    expect(withinProposalLimits(oneHunk(10, side + 1))).toBe(false);
  });

  it("is yes at the limit for all of it, and no above it", () => {
    const three = diffOf([
      {
        path: "a.ts",
        hunks: Array.from({ length: 3 }, () => ({ removed: [line(1_000)], added: [line(1_000)] })),
      },
    ]);
    expect(withinProposalLimits(three)).toBe(true);
    const over = diffOf([
      {
        path: "a.ts",
        hunks: [
          ...Array.from({ length: 3 }, () => ({ removed: [line(1_000)], added: [line(1_000)] })),
          { removed: [], added: ["a"] },
        ],
      },
    ]);
    expect(withinProposalLimits(over)).toBe(false);
  });
});

describe("the spread of some numbers", () => {
  it("is zeros for none", () => {
    expect(spreadOf([])).toEqual({ n: 0, min: 0, median: 0, p90: 0, max: 0 });
  });

  it("is the number for one", () => {
    expect(spreadOf([7])).toEqual({ n: 1, min: 7, median: 7, p90: 7, max: 7 });
  });

  it("does not depend on the order, takes the lower of the middle two and the value at nine tenths", () => {
    expect(spreadOf([4, 1, 3, 2])).toEqual({ n: 4, min: 1, median: 2, p90: 4, max: 4 });
    expect(spreadOf([10, 1, 9, 2, 8, 3, 7, 4, 6, 5])).toEqual({
      n: 10,
      min: 1,
      median: 5,
      p90: 9,
      max: 10,
    });
  });

  it("does not change what it was given", () => {
    const values = [3, 1, 2];
    spreadOf(values);
    expect(values).toEqual([3, 1, 2]);
  });
});

describe("summarising the bugs", () => {
  const bugs = [
    bugOf({
      instance_id: "a-1",
      repo: "o/a",
      version: "1",
      created_at: "2021-01-02T03:04:05",
      patch: diffOf([{ path: "src/x.ts" }]),
    }),
    bugOf({
      instance_id: "a-2",
      repo: "o/a",
      version: "1",
      created_at: "2023-06-07T03:04:05",
      patch: diffOf([{ path: "src/x.js" }, { path: "src/y.js" }]),
      FAIL_TO_PASS: ["t1", "t2", "t3"],
    }),
    bugOf({
      instance_id: "b-1",
      repo: "o/b",
      patch: diffOf([{ path: "main.go" }]),
      created_at: "2019-01-01T00:00:00",
    }),
    bugOf({
      instance_id: "c-1",
      repo: "o/c",
      version: "2",
      created_at: "not a date",
      patch: diffOf([
        {
          path: "src/z.ts",
          hunks: [{ removed: [line(2_500)], added: ["b"] }],
        },
      ]),
      FAIL_TO_PASS: [],
      PASS_TO_PASS: ["p1"],
    }),
  ];

  it("counts the rows by the language of the fix", () => {
    const summary = summarise(bugs);
    expect(summary.languages).toEqual({ TypeScript: 2, JavaScript: 1, Go: 1 });
    expect(summary.read).toBe(4);
    expect(summary.usable).toBe(4);
    expect(summary.unusable).toBe(0);
    expect(summary.truncated).toBe(0);
  });

  it("measures only the rows whose fix is in JavaScript or TypeScript", () => {
    const { scoped } = summarise(bugs);
    expect(scoped.rows).toBe(3);
    expect(scoped.repos).toEqual([
      { repo: "o/a", rows: 2 },
      { repo: "o/c", rows: 1 },
    ]);
    expect(scoped.filesChanged).toEqual({ n: 3, min: 1, median: 1, p90: 2, max: 2 });
    expect(scoped.linesChanged).toEqual({ n: 3, min: 2, median: 2, p90: 4, max: 4 });
    expect(scoped.oneFile).toBe(2);
    expect(scoped.withinLimits).toBe(2);
    expect(scoped.oneFileWithinLimits).toBe(1);
    expect(scoped.failToPass).toEqual({ n: 3, min: 0, median: 1, p90: 3, max: 3 });
    expect(scoped.passToPass).toEqual({ n: 3, min: 1, median: 2, p90: 2, max: 2 });
    expect(scoped.withoutFailToPass).toBe(1);
    expect(scoped.versions).toBe(2);
  });

  it("gives the first and the last day of the rows that have a date", () => {
    const { scoped } = summarise(bugs);
    expect(scoped.firstCreated).toBe("2021-01-02");
    expect(scoped.lastCreated).toBe("2023-06-07");
  });

  it("orders the repositories by their rows, then by name", () => {
    const more = [
      bugOf({ repo: "o/z", patch: diffOf([{ path: "a.ts" }]) }),
      bugOf({ repo: "o/b", patch: diffOf([{ path: "a.ts" }]) }),
      bugOf({ repo: "o/z", patch: diffOf([{ path: "a.ts" }]) }),
      bugOf({ repo: "o/c", patch: diffOf([{ path: "a.ts" }]) }),
    ];
    expect(summarise(more).scoped.repos).toEqual([
      { repo: "o/z", rows: 2 },
      { repo: "o/b", rows: 1 },
      { repo: "o/c", rows: 1 },
    ]);
  });

  it("counts the rows that were not usable, and which fields were wrong, once for each row", () => {
    const summary = summarise(bugs, [["repo"], ["patch", "repo"], []]);
    expect(summary).toMatchObject({ read: 7, usable: 4, unusable: 3 });
    expect(summary.unusableFields).toEqual({ repo: 2, patch: 1 });
  });

  it("counts the rows with a field that the source cut short", () => {
    const parsed = parseBug(rowOf(), ["problem_statement"]);
    if (!parsed.ok) throw new Error("not usable");
    expect(summarise([parsed.bug, ...bugs]).truncated).toBe(1);
  });

  it("says nothing of a dataset with no rows, rather than failing", () => {
    expect(summarise([])).toEqual({
      read: 0,
      usable: 0,
      unusable: 0,
      unusableFields: {},
      truncated: 0,
      languages: {},
      scoped: {
        rows: 0,
        repos: [],
        filesChanged: { n: 0, min: 0, median: 0, p90: 0, max: 0 },
        linesChanged: { n: 0, min: 0, median: 0, p90: 0, max: 0 },
        oneFile: 0,
        withinLimits: 0,
        oneFileWithinLimits: 0,
        failToPass: { n: 0, min: 0, median: 0, p90: 0, max: 0 },
        passToPass: { n: 0, min: 0, median: 0, p90: 0, max: 0 },
        withoutFailToPass: 0,
        firstCreated: null,
        lastCreated: null,
        versions: 0,
      },
    });
  });

  it("holds no text of a row", () => {
    const text = JSON.stringify(summarise(bugs));
    expect(text).not.toContain("a-1");
    expect(text).not.toContain("src/x.ts");
    expect(text).not.toContain("t1");
  });
});

describe("what is read from a diff is only what a diff says", () => {
  it("takes a file only from a header, not from a line of a hunk that looks like one", () => {
    const patch = diffOf([
      {
        path: "src/a.ts",
        hunks: [{ added: ["// diff --git a/x b/evil.py"], removed: ["diff --git a/y b/worse.go"] }],
      },
    ]);
    expect(filesOf(patch)).toEqual(["src/a.ts"]);
    expect(languageOfPatch(patch)).toBe("TypeScript");
  });
});

describe("the order and the counts of a summary", () => {
  const ts = (parts: Record<string, unknown>) =>
    bugOf({ patch: diffOf([{ path: "a.ts" }]), ...parts });

  it("breaks a tie between repositories by name, whatever order the rows came in", () => {
    const rows = [ts({ repo: "o/c" }), ts({ repo: "o/b" }), ts({ repo: "o/a" })];
    expect(summarise(rows).scoped.repos.map((one) => one.repo)).toEqual(["o/a", "o/b", "o/c"]);
  });

  it("gives the first and the last day whatever order the rows came in, and takes a date only from the start of the text", () => {
    const rows = [
      ts({ created_at: "2023-06-07T00:00:00" }),
      ts({ created_at: "see 2030-01-01 for details" }),
      ts({ created_at: "2019-02-03T00:00:00" }),
      ts({ created_at: "2021-01-02T00:00:00" }),
    ];
    const { scoped } = summarise(rows);
    expect(scoped.firstCreated).toBe("2019-02-03");
    expect(scoped.lastCreated).toBe("2023-06-07");
  });

  it("counts the versions that there are, and not the rows that have none", () => {
    const rows = [
      ts({ version: undefined }),
      ts({ version: undefined }),
      ts({ version: "1" }),
      ts({ version: "1" }),
      ts({ version: 2 }),
    ];
    expect(summarise(rows).scoped.versions).toBe(2);
  });
});
