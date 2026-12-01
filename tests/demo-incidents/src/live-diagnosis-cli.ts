import { readEvaluationSettings } from "./live-diagnosis-config.js";
import { runLiveDiagnosis, UnknownIncident } from "./live-diagnosis.js";

/**
 * What the entrypoint does, with its parts handed to it so that it can be tested without a process:
 * read the settings from the environment, run, and say how it went as an exit code.
 *
 * - **0**: at least one case was answered.
 * - **1**: no case was answered, which is not a measurement (a key that is not valid, a model that does not
 *   exist, a limit that refused every case).
 * - **2**: a setting is not valid, or names a fault that does not exist. Nothing was sent.
 * - **3**: the run itself failed for a reason that is not a setting (a fault in the harness, the shop's files
 *   not found). The name of the error is said and never its message, which is not for a log.
 */

export interface CommandLine {
  readonly out: (text: string) => void;
  readonly error: (text: string) => void;
  /** The run. Only a test changes this. */
  readonly run?: typeof runLiveDiagnosis;
}

export async function evaluateFromEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  io: CommandLine,
): Promise<0 | 1 | 2 | 3> {
  const read = readEvaluationSettings(env);
  if (!read.ok) {
    io.error(read.error);
    return 2;
  }
  try {
    const result = await (io.run ?? runLiveDiagnosis)({ ...read.settings, out: io.out });
    return result.answered ? 0 : 1;
  } catch (error) {
    if (error instanceof UnknownIncident) {
      io.error("CODEMUGS_EVALUATION_INCIDENTS names an incident that does not exist");
      return 2;
    }
    const name =
      error instanceof Error && /^[A-Za-z]{1,60}$/.test(error.name) ? error.name : "Error";
    io.error(`the evaluation could not be run (${name})`);
    return 3;
  }
}
