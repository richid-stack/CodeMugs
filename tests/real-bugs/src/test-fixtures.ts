import type { Net } from "./source.js";

export interface HunkSpec {
  readonly removed?: readonly string[];
  readonly added?: readonly string[];
}

export interface FileSpec {
  readonly path: string;
  readonly hunks?: readonly HunkSpec[];
}

/** A diff in the form that git writes, with the given files and hunks (one small hunk each if none are given). */
export function diffOf(files: readonly FileSpec[]): string {
  const out: string[] = [];
  for (const file of files) {
    out.push(
      `diff --git a/${file.path} b/${file.path}`,
      "index 1111111..2222222 100644",
      `--- a/${file.path}`,
      `+++ b/${file.path}`,
    );
    for (const hunk of file.hunks ?? [{ removed: ["old"], added: ["new"] }]) {
      out.push("@@ -1,2 +1,2 @@", " context");
      for (const line of hunk.removed ?? []) out.push(`-${line}`);
      for (const line of hunk.added ?? []) out.push(`+${line}`);
    }
  }
  return `${out.join("\n")}\n`;
}

/** What the source gives for one row, with words in the fields that must never be repeated. */
export function rowOf(parts: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    instance_id: "owner__repo-1",
    repo: "owner/repo",
    base_commit: "a".repeat(40),
    created_at: "2024-05-06T07:08:09",
    version: "1.0",
    patch: diffOf([{ path: "src/a.ts" }]),
    test_patch: "TEST PATCH TEXT",
    problem_statement: "PROBLEM TEXT",
    hints_text: "HINTS TEXT",
    eval_script: "SCRIPT TEXT",
    image: "IMAGE TEXT",
    FAIL_TO_PASS: ["a test that the fix mends"],
    PASS_TO_PASS: ["a test that passes", "another test that passes"],
    ...parts,
  };
}

export function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

export interface Call {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal | undefined;
}

/**
 * A stand-in for the network: it answers like the three services that the package reads, from the rows it
 * is given. `override` may answer a url itself, and the calls that were made are recorded.
 */
export function fakeNet(
  rows: readonly Record<string, unknown>[],
  override: (url: string, call: number) => Response | undefined = () => undefined,
): { net: Net; calls: Call[]; sleeps: number[] } {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const net: Net = {
    fetch: (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({
        url,
        headers: Object.fromEntries(
          Object.entries((init?.headers ?? {}) as Record<string, string>),
        ),
        signal: init?.signal ?? undefined,
      });
      const mine = override(url, calls.length);
      if (mine !== undefined) return Promise.resolve(mine);
      if (url.includes("/splits?")) {
        return Promise.resolve(
          json({ splits: [{ dataset: "d", config: "default", split: "test" }] }),
        );
      }
      if (url.includes("/rows?")) {
        const query = new URL(url).searchParams;
        const offset = Number(query.get("offset"));
        const length = Number(query.get("length"));
        const page = rows.slice(offset, offset + length);
        return Promise.resolve(
          json({
            rows: page.map((row, index) => ({ row_idx: offset + index, row, truncated_cells: [] })),
            num_rows_total: rows.length,
          }),
        );
      }
      if (url.startsWith("https://huggingface.co/api/datasets/")) {
        return Promise.resolve(json({ cardData: { license: "mit" } }));
      }
      if (url.startsWith("https://api.github.com/repos/")) {
        return Promise.resolve(json({ license: { spdx_id: "MIT" } }));
      }
      return Promise.resolve(new Response("not here", { status: 404 }));
    },
    sleep: (milliseconds) => {
      sleeps.push(milliseconds);
      return Promise.resolve();
    },
  };
  return { net, calls, sleeps };
}
