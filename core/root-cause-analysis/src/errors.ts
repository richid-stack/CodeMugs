/**
 * Why an investigation was not started. Each is a short code with a fixed sentence: nothing of the
 * input (a path, a file, a finding, a message) is in an error, so a log that holds one holds none of
 * it (invariant 3).
 */
export type InvestigationErrorCode =
  | "no_files"
  | "too_many_files"
  | "invalid_path"
  | "duplicate_path"
  | "file_too_large"
  | "too_much_source"
  | "invalid_finding"
  | "finding_too_large"
  | "invalid_report"
  | "report_too_large"
  | "invalid_budget";

const MESSAGES: Readonly<Record<InvestigationErrorCode, string>> = {
  no_files: "An investigation needs at least one source file",
  too_many_files: "There are more source files than an investigation takes",
  invalid_path: "A path of a source file is not valid",
  duplicate_path: "Two source files have the same path",
  file_too_large: "A source file is larger than an investigation takes",
  too_much_source: "The source files together are larger than an investigation takes",
  invalid_finding: "The finding is not valid",
  finding_too_large: "The finding is larger than an investigation takes",
  invalid_report: "The customer's message is not valid",
  report_too_large: "The customer's message is larger than an investigation takes",
  invalid_budget: "The budget for choosing files is not valid",
};

export class InvestigationError extends Error {
  readonly code: InvestigationErrorCode;
  constructor(code: InvestigationErrorCode) {
    super(MESSAGES[code]);
    this.name = "InvestigationError";
    this.code = code;
  }
}
