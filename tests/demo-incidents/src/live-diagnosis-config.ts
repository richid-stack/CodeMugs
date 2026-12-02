import { readSettings, type Settings } from "@codemugs/model-provider-check";
import { CHOOSE_LIMITS } from "@codemugs/root-cause-analysis";
import { MAX_PAUSE_MS } from "./diagnosis-run.js";

/**
 * What the evaluation is told, from the environment of the step that runs it: everything that the
 * provider check is told (`readSettings`) and two settings of its own. A message names a variable and
 * never a value, because a value can be the key.
 *
 * - `CODEMUGS_EVALUATION_PAUSE_SECONDS`: a whole number of seconds, at most 120, waited between cases.
 *   Default 10.
 * - `CODEMUGS_EVALUATION_INCIDENTS`: ids of faults, separated by commas. Default: all of them.
 * - `CODEMUGS_EVALUATION_FILE_CHARACTERS`: a whole number, at least 1 and at most the most that an
 *   investigation takes. If it is set, the files that a case shows are chosen from the shop's for the
 *   evidence of the case, with at most this many characters (ADR 0052). Default: empty, and every file is shown.
 */

export interface EvaluationSettings extends Settings {
  readonly pauseMs: number;
  readonly incidents: readonly string[];
  /** `null` shows every file. */
  readonly fileCharacters: number | null;
}

export type EvaluationSettingsResult =
  | { readonly ok: true; readonly settings: EvaluationSettings }
  | { readonly ok: false; readonly error: string };

export const DEFAULT_PAUSE_MS = 10_000;

export function readEvaluationSettings(
  env: Readonly<Record<string, string | undefined>>,
): EvaluationSettingsResult {
  const read = readSettings(env);
  if (!read.ok) return read;

  const pause = env["CODEMUGS_EVALUATION_PAUSE_SECONDS"] ?? "";
  let pauseMs = DEFAULT_PAUSE_MS;
  if (pause !== "") {
    if (!/^\d+$/.test(pause) || Number(pause) * 1000 > MAX_PAUSE_MS) {
      return {
        ok: false,
        error: `CODEMUGS_EVALUATION_PAUSE_SECONDS is not a whole number of seconds up to ${String(MAX_PAUSE_MS / 1000)}`,
      };
    }
    pauseMs = Number(pause) * 1000;
  }

  const incidents = (env["CODEMUGS_EVALUATION_INCIDENTS"] ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");

  const characters = env["CODEMUGS_EVALUATION_FILE_CHARACTERS"] ?? "";
  let fileCharacters: number | null = null;
  if (characters !== "") {
    if (
      !/^\d{1,9}$/.test(characters) ||
      Number(characters) < 1 ||
      Number(characters) > CHOOSE_LIMITS.maxCharacters
    ) {
      return {
        ok: false,
        error: `CODEMUGS_EVALUATION_FILE_CHARACTERS is not a whole number from 1 to ${String(CHOOSE_LIMITS.maxCharacters)}`,
      };
    }
    fileCharacters = Number(characters);
  }

  return { ok: true, settings: { ...read.settings, pauseMs, incidents, fileCharacters } };
}
