import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDockerDriver,
  createGvisorDriver,
  type IsolationLevel,
  type SandboxDriver,
} from "@codemugs/sandbox-manager";
import { readFixSettings, type FixSettings, type SandboxDriverName } from "./live-fix-config.js";
import { PreflightFailed, runLiveFix, UnknownIncident } from "./live-fix.js";
import { ShopSandboxError } from "./sandbox-runner.js";

/**
 * What the entrypoint does, with its parts handed to it so that it can be tested without a process:
 * read the settings from the environment, make the sandbox, run, remove what the sandbox left, and say how
 * it went as an exit code.
 *
 * - **0**: the provider answered in at least one case.
 * - **1**: it answered in none, which is not a measurement (a key that is not valid, a model that does not
 *   exist, a limit that refused every case).
 * - **2**: a setting is not valid, or names a fault that does not exist. Nothing was sent.
 * - **3**: the run itself failed for a reason that is not a setting: the sandbox could not run here, did
 *   not judge the unchanged shop as healthy, or failed (the code of the failure is said, and it is a fixed
 *   word), or something in the harness did (its name is said and never its message, which is not for a log).
 */

/** The weakest isolation that a driver is accepted at: fixed here, and not read from the driver. */
const ISOLATION: Record<SandboxDriverName, IsolationLevel> = {
  gvisor: "gvisor",
  docker: "hardened-container",
};

export interface Sandbox {
  readonly driver: SandboxDriver;
  readonly workspaceRoot: string;
  readonly minimumIsolation: IsolationLevel;
  /** Removes the folder that the sandbox manager kept its working copies in. */
  readonly cleanup: () => Promise<void>;
}

export async function makeSandbox(name: SandboxDriverName): Promise<Sandbox> {
  const workspaceRoot = await realpath(await mkdtemp(join(tmpdir(), "codemugs-fix-")));
  return {
    driver:
      name === "gvisor"
        ? createGvisorDriver({ workspaceRoot })
        : createDockerDriver({ workspaceRoot }),
    workspaceRoot,
    minimumIsolation: ISOLATION[name],
    cleanup: () => rm(workspaceRoot, { recursive: true, force: true }),
  };
}

export interface CommandLine {
  readonly out: (text: string) => void;
  readonly error: (text: string) => void;
  /** The run. Only a test changes this. */
  readonly run?: typeof runLiveFix;
  /** What makes the sandbox. Only a test changes this. */
  readonly sandbox?: (name: SandboxDriverName, settings: FixSettings) => Promise<Sandbox>;
}

export async function fixFromEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  io: CommandLine,
): Promise<0 | 1 | 2 | 3> {
  const read = readFixSettings(env);
  if (!read.ok) {
    io.error(read.error);
    return 2;
  }
  const { settings } = read;
  let sandbox: Sandbox | undefined;
  try {
    sandbox = await (io.sandbox ?? ((name) => makeSandbox(name)))(settings.sandbox, settings);
    const result = await (io.run ?? runLiveFix)({
      ...settings,
      driver: sandbox.driver,
      workspaceRoot: sandbox.workspaceRoot,
      image: settings.image,
      minimumIsolation: sandbox.minimumIsolation,
      out: io.out,
    });
    return result.answered ? 0 : 1;
  } catch (error) {
    if (error instanceof UnknownIncident) {
      io.error("CODEMUGS_EVALUATION_INCIDENTS names an incident that does not exist");
      return 2;
    }
    if (error instanceof ShopSandboxError) {
      io.error(`the fix evaluation could not be run (ShopSandboxError: ${error.code})`);
      return 3;
    }
    const name =
      error instanceof Error && /^[A-Za-z]{1,60}$/.test(error.name) ? error.name : "Error";
    io.error(
      error instanceof PreflightFailed
        ? "the fix evaluation was not run: the sandbox did not judge the unchanged shop as healthy (PreflightFailed)"
        : `the fix evaluation could not be run (${name})`,
    );
    return 3;
  } finally {
    await sandbox?.cleanup().catch(() => {
      io.error("the sandbox's working folder could not be removed");
    });
  }
}
