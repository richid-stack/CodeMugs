import { describe, expect, it } from "vitest";
import { parseBug, type Bug } from "./rows.js";
import { diffOf, rowOf } from "./test-fixtures.js";

function bugOf(raw: unknown, truncated: readonly string[] = []): Bug {
  const parsed = parseBug(raw, truncated);
  if (!parsed.ok) throw new Error(`not usable: ${parsed.fields.join(",")}`);
  return parsed.bug;
}

function fieldsOf(raw: unknown): readonly string[] {
  const parsed = parseBug(raw);
  if (parsed.ok) throw new Error("it was usable");
  return parsed.fields;
}

describe("reading a row", () => {
  it("keeps what is measured and nothing of the words in it", () => {
    const bug = bugOf(rowOf());
    expect(bug).toEqual({
      instanceId: "owner__repo-1",
      repo: "owner/repo",
      createdAt: "2024-05-06T07:08:09",
      version: "1.0",
      patch: diffOf([{ path: "src/a.ts" }]),
      failToPass: 1,
      passToPass: 2,
      truncated: [],
    });
    const text = JSON.stringify(bug);
    for (const word of [
      "TEST PATCH TEXT",
      "PROBLEM TEXT",
      "HINTS TEXT",
      "SCRIPT TEXT",
      "IMAGE TEXT",
    ]) {
      expect(text).not.toContain(word);
    }
    expect(text).not.toContain("a test that");
  });

  it("takes a version that is a number, and none", () => {
    expect(bugOf(rowOf({ version: 3 })).version).toBe("3");
    const without = rowOf();
    delete without["version"];
    expect(bugOf(without).version).toBeNull();
  });

  it("takes the names of tests as a list, or as the text of a list", () => {
    const bug = bugOf(rowOf({ FAIL_TO_PASS: '["a","b","c"]', PASS_TO_PASS: "[]" }));
    expect(bug.failToPass).toBe(3);
    expect(bug.passToPass).toBe(0);
  });

  it.each([
    ["text that is not a list", "just some words"],
    ["the text of something that is not a list", '{"a":1}'],
    ["a list of things that are not names", [1, 2]],
    ["nothing", null],
    ["a number", 7],
  ])("refuses the names of tests that are %s", (_name, value) => {
    expect(fieldsOf(rowOf({ FAIL_TO_PASS: value }))).toEqual(["FAIL_TO_PASS"]);
  });

  it.each([
    ["with a space", "owner/re po"],
    ["that is a workflow command", "::error::x/y"],
    ["with a line break and a command", "owner/repo\n::error::boom"],
    ["that goes up", "../owner/repo"],
    ["with no name", "owner/"],
    ["with no owner", "/repo"],
    ["with too many parts", "a/b/c"],
    ["that is empty", ""],
    ["that is not text", 5],
  ])("refuses a repository %s", (_name, repo) => {
    expect(fieldsOf(rowOf({ repo }))).toEqual(["repo"]);
  });

  it.each([
    ["with a command in it", "id::error::x"],
    ["that begins with a space", " x"],
    ["that is empty", ""],
    ["that is too long", "a".repeat(201)],
  ])("refuses an instance id %s", (_name, id) => {
    expect(fieldsOf(rowOf({ instance_id: id }))).toEqual(["instance_id"]);
  });

  it.each(["a".repeat(39), "A".repeat(40), "g".repeat(40), `${"a".repeat(40)}\n`])(
    "refuses the commit %j",
    (commit) => {
      expect(fieldsOf(rowOf({ base_commit: commit }))).toEqual(["base_commit"]);
    },
  );

  it("says which fields were wrong, once each, by the schema's names and in order", () => {
    expect(fieldsOf({})).toEqual([
      "FAIL_TO_PASS",
      "PASS_TO_PASS",
      "base_commit",
      "created_at",
      "instance_id",
      "patch",
      "repo",
    ]);
    expect(fieldsOf(rowOf({ repo: "x", patch: 4, created_at: "x".repeat(65) }))).toEqual([
      "created_at",
      "patch",
      "repo",
    ]);
  });

  it.each([null, "a row", 7, []])("refuses %j as a row", (raw) => {
    expect(fieldsOf(raw)).toEqual(["row"]);
  });

  it("keeps the names of the fields that were cut short, in order, and only names that look like fields", () => {
    expect(
      bugOf(rowOf(), ["test_patch", "problem_statement", "bad name!", "::error::"]).truncated,
    ).toEqual(["problem_statement", "test_patch"]);
  });

  it.each([
    [["patch"], ["patch"]],
    [["PASS_TO_PASS", "problem_statement"], ["PASS_TO_PASS"]],
    [
      ["patch", "FAIL_TO_PASS"],
      ["FAIL_TO_PASS", "patch"],
    ],
    [
      ["instance_id", "created_at", "base_commit"],
      ["base_commit", "created_at", "instance_id"],
    ],
  ])(
    "refuses a row when the source cut short a field that is measured (%j), and names the field",
    (cut, named) => {
      const parsed = parseBug(rowOf(), cut);
      expect(parsed).toEqual({ ok: false, fields: named });
    },
  );

  it("names a field that was cut short together with the fields that were wrong", () => {
    expect(parseBug(rowOf({ repo: "not a repo" }), ["patch"])).toEqual({
      ok: false,
      fields: ["patch", "repo"],
    });
  });

  it("does not refuse a row for names that are not fields of the schema", () => {
    expect(parseBug(rowOf(), ["constructor", "toString", "::error::"]).ok).toBe(true);
  });
});

describe("the limits of a row", () => {
  it("takes a list of tests of the most that it will, and a version and a patch of the longest", () => {
    expect(
      bugOf(rowOf({ FAIL_TO_PASS: Array.from({ length: 100_000 }, () => "t") })).failToPass,
    ).toBe(100_000);
    expect(bugOf(rowOf({ version: "v".repeat(64) })).version).toBe("v".repeat(64));
    expect(bugOf(rowOf({ patch: "p".repeat(5_000_000) })).patch).toHaveLength(5_000_000);
  });

  it("refuses a row that is over a limit, one field at a time", () => {
    expect(fieldsOf(rowOf({ FAIL_TO_PASS: Array.from({ length: 100_001 }, () => "t") }))).toEqual([
      "FAIL_TO_PASS",
    ]);
    expect(fieldsOf(rowOf({ version: "v".repeat(65) }))).toEqual(["version"]);
    expect(fieldsOf(rowOf({ patch: "p".repeat(5_000_001) }))).toEqual(["patch"]);
  });
});
