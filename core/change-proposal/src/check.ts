import type { ProposalAnswer } from "./answer.js";
import { PROPOSAL_LIMITS, type PreparedProposalInput } from "./input.js";
import { isProtectedPath } from "./protected.js";

export interface ProposedEdit {
  readonly file: string;
  /** Text of the file as it was shown, which occurs there once. */
  readonly find: string;
  /** What takes its place. */
  readonly replace: string;
}

/** A file as it would be once the change is made. Only files that the change alters are given. */
export interface ChangedFile {
  readonly path: string;
  readonly content: string;
}

/** Why there is no change. Each is a short code, and none says anything of the text. */
export type Refusal =
  /** The model said that it cannot propose a change that it is confident of. */
  | "model_declined"
  /** The file that was diagnosed is one that a change never touches, so the model was not asked. */
  | "protected_file"
  | "no_edits"
  | "too_large"
  /** An edit names a file that was not shown. */
  | "unknown_file"
  /** An edit is to a file that a change never touches: a test, a build, a dependency list. */
  | "protected_path"
  /** An edit is to a file that was shown but that this change was not allowed to touch. */
  | "out_of_scope"
  | "unchanged"
  | "not_found"
  | "ambiguous"
  | "overlapping"
  /** What the edits make is no different from what was there. */
  | "no_change"
  /** The diagnosed file is the same after the edits as before: the change is about something else. */
  | "unrelated_to_diagnosis";

export interface CheckedProposal {
  readonly verdict: "proposed" | "not_proposed";
  /** Why there is no change. `null` when there is one. */
  readonly reason: Refusal | null;
  /** The first edit (counting from 0, in the order given) that was refused, when the reason is about one edit. */
  readonly edit: number | null;
  /** What the model says the change does. Its words, which are untrusted text. Empty unless there is a change. */
  readonly summary: string;
  /** Why the model could not propose one, in its words. Empty unless `model_declined`. */
  readonly declined: string;
  /** The edits, as the model gave them. Empty unless there is a change. */
  readonly edits: readonly ProposedEdit[];
  /** The files that the edits alter, as they would be, by path. Empty unless there is a change. */
  readonly files: readonly ChangedFile[];
  /** How many edits the model gave. */
  readonly given: number;
}

/** Where an edit's text is in the file that it is to. */
interface Placed {
  readonly file: string;
  readonly start: number;
  readonly end: number;
  readonly replace: string;
  readonly index: number;
}

/**
 * How many times `find` is in `text`, counting every place that it starts, so that `aa` is in `aaa`
 * twice. An edit that fits in two places has no one place that it means.
 */
function occurrences(text: string, find: string): number {
  let count = 0;
  for (let at = text.indexOf(find); at !== -1; at = text.indexOf(find, at + 1)) count += 1;
  return count;
}

function refused(
  reason: Refusal,
  given: number,
  extra: { readonly edit?: number; readonly declined?: string } = {},
): CheckedProposal {
  return {
    verdict: "not_proposed",
    reason,
    edit: extra.edit ?? null,
    summary: "",
    declined: extra.declined ?? "",
    edits: [],
    files: [],
    given,
  };
}

/**
 * Checks what the model proposed against what it was shown and what it may change. The change is all or
 * nothing: if one edit is refused the proposal is, because half of a change that was meant to be made
 * together is not a change that anyone asked for. Each edit's `find` is matched against the file as it
 * was shown and no two overlap, so the result does not depend on the order of the edits, which are the
 * model's and are not trusted to be in any order.
 *
 * Nothing is run here, and what the edits make is not run by anything in this package: it is text for a
 * later step to apply and to check in the sandbox (invariants 5 and 8). A change that passes this is
 * well formed and inside its scope. It is not known to fix anything.
 */
export function checkProposal(
  answer: ProposalAnswer,
  input: PreparedProposalInput,
): CheckedProposal {
  const given = answer.edits.length;
  if (answer.verdict === "cannot_propose") {
    // Whatever else it said, it said that it cannot.
    return refused("model_declined", given, { declined: answer.reason });
  }
  if (given === 0) return refused("no_edits", given);

  if (given > PROPOSAL_LIMITS.maxEdits) return refused("too_large", given);
  let total = 0;
  for (const [index, edit] of answer.edits.entries()) {
    if (
      edit.find.length > PROPOSAL_LIMITS.maxEditSideCharacters ||
      edit.replace.length > PROPOSAL_LIMITS.maxEditSideCharacters
    ) {
      return refused("too_large", given, { edit: index });
    }
    total += edit.find.length + edit.replace.length;
  }
  if (total > PROPOSAL_LIMITS.maxEditCharacters) return refused("too_large", given);

  const placed: Placed[] = [];
  for (const [index, edit] of answer.edits.entries()) {
    const original = input.files.get(edit.file);
    if (original === undefined) return refused("unknown_file", given, { edit: index });
    // Before the scope, so that an edit to a test says that it is one and not only that it is out of scope.
    if (isProtectedPath(edit.file)) return refused("protected_path", given, { edit: index });
    if (!input.scope.has(edit.file)) return refused("out_of_scope", given, { edit: index });
    if (edit.find === edit.replace) return refused("unchanged", given, { edit: index });
    const found = occurrences(original, edit.find);
    if (found === 0) return refused("not_found", given, { edit: index });
    if (found > 1) return refused("ambiguous", given, { edit: index });
    const start = original.indexOf(edit.find);
    placed.push({
      file: edit.file,
      start,
      end: start + edit.find.length,
      replace: edit.replace,
      index,
    });
  }

  // Edits to one file, from the start of the file to its end: none may begin before the last one ended.
  const byFile = new Map<string, Placed[]>();
  for (const edit of placed) {
    const list = byFile.get(edit.file);
    if (list === undefined) byFile.set(edit.file, [edit]);
    else list.push(edit);
  }
  for (const list of byFile.values()) {
    list.sort((a, b) => a.start - b.start);
    for (let i = 1; i < list.length; i += 1) {
      const before = list[i - 1];
      const later = list[i];
      if (before !== undefined && later !== undefined && before.end > later.start) {
        return refused("overlapping", given, { edit: later.index });
      }
    }
  }

  const changed: ChangedFile[] = [];
  for (const [path, list] of [...byFile.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const original = input.files.get(path) ?? "";
    let content = "";
    let at = 0;
    for (const edit of list) {
      content += original.slice(at, edit.start) + edit.replace;
      at = edit.end;
    }
    content += original.slice(at);
    if (content !== original) changed.push({ path, content });
  }
  if (changed.length === 0) return refused("no_change", given);
  if (!changed.some((file) => file.path === input.diagnosedFile)) {
    return refused("unrelated_to_diagnosis", given);
  }

  return {
    verdict: "proposed",
    reason: null,
    edit: null,
    summary: answer.summary,
    declined: "",
    edits: answer.edits.map(({ file, find, replace }) => ({ file, find, replace })),
    files: changed,
    given,
  };
}
