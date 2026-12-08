import { DATA_CLASSES, type DataClass } from "@codemugs/model-gateway";
import {
  InvestigationError,
  prepareInput,
  type InvestigationErrorCode,
  type InvestigationFinding,
  type SourceFile,
} from "@codemugs/root-cause-analysis";
import { ProposalError, type ProposalErrorCode } from "./errors.js";
import { isProtectedPath } from "./protected.js";

/**
 * What a proposal may give, and what it takes beyond the finding and the files, which are held to what an
 * investigation holds them to (`INVESTIGATION_LIMITS`). They are this package's and not the caller's, so
 * a caller cannot ask for more.
 */
export const PROPOSAL_LIMITS = {
  /** The diagnosis's explanation: what the investigation lets one be. */
  maxExplanationCharacters: 800,
  /** What a change is: a fix is a few small edits. */
  maxEdits: 5,
  maxEditSideCharacters: 2_000,
  maxEditCharacters: 6_000,
} as const;

/** What the change is asked to fix, as the earlier step said it. Its words are untrusted text, as every model's are. */
export interface ProposalDiagnosis {
  /** The file that is said to hold the cause. It must be one of the files shown. */
  readonly file: string;
  /** What is said to be wrong there. */
  readonly explanation: string;
  /**
   * What the explanation is to be treated as when it is sent. It was written by a model that was shown
   * a finding (`telemetry`), perhaps a customer's message (`customer_communications`) and source
   * (`source_code`), and it may repeat any of it, so it is as restricted as the most restricted of what
   * that model was shown. Which that is, is the caller's to say, because only the caller knows.
   */
  readonly dataClass: DataClass;
}

export interface ProposalInput {
  readonly finding: InvestigationFinding;
  readonly diagnosis: ProposalDiagnosis;
  /** The files shown. An edit's text is matched against these, so a change can only be to one of them. */
  readonly files: readonly SourceFile[];
  /**
   * Files that may be changed as well as the diagnosed one, which always may be. They must be among the
   * files shown, and none may be a file that a change never touches (`isProtectedPath`).
   */
  readonly alsoChange?: readonly string[];
}

/** An input that has been checked, with the text of each part exactly as it will be sent and matched against. */
export interface PreparedProposalInput {
  readonly findingText: string;
  readonly files: ReadonlyMap<string, string>;
  readonly diagnosedFile: string;
  readonly explanation: string;
  readonly explanationClass: DataClass;
  /** The files that an edit may be to: the diagnosed one and what the caller added. */
  readonly scope: ReadonlySet<string>;
}

/** The codes that the investigation gives for a finding and files, which this takes in the same way. */
const SHARED_CODES = [
  "no_files",
  "too_many_files",
  "invalid_path",
  "duplicate_path",
  "file_too_large",
  "too_much_source",
  "invalid_finding",
  "finding_too_large",
] as const satisfies readonly ProposalErrorCode[];

type SharedCode = (typeof SHARED_CODES)[number];

function shared(code: InvestigationErrorCode): code is SharedCode {
  return (SHARED_CODES as readonly string[]).includes(code);
}

const CLASSES: ReadonlySet<string> = new Set(DATA_CLASSES);

/** Checks an input, and fails with a code and nothing of what was wrong with it. */
export function prepareProposalInput(input: ProposalInput): PreparedProposalInput {
  let findingText: string;
  let files: ReadonlyMap<string, string>;
  try {
    // The finding and the files are held to what an investigation holds them to. There is no message.
    ({ findingText, files } = prepareInput({ finding: input.finding, files: input.files }));
  } catch (error) {
    if (error instanceof InvestigationError && shared(error.code)) {
      throw new ProposalError(error.code);
    }
    throw error;
  }

  // Looked at as `unknown`: a caller that is not typed may give anything.
  const diagnosis: unknown = input.diagnosis;
  if (typeof diagnosis !== "object" || diagnosis === null) {
    throw new ProposalError("invalid_diagnosis");
  }
  const { file, explanation, dataClass } = diagnosis as Partial<ProposalDiagnosis>;
  if (
    typeof file !== "string" ||
    !files.has(file) ||
    typeof explanation !== "string" ||
    explanation.trim().length === 0 ||
    explanation.length > PROPOSAL_LIMITS.maxExplanationCharacters ||
    typeof dataClass !== "string" ||
    !CLASSES.has(dataClass)
  ) {
    throw new ProposalError("invalid_diagnosis");
  }

  const scope = new Set<string>([file]);
  if (input.alsoChange !== undefined) {
    const extra: unknown = input.alsoChange;
    if (!Array.isArray(extra)) throw new ProposalError("invalid_scope");
    for (const path of extra as unknown[]) {
      if (typeof path !== "string" || !files.has(path) || isProtectedPath(path)) {
        throw new ProposalError("invalid_scope");
      }
      scope.add(path);
    }
  }

  return {
    findingText,
    files,
    diagnosedFile: file,
    explanation,
    explanationClass: dataClass,
    scope,
  };
}
