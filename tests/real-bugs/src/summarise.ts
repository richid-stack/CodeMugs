import { PROPOSAL_LIMITS } from "@codemugs/change-proposal";
import type { Bug } from "./rows.js";

/** Names that are printed come from this list, never from a row. */
const LANGUAGES: Readonly<Record<string, string>> = {
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".mts": "TypeScript",
  ".cts": "TypeScript",
  ".py": "Python",
  ".go": "Go",
  ".rs": "Rust",
  ".java": "Java",
  ".kt": "Kotlin",
  ".rb": "Ruby",
  ".php": "PHP",
  ".c": "C",
  ".h": "C",
  ".cc": "C++",
  ".cpp": "C++",
  ".hpp": "C++",
  ".cs": "C#",
};

export const SCOPE = ["JavaScript", "TypeScript"] as const;

/** The paths that a diff changes (the new name of each). They are read for their extensions and not printed. */
export function filesOf(patch: string): string[] {
  const files = new Set<string>();
  for (const line of patch.split("\n")) {
    const match = /^diff --git a\/.+? b\/(.+)$/.exec(line);
    if (match?.[1] !== undefined) files.add(match[1]);
  }
  return [...files];
}

export function languageOfPath(path: string): string {
  const dot = path.lastIndexOf(".");
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (dot === -1 || dot <= path.length - name.length) return "other";
  return LANGUAGES[path.slice(dot).toLowerCase()] ?? "other";
}

/** The language of most of the files that a fix changes, the first alphabetically when it is a tie. */
export function languageOfPatch(patch: string): string {
  const counts = new Map<string, number>();
  for (const file of filesOf(patch)) {
    const language = languageOfPath(file);
    counts.set(language, (counts.get(language) ?? 0) + 1);
  }
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return ranked[0]?.[0] ?? "unknown";
}

export interface Hunk {
  readonly removedLines: number;
  readonly addedLines: number;
  /** Characters of the lines taken out and of the lines put in, each with its line break. */
  readonly removedCharacters: number;
  readonly addedCharacters: number;
}

/** The hunks of a diff. A line that begins with `---` inside a hunk is a line taken out, not a header. */
export function hunksOf(patch: string): Hunk[] {
  const hunks: { r: number; a: number; rc: number; ac: number }[] = [];
  let current: { r: number; a: number; rc: number; ac: number } | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = null;
    } else if (line.startsWith("@@")) {
      current = { r: 0, a: 0, rc: 0, ac: 0 };
      hunks.push(current);
    } else if (current !== null && line.startsWith("-")) {
      current.r += 1;
      current.rc += line.length;
    } else if (current !== null && line.startsWith("+")) {
      current.a += 1;
      current.ac += line.length;
    }
  }
  return hunks.map((hunk) => ({
    removedLines: hunk.r,
    addedLines: hunk.a,
    removedCharacters: hunk.rc,
    addedCharacters: hunk.ac,
  }));
}

/**
 * Whether a fix is within what a proposal may be today (ADR 0053): few enough hunks, and none, nor all
 * together, more than the limits of an edit. A hunk is not an edit, so this is a rough measure, and a
 * hunk that only adds lines would need a line of context to be found.
 */
export function withinProposalLimits(patch: string): boolean {
  const hunks = hunksOf(patch);
  if (hunks.length === 0 || hunks.length > PROPOSAL_LIMITS.maxEdits) return false;
  let total = 0;
  for (const hunk of hunks) {
    if (
      hunk.removedCharacters > PROPOSAL_LIMITS.maxEditSideCharacters ||
      hunk.addedCharacters > PROPOSAL_LIMITS.maxEditSideCharacters
    ) {
      return false;
    }
    total += hunk.removedCharacters + hunk.addedCharacters;
  }
  return total <= PROPOSAL_LIMITS.maxEditCharacters;
}

export interface Spread {
  readonly n: number;
  readonly min: number;
  readonly median: number;
  readonly p90: number;
  readonly max: number;
}

export function spreadOf(values: readonly number[]): Spread {
  if (values.length === 0) return { n: 0, min: 0, median: 0, p90: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (index: number): number =>
    sorted[Math.min(Math.max(index, 0), sorted.length - 1)] ?? 0;
  return {
    n: sorted.length,
    min: at(0),
    median: at(Math.floor((sorted.length - 1) / 2)),
    p90: at(Math.ceil(sorted.length * 0.9) - 1),
    max: at(sorted.length - 1),
  };
}

export interface RepoSummary {
  readonly repo: string;
  readonly rows: number;
}

export interface Summary {
  /** Rows that the source gave, and how many of them were usable. */
  readonly read: number;
  readonly usable: number;
  readonly unusable: number;
  /** For rows that were not usable, how many had each field wrong. The names are the schema's. */
  readonly unusableFields: Readonly<Record<string, number>>;
  /** Usable rows with a field that the source cut short. */
  readonly truncated: number;
  /** Usable rows by the language of the fix. */
  readonly languages: Readonly<Record<string, number>>;
  /** The rows whose fix is in JavaScript or TypeScript: what this package is for. */
  readonly scoped: {
    readonly rows: number;
    readonly repos: readonly RepoSummary[];
    readonly filesChanged: Spread;
    readonly linesChanged: Spread;
    readonly oneFile: number;
    readonly withinLimits: number;
    readonly oneFileWithinLimits: number;
    readonly failToPass: Spread;
    readonly passToPass: Spread;
    readonly withoutFailToPass: number;
    readonly firstCreated: string | null;
    readonly lastCreated: string | null;
    readonly versions: number;
  };
}

const DAY = /^\d{4}-\d{2}-\d{2}/;

export function summarise(
  bugs: readonly Bug[],
  unusable: readonly (readonly string[])[] = [],
): Summary {
  const unusableFields: Record<string, number> = {};
  for (const fields of unusable) {
    for (const field of fields) unusableFields[field] = (unusableFields[field] ?? 0) + 1;
  }
  const languages: Record<string, number> = {};
  const scopedBugs: { bug: Bug; files: number; lines: number }[] = [];
  for (const bug of bugs) {
    const language = languageOfPatch(bug.patch);
    languages[language] = (languages[language] ?? 0) + 1;
    if ((SCOPE as readonly string[]).includes(language)) {
      const lines = hunksOf(bug.patch).reduce((sum, h) => sum + h.removedLines + h.addedLines, 0);
      scopedBugs.push({ bug, files: filesOf(bug.patch).length, lines });
    }
  }

  const byRepo = new Map<string, number>();
  for (const { bug } of scopedBugs) byRepo.set(bug.repo, (byRepo.get(bug.repo) ?? 0) + 1);
  const repos = [...byRepo]
    .map(([repo, rows]) => ({ repo, rows }))
    .sort((a, b) => b.rows - a.rows || a.repo.localeCompare(b.repo));

  const days = scopedBugs.flatMap(({ bug }) => {
    const day = DAY.exec(bug.createdAt)?.[0];
    return day === undefined ? [] : [day];
  });
  days.sort();
  const oneFile = scopedBugs.filter((item) => item.files === 1);
  return {
    read: bugs.length + unusable.length,
    usable: bugs.length,
    unusable: unusable.length,
    unusableFields,
    truncated: bugs.filter((bug) => bug.truncated.length > 0).length,
    languages,
    scoped: {
      rows: scopedBugs.length,
      repos,
      filesChanged: spreadOf(scopedBugs.map((item) => item.files)),
      linesChanged: spreadOf(scopedBugs.map((item) => item.lines)),
      oneFile: oneFile.length,
      withinLimits: scopedBugs.filter((item) => withinProposalLimits(item.bug.patch)).length,
      oneFileWithinLimits: oneFile.filter((item) => withinProposalLimits(item.bug.patch)).length,
      failToPass: spreadOf(scopedBugs.map((item) => item.bug.failToPass)),
      passToPass: spreadOf(scopedBugs.map((item) => item.bug.passToPass)),
      withoutFailToPass: scopedBugs.filter((item) => item.bug.failToPass === 0).length,
      firstCreated: days[0] ?? null,
      lastCreated: days[days.length - 1] ?? null,
      versions: new Set(scopedBugs.map((item) => item.bug.version).filter((v) => v !== null)).size,
    },
  };
}
