import {
  isolationAtLeast,
  SandboxError,
  validateRunRequest,
  type IsolationLevel,
  type SandboxDriver,
  type SandboxResult,
} from "@codemugs/sandbox-manager";
import { z } from "zod";
import { detectAll } from "./detectors.js";
import { HarnessError, type Evaluation } from "./evaluate.js";
import type { ShopRunner } from "./fix-verify.js";
import { StagingError, stageShop, STAGED } from "./sandbox-stage.js";

/**
 * Where things are inside the sandbox, and what a judgement of the shop is allowed. Written here and
 * not taken from the caller: what code that a model wrote may do is not the caller's to decide. The
 * caller chooses the image, the driver and the weakest isolation that it accepts, and the sandbox
 * manager checks the policy.
 *
 * - No network. The shop's traffic runs against a server that the script starts on the container's
 *   own loopback, which the sandbox has and nothing else.
 * - The time limit is above the 120 seconds that the host gave a script when it ran on this
 *   machine. A copy that loops is stopped by it, with everything that it started, which a process
 *   limit of the host's could not do (a test that Node starts for it was not stopped).
 * - The output limit is far above what the shop prints (about 60 KB of events for a day of traffic).
 */
export const SHOP_SANDBOX = Object.freeze({
  sourcePath: "/workspace",
  scratchPath: "/scratch",
  scratchMb: 16,
  limits: Object.freeze({
    cpus: 1,
    memoryMb: 1_024,
    pids: 1_000,
    wallClockSeconds: 150,
    outputBytes: 4 * 1_048_576,
  }),
});

export type ShopSandboxLimits = { -readonly [Key in keyof typeof SHOP_SANDBOX.limits]: number };

export type ShopSandboxErrorCode =
  /** The driver cannot run here. */
  | "sandbox_unavailable"
  /** The driver isolates less than the caller asked for. */
  | "sandbox_too_weak"
  /** The sandbox could not be started, or how the run ended could not be found out. */
  | "sandbox_failed"
  /** The copy of the shop could not be put where the sandbox is shown it. */
  | "staging_failed"
  /** The host's working copy could not be removed, and is still on the disk. */
  | "cleanup_failed";

const MESSAGES: Record<ShopSandboxErrorCode, string> = {
  sandbox_unavailable: "the sandbox is not available",
  sandbox_too_weak: "the sandbox isolates less than the judgement requires",
  sandbox_failed: "the sandbox could not run the judgement",
  staging_failed: "the copy of the shop could not be staged for the sandbox",
  cleanup_failed: "the host's working copy of the shop could not be removed",
};

/**
 * Why the host could not judge a copy of the shop at all. It is not about the copy (a copy that
 * cannot run is a {@link HarnessError}) and so it is never read as a verdict on a change. A fixed
 * sentence for the code, and never what the run printed, a path or what the runtime said.
 */
export class ShopSandboxError extends Error {
  readonly code: ShopSandboxErrorCode;

  constructor(code: ShopSandboxErrorCode) {
    super(MESSAGES[code]);
    this.name = "ShopSandboxError";
    this.code = code;
  }
}

export interface SandboxRunnerOptions {
  /** A driver of the sandbox manager. */
  readonly driver: SandboxDriver;
  /** The folder that the driver keeps its working copies in. */
  readonly workspaceRoot: string;
  /** An image with Node 22.18 or later in it, pinned by digest. Nothing else is needed in it. */
  readonly image: string;
  /**
   * The weakest isolation that the caller accepts. There is no default: the code that decides what a
   * model's change may be run on says so (ADR 0007 decision 5).
   */
  readonly minimumIsolation: IsolationLevel;
  /**
   * Lower limits, for a test. A limit can be lowered and not raised: what code that a model wrote
   * may use is written in {@link SHOP_SANDBOX}. A value below what the sandbox manager's policy
   * accepts is refused when a judgement is made.
   */
  readonly limits?: Partial<ShopSandboxLimits>;
}

const outcomeSchema = z.enum(["passed", "failed", "skipped"]);

/** What `run-tests.ts` prints. Read from a run whose program is the shop's tests, so untrusted. */
const testsAnswer = z.strictObject({
  files: z.number().int().min(0).max(100_000),
  tests: z
    .array(
      z.strictObject({
        file: z.string().max(512),
        name: z.string().max(4_096),
        status: outcomeSchema,
      }),
    )
    .max(100_000),
});

/** What `run-traffic.ts` prints. */
const trafficAnswer = z.strictObject({
  events: z
    .array(
      z.strictObject({
        type: z.string().max(256),
        occurredAt: z.string().max(64),
        attributes: z.record(z.string().max(256), z.unknown()),
      }),
    )
    .max(1_000_000),
  statuses: z.record(z.string().max(16), z.number().int().min(0)),
});

/**
 * A runner for `verifyChange` and `baselineOf` that puts the copy of the shop in the sandbox: its
 * tests and its traffic each run in a container of their own, with no network, a read-only view of
 * the copy and the limits of {@link SHOP_SANDBOX}. **This is the runner for code that a model wrote**
 * (invariant 8): nothing of the copy runs on this machine, which does not start it, parse it or
 * open a path that it names.
 *
 * What comes out is untrusted and read in one place. A run that ends with anything but exit 0, that
 * ran out of time, memory or output, or whose last line is not what the script prints, is the
 * copy's doing and becomes a {@link HarnessError} with a fixed sentence (`unrunnable` in
 * `verifyChange`); what the run printed is never put in an error. A failure of the host's own (no
 * sandbox, a sandbox that could not start, a copy that could not be staged) is a
 * {@link ShopSandboxError}, which is not a verdict on the change and is not caught as one.
 *
 * **What this does not do:** it contains the copy, it does not make the answer tamper-proof. The
 * traffic script imports the copy into its own process, so a change can print the line that the
 * host reads, or change what the shop says about itself. That is the limit that a judgement by the
 * shop's own tests and telemetry has with any runner.
 */
export function createSandboxRunner(options: SandboxRunnerOptions): ShopRunner {
  const limits = { ...SHOP_SANDBOX.limits, ...loweredLimits(options.limits) };
  return async (directory: string, seed: number): Promise<Evaluation> => {
    if (!Number.isSafeInteger(seed) || seed < 0) {
      throw new RangeError("the seed is a whole number that is not negative");
    }
    await checkSandbox(options);
    let staged;
    try {
      staged = await stageShop(options.workspaceRoot, directory);
    } catch (error) {
      if (error instanceof StagingError) throw new ShopSandboxError("staging_failed");
      throw error;
    }
    let evaluation: Evaluation | undefined;
    let failure: Error | undefined;
    try {
      const [tests, traffic] = await Promise.allSettled([
        runScript(options, limits, staged.directory, STAGED.testsScript, []),
        runScript(options, limits, staged.directory, STAGED.trafficScript, [String(seed)]),
      ]);
      failure = firstFailure([tests, traffic]);
      if (failure === undefined && tests.status === "fulfilled" && traffic.status === "fulfilled") {
        evaluation = evaluationOf(tests.value, traffic.value);
      }
    } catch (error) {
      failure = error instanceof Error ? error : new ShopSandboxError("sandbox_failed");
    }
    let removed = true;
    try {
      await staged.cleanup();
    } catch {
      removed = false;
    }
    // Reported even when something else failed first: the directory holds a copy of what was judged.
    if (!removed) throw new ShopSandboxError("cleanup_failed");
    if (failure !== undefined) throw failure;
    if (evaluation === undefined) throw new ShopSandboxError("sandbox_failed");
    return evaluation;
  };
}

/** The host's own failures outrank the copy's, so that a broken sandbox is never read as a bad change. */
function firstFailure(settled: readonly PromiseSettledResult<unknown>[]): Error | undefined {
  const reasons: Error[] = [];
  for (const one of settled) {
    if (one.status !== "rejected") continue;
    const reason: unknown = one.reason;
    reasons.push(reason instanceof Error ? reason : new ShopSandboxError("sandbox_failed"));
  }
  return reasons.find((reason) => !(reason instanceof HarnessError)) ?? reasons[0];
}

async function checkSandbox(options: SandboxRunnerOptions): Promise<void> {
  const availability = await options.driver.availability().catch(() => undefined);
  if (availability === undefined || !availability.available) {
    throw new ShopSandboxError("sandbox_unavailable");
  }
  if (!isolationAtLeast(options.driver.isolation, options.minimumIsolation)) {
    throw new ShopSandboxError("sandbox_too_weak");
  }
}

/** The limits that a caller asked for, if every one is at or below what is written here. */
function loweredLimits(asked: Partial<ShopSandboxLimits> | undefined): Partial<ShopSandboxLimits> {
  const kept: Partial<ShopSandboxLimits> = {};
  for (const key of Object.keys(SHOP_SANDBOX.limits) as (keyof ShopSandboxLimits)[]) {
    const value = asked?.[key];
    if (value === undefined) continue;
    if (!(value <= SHOP_SANDBOX.limits[key])) {
      throw new RangeError(`the limit ${key} can be lowered and not raised`);
    }
    kept[key] = value;
  }
  return kept;
}

async function runScript(
  options: SandboxRunnerOptions,
  limits: ShopSandboxLimits,
  sourceDirectory: string,
  script: string,
  args: readonly string[],
): Promise<unknown> {
  let request;
  try {
    request = validateRunRequest(
      {
        policy: {
          image: options.image,
          limits,
          mounts: {
            source: { containerPath: SHOP_SANDBOX.sourcePath },
            scratch: { containerPath: SHOP_SANDBOX.scratchPath, sizeMb: SHOP_SANDBOX.scratchMb },
          },
          network: { mode: "none" },
        },
        command: [
          "node",
          `${SHOP_SANDBOX.sourcePath}/${STAGED.harness}/${script}`,
          `${SHOP_SANDBOX.sourcePath}/${STAGED.shop}`,
          ...args,
        ],
        sourceDirectory,
      },
      { workspaceRoot: options.workspaceRoot },
    );
  } catch {
    // The request is made from values that are written here and an image and a folder from the
    // caller. A refusal is a mistake in one of those, and its text names fields and not values.
    throw new ShopSandboxError("sandbox_failed");
  }
  let result: SandboxResult;
  try {
    result = await options.driver.run(request);
  } catch (error) {
    if (error instanceof SandboxError && error.code === "unavailable") {
      throw new ShopSandboxError("sandbox_unavailable");
    }
    throw new ShopSandboxError("sandbox_failed");
  }
  return lastLineOf(script, result);
}

/** What an ended run means. Its text is parsed and checked, and never put in an error. */
function lastLineOf(script: string, result: SandboxResult): unknown {
  switch (result.outcome) {
    case "timed_out":
      throw new HarnessError(script, null, "timed out");
    case "out_of_memory":
      throw new HarnessError(script, null, "ran out of memory");
    case "output_limit_exceeded":
      throw new HarnessError(script, null, "printed more than is allowed");
    case "exited":
      break;
  }
  if (result.exitCode !== 0) throw new HarnessError(script, result.exitCode, "failed");
  if (result.stdoutTruncated) throw new HarnessError(script, 0, "printed more than is allowed");
  try {
    return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") as unknown;
  } catch {
    throw new HarnessError(script, 0, "its last line of output is not JSON");
  }
}

function evaluationOf(testsLine: unknown, trafficLine: unknown): Evaluation {
  const tests = testsAnswer.safeParse(testsLine);
  if (!tests.success) throw new HarnessError(STAGED.testsScript, 0, "its answer was rejected");
  const traffic = trafficAnswer.safeParse(trafficLine);
  if (!traffic.success) throw new HarnessError(STAGED.trafficScript, 0, "its answer was rejected");
  return {
    tests: tests.data.tests,
    failing: tests.data.tests
      .filter((test) => test.status === "failed")
      .map((test) => `${test.file} > ${test.name}`),
    findings: detectAll(traffic.data.events),
    statuses: traffic.data.statuses,
  };
}
