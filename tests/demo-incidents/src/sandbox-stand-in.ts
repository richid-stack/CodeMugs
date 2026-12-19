import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  assertValidatedRequest,
  type IsolationLevel,
  type SandboxDriver,
  type SandboxResult,
  type SandboxRunRequest,
} from "@codemugs/sandbox-manager";
import { SHOP_SANDBOX } from "./sandbox-runner.js";

/**
 * A driver for tests that have no container daemon: it checks the request as the sandbox manager does,
 * and what it runs is decided by the test. It is not a sandbox and isolates nothing, and it is not part of
 * the build.
 */

const exec = promisify(execFile);

/** What a run ended as, for a program that exited with 0 and printed `stdout`. */
export function exited(stdout: string, more: Partial<SandboxResult> = {}): SandboxResult {
  return {
    outcome: "exited",
    exitCode: 0,
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 1,
    ...more,
  };
}

export type Handler = (request: SandboxRunRequest) => SandboxResult | Promise<SandboxResult>;

export interface StandIn extends SandboxDriver {
  readonly requests: SandboxRunRequest[];
  /** What the staged directory held at the time of each run, as `d` and `f` lines. */
  readonly seen: string[][];
}

export function standIn(
  handler: Handler,
  more: { isolation?: IsolationLevel; available?: boolean } = {},
): StandIn {
  const requests: SandboxRunRequest[] = [];
  const seen: string[][] = [];
  return {
    name: "stand-in",
    isolation: more.isolation ?? "gvisor",
    requests,
    seen,
    availability: () =>
      Promise.resolve(
        more.available === false
          ? { available: false, reason: "no daemon at /var/run/docker.sock" }
          : { available: true },
      ),
    run: async (request) => {
      assertValidatedRequest(request);
      requests.push(request);
      seen.push((await readdir(request.sourceDirectory ?? ".", { recursive: true })).sort());
      return await handler(request);
    },
  };
}

/** Runs what the sandbox would run, on this machine, with the staged directory standing in for the mount. */
export const reallyRun: Handler = async (request) => {
  const mounted = request.sourceDirectory as string;
  const path = (item: string): string =>
    item.startsWith(`${SHOP_SANDBOX.sourcePath}/`)
      ? join(mounted, item.slice(SHOP_SANDBOX.sourcePath.length))
      : item;
  const [program, ...rest] = request.command;
  if (program !== "node") throw new Error("a judgement runs node");
  try {
    const { stdout } = await exec(process.execPath, rest.map(path), {
      env: {},
      maxBuffer: 32 * 1_048_576,
    });
    return exited(stdout);
  } catch (error) {
    // A program that ends with a failure is a result, as it is in a container.
    const failed = error as { code?: unknown; stdout?: unknown };
    if (typeof failed.code === "number" && typeof failed.stdout === "string") {
      return exited(failed.stdout, { exitCode: failed.code });
    }
    throw error;
  }
};
