import { z } from "zod";

/**
 * Everything in the dataset is data that someone else wrote: it is counted and measured here, never run,
 * and never printed. The only strings that are ever printed are the ones that match these shapes, so
 * that a poisoned row cannot put a line of its own into a log (invariant 2).
 */

/** `owner/name`, as GitHub spells them. */
export const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const INSTANCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const COMMIT = /^[0-9a-f]{40}$/;

/** The datasets store the names of tests as a list, and some as the text of a list. */
function listOf(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

const testNames = z.preprocess(listOf, z.array(z.string()).max(100_000));

/**
 * The fields of a row that this package reads. The rest (the text of the issue, the tests that were added,
 * the script and the image that a benchmark uses to run it) is not read, and a field that is not named here
 * is dropped.
 */
export const bugSchema = z.object({
  instance_id: z.string().regex(INSTANCE_ID_PATTERN),
  repo: z.string().regex(REPO_PATTERN),
  base_commit: z.string().regex(COMMIT),
  created_at: z.string().max(64),
  version: z.union([z.string().max(64), z.number()]).optional(),
  /** The change that fixed it, as a diff, without the tests. */
  patch: z.string().max(5_000_000),
  FAIL_TO_PASS: testNames,
  PASS_TO_PASS: testNames,
});

export interface Bug {
  readonly instanceId: string;
  readonly repo: string;
  readonly createdAt: string;
  readonly version: string | null;
  readonly patch: string;
  readonly failToPass: number;
  readonly passToPass: number;
  /** The fields that the source cut short, so that what is read is not the whole of them. */
  readonly truncated: readonly string[];
}

export type Parsed =
  | { readonly ok: true; readonly bug: Bug }
  | { readonly ok: false; readonly fields: readonly string[] };

/**
 * Reads one row as the source gave it. A row that is not what is expected is not guessed at: it is
 * refused, with the names of the fields that were wrong (the schema's names, never the row's words).
 */
export function parseBug(row: unknown, truncated: readonly string[] = []): Parsed {
  const result = bugSchema.safeParse(row);
  if (!result.success) {
    const fields = new Set<string>();
    for (const issue of result.error.issues) fields.add(String(issue.path[0] ?? "row"));
    return { ok: false, fields: [...fields].sort() };
  }
  const value = result.data;
  return {
    ok: true,
    bug: {
      instanceId: value.instance_id,
      repo: value.repo,
      createdAt: value.created_at,
      version: value.version === undefined ? null : String(value.version),
      patch: value.patch,
      failToPass: value.FAIL_TO_PASS.length,
      passToPass: value.PASS_TO_PASS.length,
      truncated: truncated.filter((name) => /^[A-Za-z_]{1,40}$/.test(name)).sort(),
    },
  };
}
