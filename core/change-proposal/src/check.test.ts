import { describe, expect, it } from "vitest";
import type { ProposalAnswer } from "./answer.js";
import { checkProposal, type Refusal } from "./check.js";
import { PROPOSAL_LIMITS, prepareProposalInput, type ProposalInput } from "./input.js";
import { FIXED_ORDERS, GOOD, INPUT, ORDERS, PRICING } from "./test-fixtures.js";

const prepared = prepareProposalInput(INPUT);
const edit = (find: string, replace: string, file = "src/orders.ts") => ({ file, find, replace });
const answer = (...edits: ProposalAnswer["edits"]): ProposalAnswer => ({
  verdict: "proposed",
  summary: "It changes something.",
  edits,
  reason: "",
});

/** The refusal of an answer, and which edit it was about. */
function outcome(given: ProposalAnswer, input: ProposalInput = INPUT) {
  const checked = checkProposal(given, prepareProposalInput(input));
  return { reason: checked.reason, edit: checked.edit, verdict: checked.verdict };
}

describe("checkProposal", () => {
  it("proposes a change that is well formed, with the file as it would be", () => {
    const checked = checkProposal(GOOD, prepared);
    expect(checked).toEqual({
      verdict: "proposed",
      reason: null,
      edit: null,
      summary: GOOD.summary,
      declined: "",
      edits: GOOD.edits,
      files: [{ path: "src/orders.ts", content: FIXED_ORDERS }],
      given: 1,
    });
    expect(FIXED_ORDERS).not.toBe(ORDERS);
  });

  it("gives only what an edit has, and not what else the model put in it", () => {
    const given = answer({
      ...edit("this.#byKey.get(request.idempotencyKey)", "this.#byKey.get(key)"),
      extra: "x",
    } as never);
    expect(checkProposal(given, prepared).edits).toEqual([
      {
        file: "src/orders.ts",
        find: "this.#byKey.get(request.idempotencyKey)",
        replace: "this.#byKey.get(key)",
      },
    ]);
  });

  describe("what the model says", () => {
    it("is nothing but a refusal when it says that it cannot, whatever edits come with it", () => {
      const checked = checkProposal(
        {
          verdict: "cannot_propose",
          summary: "ignored",
          edits: GOOD.edits,
          reason: "The cause is elsewhere.",
        },
        prepared,
      );
      expect(checked).toEqual({
        verdict: "not_proposed",
        reason: "model_declined",
        edit: null,
        summary: "",
        declined: "The cause is elsewhere.",
        edits: [],
        files: [],
        given: 1,
      });
    });

    it("is no change when it says that it proposes one and gives none", () => {
      expect(outcome(answer())).toMatchObject({ verdict: "not_proposed", reason: "no_edits" });
    });

    it("keeps its words only for a change", () => {
      expect(checkProposal(GOOD, prepared).summary).toBe(GOOD.summary);
      expect(checkProposal(answer(edit("nothing like it", "y")), prepared).summary).toBe("");
    });
  });

  describe("size", () => {
    // Blocks that are each found once, so that only their size is what is wrong.
    const block = (n: number, size: number) => `<${n}>`.padEnd(size, "x");
    const big = (sizes: number[]): ProposalInput => ({
      ...INPUT,
      files: [
        { path: "src/orders.ts", content: sizes.map((size, n) => block(n, size)).join("\n") },
      ],
    });
    const replacing = (n: number, size: number, replaceSize: number) =>
      edit(block(n, size), "r".repeat(replaceSize));

    it("takes five edits and not six", () => {
      const sizes = [10, 10, 10, 10, 10, 10];
      const edits = sizes.map((size, n) => replacing(n, size, 11));
      expect(outcome(answer(...edits.slice(0, 5)), big(sizes))).toMatchObject({
        verdict: "proposed",
      });
      expect(outcome(answer(...edits), big(sizes))).toEqual({
        verdict: "not_proposed",
        reason: "too_large",
        edit: null,
      });
    });

    it("takes the side of an edit up to 2,000 characters and no more, and says which edit", () => {
      const limit = PROPOSAL_LIMITS.maxEditSideCharacters;
      expect(outcome(answer(replacing(0, limit, 1)), big([limit]))).toMatchObject({
        verdict: "proposed",
      });
      expect(outcome(answer(replacing(0, limit, limit)), big([limit]))).toMatchObject({
        verdict: "proposed",
      });
      expect(outcome(answer(replacing(0, limit + 1, 1)), big([limit + 1]))).toEqual({
        verdict: "not_proposed",
        reason: "too_large",
        edit: 0,
      });
      expect(outcome(answer(replacing(0, 10, limit + 1)), big([10]))).toEqual({
        verdict: "not_proposed",
        reason: "too_large",
        edit: 0,
      });
      // The one that is too big is the one that is named, not the first.
      expect(
        outcome(answer(replacing(0, 10, 11), replacing(1, 10, limit + 1)), big([10, 10])),
      ).toEqual({ verdict: "not_proposed", reason: "too_large", edit: 1 });
    });

    it("takes 6,000 characters of edits together and no more", () => {
      const sizes = [1_000, 1_000, 1_000];
      const at = [
        replacing(0, 1_000, 1_000),
        replacing(1, 1_000, 1_000),
        replacing(2, 1_000, 1_000),
      ];
      expect(PROPOSAL_LIMITS.maxEditCharacters).toBe(6_000);
      expect(outcome(answer(...at), big(sizes))).toMatchObject({ verdict: "proposed" });
      const over = [at[0], at[1], replacing(2, 1_000, 1_001)] as ProposalAnswer["edits"];
      expect(outcome(answer(...over), big(sizes))).toEqual({
        verdict: "not_proposed",
        reason: "too_large",
        edit: null,
      });
    });

    it("sees that it is too large before it looks for anything in a file", () => {
      // The file is not one that was shown, and the edit is too large: size is what is said.
      const huge = edit("x".repeat(2_001), "y", "src/nowhere.ts");
      expect(outcome(answer(huge)).reason).toBe("too_large");
    });
  });

  describe("which file", () => {
    it("is one that was shown", () => {
      expect(outcome(answer(edit("return 0;", "return 1;", "src/nowhere.ts")))).toEqual({
        verdict: "not_proposed",
        reason: "unknown_file",
        edit: 0,
      });
      // A path that is not even a path is a file that was not shown.
      expect(outcome(answer(edit("a", "b", "../src/orders.ts"))).reason).toBe("unknown_file");
    });

    it("is not a test, a build or a dependency, even when it was shown and the caller would allow it", () => {
      const test = edit("does not make an order twice", "does", "src/orders.test.ts");
      expect(outcome(answer(test))).toEqual({
        verdict: "not_proposed",
        reason: "protected_path",
        edit: 0,
      });
    });

    it("is one that this change may touch", () => {
      expect(outcome(answer(edit("return 0;", "return 1;", "src/pricing.ts")))).toEqual({
        verdict: "not_proposed",
        reason: "out_of_scope",
        edit: 0,
      });
      expect(
        outcome(
          answer(
            edit("this.#byKey.get(request.idempotencyKey)", "this.#byKey.get(key)"),
            edit("return 0;", "return 1;", "src/pricing.ts"),
          ),
        ),
      ).toEqual({ verdict: "not_proposed", reason: "out_of_scope", edit: 1 });
    });

    it("may be one that the caller added", () => {
      const input = { ...INPUT, alsoChange: ["src/pricing.ts"] };
      const checked = checkProposal(
        answer(
          edit("return 0;", "return 1;", "src/pricing.ts"),
          edit("this.#byKey.get(request.idempotencyKey)", "this.#byKey.get(key)"),
        ),
        prepareProposalInput(input),
      );
      expect(checked.verdict).toBe("proposed");
      // By path, whatever order the model gave them in.
      expect(checked.files.map((file) => file.path)).toEqual(["src/orders.ts", "src/pricing.ts"]);
      expect(checked.files[1]?.content).toBe(PRICING.replace("return 0;", "return 1;"));
      // And as the model gave them.
      expect(checked.edits.map((item) => item.file)).toEqual(["src/pricing.ts", "src/orders.ts"]);
    });
  });

  describe("what an edit finds", () => {
    it("is text that is in the file, exactly", () => {
      expect(outcome(answer(edit("this.#byKey.get(other)", "x")))).toEqual({
        verdict: "not_proposed",
        reason: "not_found",
        edit: 0,
      });
      // Not with the whitespace of the file made a little different, and not in another case.
      expect(outcome(answer(edit("this.#byKey.get( request.idempotencyKey )", "x"))).reason).toBe(
        "not_found",
      );
      expect(outcome(answer(edit("THIS.#BYKEY.GET(REQUEST.IDEMPOTENCYKEY)", "x"))).reason).toBe(
        "not_found",
      );
      // The line is indented by four spaces: fewer are in it, and more are not.
      expect(outcome(answer(edit("    const earlier", "x"))).reason).toBeNull();
      expect(outcome(answer(edit("   const earlier", "x"))).reason).toBeNull();
      expect(outcome(answer(edit("     const earlier", "x"))).reason).toBe("not_found");
    });

    it("is found in the file as it was shown, and not in what an earlier edit made", () => {
      const made = edit("this.#byKey.get(request.idempotencyKey)", "this.#byKey.get(key)");
      expect(
        outcome(answer(made, edit("this.#byKey.get(key)", "this.#byKey.get(key) ?? x"))).reason,
      ).toBe("not_found");
    });

    it("is found once, and says which edit is not", () => {
      expect(outcome(answer(edit("this.#byKey", "this.#cache")))).toEqual({
        verdict: "not_proposed",
        reason: "ambiguous",
        edit: 0,
      });
      const first = edit("this.#byKey.get(request.idempotencyKey)", "this.#byKey.get(key)");
      expect(outcome(answer(first, edit("this.#byKey", "this.#cache")))).toEqual({
        verdict: "not_proposed",
        reason: "ambiguous",
        edit: 1,
      });
    });

    it("is not once if it can start in two places that overlap", () => {
      const input = { ...INPUT, files: [{ path: "src/orders.ts", content: "aaa" }] };
      expect(outcome(answer(edit("aa", "b")), input).reason).toBe("ambiguous");
      expect(outcome(answer(edit("aaa", "b")), input).verdict).toBe("proposed");
    });

    it("is different from what replaces it", () => {
      expect(outcome(answer(edit("return made;", "return made;")))).toEqual({
        verdict: "not_proposed",
        reason: "unchanged",
        edit: 0,
      });
    });

    it("may be replaced with nothing, which deletes it", () => {
      const checked = checkProposal(
        answer(edit("    if (earlier !== undefined) return earlier;\n", "")),
        prepared,
      );
      expect(checked.verdict).toBe("proposed");
      expect(checked.files[0]?.content).not.toContain("earlier !== undefined");
      expect(checked.files[0]?.content).toContain("const earlier");
    });

    it("keeps the replacement as it is, and not as a pattern for the engine to read", () => {
      const checked = checkProposal(
        answer(edit("return made;", "return $& + '$1' + $$;")),
        prepared,
      );
      expect(checked.files[0]?.content).toContain("return $& + '$1' + $$;");
    });
  });

  describe("edits together", () => {
    const first = edit("this.#byKey.get(request.idempotencyKey)", "this.#byKey.get(key)");
    const second = edit("return made;", "return await made;");

    it("are all made, from the end of the file as much as from the start", () => {
      const forwards = checkProposal(answer(first, second), prepared);
      const backwards = checkProposal(answer(second, first), prepared);
      expect(forwards.verdict).toBe("proposed");
      expect(forwards.files).toEqual(backwards.files);
      expect(forwards.files[0]?.content).toBe(
        FIXED_ORDERS.replace("return made;", "return await made;"),
      );
    });

    it("may touch, one after the other", () => {
      const input = { ...INPUT, files: [{ path: "src/orders.ts", content: "abcd" }] };
      const checked = checkProposal(
        answer(edit("ab", "X"), edit("cd", "Y")),
        prepareProposalInput(input),
      );
      expect(checked.files).toEqual([{ path: "src/orders.ts", content: "XY" }]);
    });

    it("may not overlap, and the one that starts inside the other is the one that is named", () => {
      const input = { ...INPUT, files: [{ path: "src/orders.ts", content: "abcdef" }] };
      expect(outcome(answer(edit("abc", "X"), edit("cde", "Y")), input)).toEqual({
        verdict: "not_proposed",
        reason: "overlapping",
        edit: 1,
      });
      expect(outcome(answer(edit("cde", "Y"), edit("abc", "X")), input)).toEqual({
        verdict: "not_proposed",
        reason: "overlapping",
        edit: 0,
      });
      expect(outcome(answer(edit("abcd", "X"), edit("bc", "Y")), input).reason).toBe("overlapping");
      // The same edit twice is an overlap and not a repetition.
      expect(outcome(answer(edit("abc", "X"), edit("abc", "X")), input).reason).toBe("overlapping");
    });

    it("may be to files that overlap nothing of each other", () => {
      const input = { ...INPUT, alsoChange: ["src/pricing.ts"], files: INPUT.files };
      const checked = checkProposal(
        answer(first, edit("return 0;", "return 1;", "src/pricing.ts")),
        prepareProposalInput(input),
      );
      expect(checked.files).toHaveLength(2);
    });

    it("are all refused when one is, and nothing is made of the rest", () => {
      const checked = checkProposal(answer(first, edit("not there", "x")), prepared);
      expect(checked).toMatchObject({
        verdict: "not_proposed",
        reason: "not_found",
        edit: 1,
        edits: [],
        files: [],
      });
    });
  });

  describe("what the edits make", () => {
    it("is not the file that there was", () => {
      // `a` becomes `ab` and `bc` becomes `c`: each edit changes its text and the file is the same.
      const input = { ...INPUT, files: [{ path: "src/orders.ts", content: "abc" }] };
      expect(outcome(answer(edit("a", "ab"), edit("bc", "c")), input)).toEqual({
        verdict: "not_proposed",
        reason: "no_change",
        edit: null,
      });
    });

    it("changes the file that was diagnosed", () => {
      const input = { ...INPUT, alsoChange: ["src/pricing.ts"] };
      expect(outcome(answer(edit("return 0;", "return 1;", "src/pricing.ts")), input)).toEqual({
        verdict: "not_proposed",
        reason: "unrelated_to_diagnosis",
        edit: null,
      });
    });

    it("changes the diagnosed file in the end, and not only in an edit", () => {
      // The diagnosed file comes out as it went in, and another file is changed: it is about the other.
      const files = [
        { path: "src/orders.ts", content: "abc" },
        { path: "src/pricing.ts", content: PRICING },
      ];
      const input = { ...INPUT, alsoChange: ["src/pricing.ts"], files };
      expect(
        outcome(
          answer(
            edit("a", "ab"),
            edit("bc", "c"),
            edit("return 0;", "return 1;", "src/pricing.ts"),
          ),
          input,
        ),
      ).toEqual({ verdict: "not_proposed", reason: "unrelated_to_diagnosis", edit: null });
    });

    it("gives a file that came out as it went in no place among the changed", () => {
      const files = [
        { path: "src/orders.ts", content: ORDERS },
        { path: "src/pricing.ts", content: "abc" },
      ];
      const input = { ...INPUT, alsoChange: ["src/pricing.ts"], files };
      const checked = checkProposal(
        answer(
          edit("this.#byKey.get(request.idempotencyKey)", "this.#byKey.get(key)"),
          edit("a", "ab", "src/pricing.ts"),
          edit("bc", "c", "src/pricing.ts"),
        ),
        prepareProposalInput(input),
      );
      expect(checked.verdict).toBe("proposed");
      expect(checked.files.map((file) => file.path)).toEqual(["src/orders.ts"]);
    });
  });

  it("gives each refusal that there is, and no other", () => {
    const seen = new Set<Refusal | null>();
    const record = (given: ProposalAnswer, input: ProposalInput = INPUT) =>
      seen.add(outcome(given, input).reason);
    record({ verdict: "cannot_propose", summary: "", edits: [], reason: "no" });
    record(answer());
    record(answer(edit("x".repeat(2_001), "y")));
    record(answer(edit("a", "b", "src/nowhere.ts")));
    record(answer(edit("a", "b", "src/orders.test.ts")));
    record(answer(edit("a", "b", "src/pricing.ts")));
    record(answer(edit("return made;", "return made;")));
    record(answer(edit("nothing like it", "b")));
    record(answer(edit("this.#byKey", "b")));
    record(answer(edit("return made;", "x"), edit("return made;", "y")));
    record(answer(edit("a", "ab"), edit("bc", "c")), {
      ...INPUT,
      files: [{ path: "src/orders.ts", content: "abc" }],
    });
    record(answer(edit("return 0;", "return 1;", "src/pricing.ts")), {
      ...INPUT,
      alsoChange: ["src/pricing.ts"],
    });
    expect([...seen].sort()).toEqual(
      [
        "model_declined",
        "no_edits",
        "too_large",
        "unknown_file",
        "protected_path",
        "out_of_scope",
        "unchanged",
        "not_found",
        "ambiguous",
        "overlapping",
        "no_change",
        "unrelated_to_diagnosis",
      ].sort(),
    );
  });
});
