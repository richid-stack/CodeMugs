/**
 * Why a proposal was not started. Each is a short code with a fixed sentence: nothing of the input (a
 * path, a file, a finding, an explanation) is in an error, so a log that holds one holds none of it
 * (invariant 3). The first eight are the investigation's own codes for the finding and the files, which
 * this takes in the same way.
 */
export type ProposalErrorCode =
  | "no_files"
  | "too_many_files"
  | "invalid_path"
  | "duplicate_path"
  | "file_too_large"
  | "too_much_source"
  | "invalid_finding"
  | "finding_too_large"
  | "invalid_diagnosis"
  | "invalid_scope";

const MESSAGES: Readonly<Record<ProposalErrorCode, string>> = {
  no_files: "A proposal needs at least one source file",
  too_many_files: "There are more source files than a proposal takes",
  invalid_path: "A path of a source file is not valid",
  duplicate_path: "Two source files have the same path",
  file_too_large: "A source file is larger than a proposal takes",
  too_much_source: "The source files together are larger than a proposal takes",
  invalid_finding: "The finding is not valid",
  finding_too_large: "The finding is larger than a proposal takes",
  invalid_diagnosis: "The diagnosis is not valid",
  invalid_scope: "The files that may be changed are not valid",
};

export class ProposalError extends Error {
  readonly code: ProposalErrorCode;
  constructor(code: ProposalErrorCode) {
    super(MESSAGES[code]);
    this.name = "ProposalError";
    this.code = code;
  }
}
