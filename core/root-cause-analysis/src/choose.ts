import { InvestigationError } from "./errors.js";
import { INVESTIGATION_LIMITS, validPath } from "./input.js";
import type { InvestigationFinding, SourceFile } from "./input.js";

/**
 * Choosing which files an investigation is shown (ADR 0052). A repository has far more than a model can
 * be given, and a provider may take less than that (a free tier of 8,000 tokens a minute could not take
 * the demo shop's ten files), so something has to choose. This is a **function of the evidence and the
 * files, and not a model**: the same input gives the same choice, it cannot be talked into anything by
 * what a file or a customer says (they are data, invariant 2), and what it returns is always some of the
 * files that it was given.
 *
 * What points at a file, strongest first:
 *
 * 1. **The evidence names its path** (a stack trace: `at createOrder (/app/src/orders.ts:42:11)`).
 * 2. **The evidence names a route that the file serves** (`POST /orders`), when the repository's facts say
 *    which file serves it.
 * 3. **Words that the evidence and a file share:** the names in a finding (`discountCents`), the words of
 *    a customer's message and the detector's name, matched against the identifiers in a file, weighted by
 *    how rare they are among the candidates and by the file's length (BM25), so that a word that every file
 *    has points nowhere and one that only one file has points there.
 *
 * Then, with room left, the files that the best ones import and the files that import them, when the
 * repository's facts say what imports what.
 *
 * It is a heuristic, and its quality is measured and not assumed: see the evaluation in
 * `tests/demo-incidents`. When nothing in the evidence points anywhere it **chooses nothing** and says so
 * (`anchored: false`), and does not fall back to sending whatever there is room for.
 */

/** What the choice is limited to. They are this package's, so that a caller cannot ask for more. */
export const CHOOSE_LIMITS = {
  /** More candidates than this are refused, since each one is read. */
  maxCandidates: 2_000,
  maxFiles: INVESTIGATION_LIMITS.maxFiles,
  maxCharacters: INVESTIGATION_LIMITS.maxSourceCharacters,
} as const;

export interface FileBudget {
  /** The most files that are chosen. */
  readonly maxFiles: number;
  /** The most characters of source that are chosen, over all the files. */
  readonly maxCharacters: number;
}

export const DEFAULT_FILE_BUDGET: FileBudget = { maxFiles: 8, maxCharacters: 12_000 };

/**
 * What a repository's facts say, as far as the choice uses it. It is the shape of
 * `RepositoryFacts` of `@codemugs/application-intelligence`, so those facts can be given as they are.
 */
export interface RepositoryMap {
  readonly files: readonly { readonly path: string; readonly role: string }[];
  readonly imports: readonly {
    readonly from: string;
    readonly target: { readonly type: string; readonly path?: string };
  }[];
  readonly routes: readonly {
    readonly method: string;
    readonly path: string;
    readonly file: string;
  }[];
}

/**
 * Why a file is chosen: its path is named, it serves a route that is named, it shares words with the
 * evidence, a file that was chosen imports it (`imported_by_chosen`), or it imports a file that was chosen
 * (`imports_chosen`).
 */
export type Reason = "named" | "route" | "words" | "imported_by_chosen" | "imports_chosen";

export interface Choice {
  readonly path: string;
  /** Larger is a better match. Comparable within one choice only. */
  readonly score: number;
  readonly reasons: readonly Reason[];
}

export interface ChooseInput {
  /** The candidates, with their content. Anything of more than `maxFileCharacters` is never chosen, since it could not be shown. */
  readonly files: readonly SourceFile[];
  readonly finding: InvestigationFinding;
  readonly report?: string;
  /** What the repository's facts say. With it, a file is not a candidate unless its role is `source`, routes point at files and imports widen the choice. */
  readonly map?: RepositoryMap;
  readonly budget?: Partial<FileBudget>;
}

export interface Selection {
  /** The files to show, best first, never more than the budget. */
  readonly files: readonly SourceFile[];
  readonly choices: readonly Choice[];
  /** Candidates that scored and were not chosen: for the budget, or for scoring far below the best. */
  readonly omitted: number;
  /** Whether anything in the evidence pointed at a file. When it is false nothing is chosen. */
  readonly anchored: boolean;
}

// BM25's usual constants.
const K1 = 1.2;
const B = 0.75;
/** A route that is named is worth about one rare word. */
const ROUTE_BONUS = 2;
/** A path that is named is worth more than any words. */
const NAMED_BONUS = 100;
/** What the report and the detector's name count for, against the names in the finding. */
const SOFT_WEIGHT = 0.4;
/** A file that scores under this share of the best by words alone is not chosen to fill the room. */
const RELATIVE_FLOOR = 0.15;
const MIN_WORD = 3;
const MAX_TEXT = 12_000;

const WORD = /[A-Za-z_][A-Za-z0-9_]*/g;

/** `discountCents` and `DISCOUNT_CENTS` are `discountcents` as a whole and `discount` and `cents` as parts. */
function wordsOf(text: string): string[] {
  const out: string[] = [];
  for (const whole of text.match(WORD) ?? []) {
    const lower = whole.toLowerCase();
    if (lower.length >= MIN_WORD) out.push(lower);
    const parts = whole
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[_\s]+/)
      .map((part) => part.toLowerCase())
      .filter((part) => part.length >= MIN_WORD);
    if (parts.length > 1) out.push(...parts);
  }
  return out;
}

/** The strings of a JSON value, and its keys, to a bounded size. */
function strings(value: unknown, into: string[], budget: { left: number }, depth = 0): void {
  if (budget.left <= 0 || depth > 6) return;
  if (typeof value === "string") {
    into.push(value.slice(0, budget.left));
    budget.left -= value.length;
  } else if (Array.isArray(value)) {
    for (const item of value as unknown[]) strings(item, into, budget, depth + 1);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      into.push(key.slice(0, budget.left));
      budget.left -= key.length;
      strings(item, into, budget, depth + 1);
    }
  }
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether `path` stands in `text` as a path does: not as the end of a longer name. */
function names(text: string, path: string): boolean {
  // Not followed by more of a name either (`src/a.ts.map`, `src/a.tsx`), though a full stop that ends a sentence is not more of a name.
  return new RegExp(`(?<![A-Za-z0-9_.-])${escaped(path)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_])`).test(
    text,
  );
}

/** `/orders/:id` is `/orders/` and then anything up to the next `/`. A route of `/` points nowhere. */
function routeMatches(text: string, route: string): boolean {
  if (route === "/" || route.length < 2) return false;
  const pattern = route
    .split("/")
    .map((segment) =>
      /^(:[A-Za-z0-9_]+|\{[A-Za-z0-9_]+\}|\[[A-Za-z0-9_.]+\])$/.test(segment)
        ? "[^/\\s?#\"']+"
        : escaped(segment),
    )
    .join("/");
  return new RegExp(`(?<![A-Za-z0-9_.-])${pattern}(?![A-Za-z0-9_-])`).test(text);
}

function wholeNumber(value: number | undefined, fallback: number, most: number): number {
  const chosen = value ?? fallback;
  if (!Number.isSafeInteger(chosen) || chosen < 1 || chosen > most) {
    throw new InvestigationError("invalid_budget");
  }
  return chosen;
}

export function chooseFiles(input: ChooseInput): Selection {
  const maxFiles = wholeNumber(
    input.budget?.maxFiles,
    DEFAULT_FILE_BUDGET.maxFiles,
    CHOOSE_LIMITS.maxFiles,
  );
  const maxCharacters = wholeNumber(
    input.budget?.maxCharacters,
    DEFAULT_FILE_BUDGET.maxCharacters,
    CHOOSE_LIMITS.maxCharacters,
  );
  if (input.files.length > CHOOSE_LIMITS.maxCandidates) {
    throw new InvestigationError("too_many_files");
  }

  const roles = new Map<string, string>((input.map?.files ?? []).map((f) => [f.path, f.role]));
  const seen = new Set<string>();
  const candidates: SourceFile[] = [];
  for (const file of input.files) {
    if (!validPath(file.path)) throw new InvestigationError("invalid_path");
    if (seen.has(file.path)) throw new InvestigationError("duplicate_path");
    seen.add(file.path);
    if (typeof file.content !== "string") throw new InvestigationError("invalid_path");
    if (file.content.length > INVESTIGATION_LIMITS.maxFileCharacters) continue;
    if (input.map !== undefined && roles.get(file.path) !== "source") continue;
    candidates.push(file);
  }

  // The evidence, as text: what a finding holds, what a customer said.
  const found: string[] = [];
  strings(input.finding.details, found, { left: MAX_TEXT });
  const findingText = found.join("\n");
  const reportText = (typeof input.report === "string" ? input.report : "").slice(0, MAX_TEXT);
  const evidence = `${findingText}\n${reportText}`;

  // The weight of each word of the evidence: the finding's names count in full.
  const weight = new Map<string, number>();
  const add = (text: string, w: number): void => {
    for (const word of wordsOf(text)) weight.set(word, Math.max(weight.get(word) ?? 0, w));
  };
  add(findingText, 1);
  add(reportText, SOFT_WEIGHT);
  add(input.finding.detector, SOFT_WEIGHT);

  // The words of each candidate, counted.
  const counts = candidates.map((file) => {
    const table = new Map<string, number>();
    for (const word of wordsOf(file.content)) table.set(word, (table.get(word) ?? 0) + 1);
    return table;
  });
  const lengths = candidates.map((file) => file.content.length);
  const average =
    lengths.length === 0 ? 1 : Math.max(1, lengths.reduce((a, b) => a + b, 0) / lengths.length);
  const total = candidates.length;

  // In how many candidates each word of the evidence is found.
  const found_in = new Map<string, number>();
  for (const word of weight.keys()) {
    let documents = 0;
    for (const table of counts) if (table.has(word)) documents += 1;
    found_in.set(word, documents);
  }

  const scores = new Map<string, { score: number; words: number; reasons: Reason[] }>();
  for (const [index, file] of candidates.entries()) {
    let score = 0;
    const reasons: Reason[] = [];
    const table = counts[index];
    if (table === undefined) continue;
    for (const [word, w] of weight) {
      const count = table.get(word);
      if (count === undefined) continue;
      const documents = found_in.get(word) ?? 0;
      const idf = Math.log(1 + (total - documents + 0.5) / (documents + 0.5));
      const length = lengths[index] ?? average;
      const saturated = (count * (K1 + 1)) / (count + K1 * (1 - B + (B * length) / average));
      score += w * idf * saturated;
    }
    const words = score;
    if (score > 0) reasons.push("words");
    if (names(evidence, file.path)) {
      score += NAMED_BONUS;
      reasons.unshift("named");
    }
    scores.set(file.path, { score, words, reasons });
  }
  for (const route of input.map?.routes ?? []) {
    const entry = scores.get(route.file);
    if (entry === undefined || entry.reasons.includes("route")) continue;
    if (routeMatches(evidence, route.path)) {
      entry.score += ROUTE_BONUS;
      entry.reasons.push("route");
    }
  }

  const ranked = [...scores.entries()]
    .filter(([, entry]) => entry.score > 0)
    .sort((a, b) => b[1].score - a[1].score || (a[0] < b[0] ? -1 : 1));
  if (ranked.length === 0) return { files: [], choices: [], omitted: 0, anchored: false };

  // The floor is a share of the best match by words: a path that is named is not a measure of the words.
  const bestWords = Math.max(...ranked.map(([, entry]) => entry.words));
  const byPath = new Map(candidates.map((file) => [file.path, file]));
  const chosen: Choice[] = [];
  let used = 0;
  const take = (path: string, score: number, reasons: readonly Reason[]): boolean => {
    const file = byPath.get(path);
    if (file === undefined || chosen.some((c) => c.path === path)) return false;
    if (chosen.length >= maxFiles || used + file.content.length > maxCharacters) return false;
    chosen.push({ path, score, reasons });
    used += file.content.length;
    return true;
  };
  for (const [path, entry] of ranked) {
    const anchored = entry.reasons.includes("named") || entry.reasons.includes("route");
    if (!anchored && entry.words < bestWords * RELATIVE_FLOOR) continue;
    take(path, entry.score, entry.reasons);
  }

  // With room left, what the best files import and what imports them.
  if (input.map !== undefined) {
    const imports = input.map.imports.filter(
      (entry) => entry.target.type === "internal" && entry.target.path !== undefined,
    );
    for (const anchor of chosen.slice(0, 2)) {
      const dependencies = imports
        .filter((entry) => entry.from === anchor.path)
        .map((entry) => entry.target.path ?? "");
      const importers = imports
        .filter((entry) => entry.target.path === anchor.path)
        .map((entry) => entry.from);
      for (const [paths, reason] of [
        [dependencies, "imported_by_chosen"],
        [importers, "imports_chosen"],
      ] as const) {
        for (const path of [...new Set(paths)].sort()) take(path, 0, [reason]);
      }
    }
  }

  const files = chosen.flatMap((choice) => {
    const file = byPath.get(choice.path);
    return file === undefined ? [] : [file];
  });
  const taken = new Set(chosen.map((choice) => choice.path));
  const omitted = ranked.filter(([path]) => !taken.has(path)).length;
  return { files, choices: chosen, omitted, anchored: true };
}
