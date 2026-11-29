import { parseDollars } from "./money.js";
import { normaliseUuid } from "./limits.js";

/**
 * What a person typed, read into a command. Everything is checked before the database is asked, and
 * a mistake names the option and says what was wrong, never what was typed: the person can see
 * that, and an error message is not where a value belongs (invariant 3).
 */

export type Command =
  | { readonly kind: "show"; readonly organisationId: string | undefined }
  | {
      readonly kind: "set";
      readonly organisationId: string;
      readonly monthlyMicros: number;
      readonly taskMicros: number | null;
      readonly operatorId: string;
    };

export const USAGE = [
  "usage:",
  "  budget show [--organisation <id>]",
  "  budget set --organisation <id> --monthly <dollars> (--task <dollars> | --no-task) --as <id>",
  "",
  "dollars are written like 20 or 20.50, with up to six decimals.",
  "--as is who is making the change, as the audit log will say (an id, not a password).",
].join("\n");

export type ParsedArgs =
  | { readonly ok: true; readonly command: Command }
  | { readonly ok: false; readonly message: string };

const bad = (message: string): ParsedArgs => ({ ok: false, message });

/** Reads `--name value` pairs and bare `--flag`s. Each may be given once and must be known. */
function options(
  words: readonly string[],
  valued: readonly string[],
  flags: readonly string[],
): { values: Map<string, string>; flags: Set<string> } | string {
  const values = new Map<string, string>();
  const seen = new Set<string>();
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    const name = word.startsWith("--") ? word.slice(2) : undefined;
    if (name === undefined || !(valued.includes(name) || flags.includes(name))) {
      return `${word.startsWith("--") ? "an option" : "a word"} that this command does not take`;
    }
    if (seen.has(name)) return `--${name} is given twice`;
    seen.add(name);
    if (flags.includes(name)) continue;
    const value = words[i + 1];
    if (value === undefined || value.startsWith("--")) return `--${name} needs a value`;
    values.set(name, value);
    i += 1;
  }
  return { values, flags: seen };
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const [group, verb, ...rest] = argv;
  if (group !== "budget" || (verb !== "show" && verb !== "set")) {
    return bad("expected `budget show` or `budget set`");
  }

  if (verb === "show") {
    const read = options(rest, ["organisation"], []);
    if (typeof read === "string") return bad(read);
    const given = read.values.get("organisation");
    if (given === undefined)
      return { ok: true, command: { kind: "show", organisationId: undefined } };
    const organisationId = normaliseUuid(given);
    if (organisationId === undefined) return bad("--organisation is not an id");
    return { ok: true, command: { kind: "show", organisationId } };
  }

  const read = options(rest, ["organisation", "monthly", "task", "as"], ["no-task"]);
  if (typeof read === "string") return bad(read);
  const organisationText = read.values.get("organisation");
  const monthlyText = read.values.get("monthly");
  const taskText = read.values.get("task");
  const asText = read.values.get("as");
  if (organisationText === undefined) return bad("--organisation is required");
  if (monthlyText === undefined) return bad("--monthly is required");
  if (asText === undefined) return bad("--as is required");
  // Either a per-task limit or the statement that there is none, so that leaving it out never
  // changes one by accident.
  if (taskText === undefined && !read.flags.has("no-task")) {
    return bad("give --task <dollars> or --no-task");
  }
  if (taskText !== undefined && read.flags.has("no-task")) {
    return bad("--task and --no-task cannot both be given");
  }

  const organisationId = normaliseUuid(organisationText);
  if (organisationId === undefined) return bad("--organisation is not an id");
  const operatorId = normaliseUuid(asText);
  if (operatorId === undefined) return bad("--as is not an id");
  const monthlyMicros = parseDollars(monthlyText);
  if (monthlyMicros === undefined) return bad("--monthly is not an amount of dollars");
  let taskMicros: number | null = null;
  if (taskText !== undefined) {
    const parsed = parseDollars(taskText);
    if (parsed === undefined) return bad("--task is not an amount of dollars");
    if (parsed > monthlyMicros)
      return bad("--task is more than --monthly, so it could never apply");
    taskMicros = parsed;
  }
  return {
    ok: true,
    command: { kind: "set", organisationId, monthlyMicros, taskMicros, operatorId },
  };
}
