import { InvestigationError } from "./errors.js";

/** What one investigation takes. They are this package's and not the caller's, so a caller cannot ask for more. */
export const INVESTIGATION_LIMITS = {
  maxFiles: 20,
  maxPathCharacters: 200,
  maxFileCharacters: 20_000,
  maxSourceCharacters: 80_000,
  maxFindingCharacters: 8_000,
  maxReportCharacters: 4_000,
} as const;

/** A problem that was found by monitoring. Its details are the detector's and are shown to the model as data. */
export interface InvestigationFinding {
  /** Which detector found it: a name written by the platform. */
  readonly detector: string;
  /** What it found, as JSON values. */
  readonly details: Readonly<Record<string, unknown>>;
}

export interface SourceFile {
  /** Relative to the root of the repository, with `/` between names: `src/orders.ts`. */
  readonly path: string;
  readonly content: string;
}

export interface InvestigationInput {
  readonly finding: InvestigationFinding;
  /** What a customer said about it, if anyone did. It is untrusted text, like everything in an input. */
  readonly report?: string;
  /** The files that the caller chose to show. Choosing them is the caller's: this does not look for more. */
  readonly files: readonly SourceFile[];
}

/** An input that has been checked, with the text of each part exactly as it will be sent and checked against. */
export interface PreparedInput {
  readonly findingText: string;
  readonly reportText: string | undefined;
  readonly files: ReadonlyMap<string, string>;
}

/** Names that an answer uses for what is not a file, so that no file may have one. */
export const RESERVED_SOURCES: ReadonlySet<string> = new Set(["finding", "report"]);

const SEGMENT = /^[A-Za-z0-9._@+~-]+$/;

export function validPath(path: string): boolean {
  // An empty path is refused by the check of its (empty) segment, which needs at least one character.
  if (path.length > INVESTIGATION_LIMITS.maxPathCharacters) return false;
  if (RESERVED_SOURCES.has(path)) return false;
  return path
    .split("/")
    .every((segment) => segment !== "." && segment !== ".." && SEGMENT.test(segment));
}

function findingText(finding: InvestigationFinding): string {
  if (typeof finding.detector !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(finding.detector)) {
    throw new InvestigationError("invalid_finding");
  }
  let text: string | undefined;
  try {
    text = JSON.stringify({ detector: finding.detector, details: finding.details }, null, 2);
  } catch {
    // A value that is not JSON (a cycle, a big integer).
    throw new InvestigationError("invalid_finding");
  }
  if (typeof text !== "string") throw new InvestigationError("invalid_finding");
  if (text.length > INVESTIGATION_LIMITS.maxFindingCharacters) {
    throw new InvestigationError("finding_too_large");
  }
  return text;
}

/** Checks an input, and fails with a code and nothing of what was wrong with it. */
export function prepareInput(input: InvestigationInput): PreparedInput {
  const text = findingText(input.finding);

  let reportText: string | undefined;
  if (input.report !== undefined) {
    if (typeof input.report !== "string" || input.report.trim().length === 0) {
      throw new InvestigationError("invalid_report");
    }
    if (input.report.length > INVESTIGATION_LIMITS.maxReportCharacters) {
      throw new InvestigationError("report_too_large");
    }
    reportText = input.report;
  }

  // Looked at as `unknown`: a caller that is not typed may give anything, and `Array.isArray` would
  // otherwise narrow the list to `any[]`.
  const given: unknown = input.files;
  if (!Array.isArray(given) || given.length === 0) throw new InvestigationError("no_files");
  if (given.length > INVESTIGATION_LIMITS.maxFiles) throw new InvestigationError("too_many_files");
  const files = new Map<string, string>();
  let total = 0;
  for (const file of input.files) {
    if (
      typeof file.path !== "string" ||
      !validPath(file.path) ||
      typeof file.content !== "string"
    ) {
      throw new InvestigationError("invalid_path");
    }
    if (files.has(file.path)) throw new InvestigationError("duplicate_path");
    if (file.content.length > INVESTIGATION_LIMITS.maxFileCharacters) {
      throw new InvestigationError("file_too_large");
    }
    total += file.content.length;
    files.set(file.path, file.content);
  }
  if (total > INVESTIGATION_LIMITS.maxSourceCharacters) {
    throw new InvestigationError("too_much_source");
  }
  return { findingText: text, reportText, files };
}
