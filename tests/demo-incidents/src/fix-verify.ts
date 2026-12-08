import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChangedFile } from "@codemugs/change-proposal";
import { evaluateShop, HarnessError, type Evaluation } from "./evaluate.js";
import { materialiseIncident } from "./materialise.js";
import { editSchema, type Incident } from "./schema.js";

/**
 * What a change to a copy of the shop came to, judged by the shop's own tests and detectors and by
 * nothing that the model said (invariant 5: validation independent of the agent that made the change).
 *
 * - `fixed`: every test of the shop passes and no detector finds anything in the traffic.
 * - `left_broken`: nothing that worked before is broken, and the fault is still there: a test that
 *   failed still fails, or a detector still finds something.
 * - `broke_other`: something that worked before does not now: a test that passed fails, or a detector
 *   that found nothing finds something. This is so even if the fault itself is gone.
 * - `unrunnable`: the shop's tests or its traffic could not be run at all with the change in (it does
 *   not load, or it hangs).
 */
export const VERIFICATION_OUTCOMES = ["fixed", "left_broken", "broke_other", "unrunnable"] as const;
export type VerificationOutcome = (typeof VERIFICATION_OUTCOMES)[number];

export interface Verification {
  readonly outcome: VerificationOutcome;
  /** `file > name` of each test that passed before and fails now. Names of the shop's own tests. */
  readonly newlyFailing: readonly string[];
  /** Each test that failed before and still does. */
  readonly stillFailing: readonly string[];
  /** The detectors that find something in the traffic after the change. */
  readonly detectorsAfter: readonly string[];
}

/**
 * Judges a copy of the shop: runs its tests and its traffic and applies its detectors. The copy is a
 * directory that is not the caller's, so a runner is free to put things in it.
 */
export type ShopRunner = (directory: string, seed: number) => Promise<Evaluation>;

/**
 * Runs the copy as a child process of this one, with plain Node and no environment (`evaluateShop`).
 * **That is on this machine, next to whatever this process can reach, so it is only for code that this
 * repository wrote: the reference fixes and the scripted models of the tests.** Code that a model wrote
 * must not run here (invariant 8: nothing built from outside this repository runs outside the sandbox),
 * and in a run with a real model it could read the keys of the process that started it. A runner that
 * puts the copy in the sandbox is the thing that a live run needs, and it is not built yet.
 */
export const localRunner: ShopRunner = (directory, seed) => evaluateShop(directory, seed);

/** What the faulty copy of an incident is like before any change: the thing that a change is compared with. */
export async function baselineOf(
  incident: Pick<Incident, "edits">,
  runner: ShopRunner,
  seed = 1,
): Promise<Evaluation> {
  const directory = await mkdtemp(join(tmpdir(), "fix-baseline-"));
  try {
    await materialiseIncident(directory, incident);
    return await runner(directory, seed);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const unique = (values: readonly string[]): string[] => [...new Set(values)];

/** Says what a change came to, from what the copy was like before and after. */
export function classify(before: Evaluation, after: Evaluation): Verification {
  const failedBefore = new Set(before.failing);
  const detectorsBefore = new Set<string>(before.findings.map((finding) => finding.detector));
  const newlyFailing = after.failing.filter((name) => !failedBefore.has(name));
  const stillFailing = after.failing.filter((name) => failedBefore.has(name));
  const detectorsAfter = unique(after.findings.map((finding) => finding.detector));
  const newDetectors = detectorsAfter.filter((name) => !detectorsBefore.has(name));
  const outcome: VerificationOutcome =
    newlyFailing.length > 0 || newDetectors.length > 0
      ? "broke_other"
      : after.failing.length === 0 && detectorsAfter.length === 0
        ? "fixed"
        : "left_broken";
  return { outcome, newlyFailing, stillFailing, detectorsAfter };
}

export interface VerifyOptions {
  /** What the faulty copy is like (`baselineOf`). */
  readonly before: Evaluation;
  readonly runner: ShopRunner;
  /** Which day of traffic. It has to be the one that the baseline was made with. Default 1. */
  readonly seed?: number;
}

/**
 * Puts a change into a fresh copy of the shop with the fault of `incident` in it, runs the copy, and
 * says what came of it. `files` are the whole files as the change would leave them, as the proposal
 * gives them. A path that is not a source file of the shop is a mistake of the caller's and throws.
 */
export async function verifyChange(
  incident: Pick<Incident, "edits">,
  files: readonly ChangedFile[],
  options: VerifyOptions,
): Promise<Verification> {
  for (const file of files) {
    // The same shape as the paths that an incident's edits are allowed, so that a change cannot write outside `src`.
    if (!editSchema.shape.file.safeParse(file.path).success) {
      throw new RangeError("a changed file is a source file of the shop");
    }
  }
  const directory = await mkdtemp(join(tmpdir(), "fix-verify-"));
  try {
    await materialiseIncident(directory, incident);
    for (const file of files) {
      const target = join(directory, file.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.content);
    }
    let after: Evaluation;
    try {
      after = await options.runner(directory, options.seed ?? 1);
    } catch (error) {
      // A process that could not run, or did not finish, is the change's doing and not a test that failed.
      if (error instanceof HarnessError) {
        return { outcome: "unrunnable", newlyFailing: [], stillFailing: [], detectorsAfter: [] };
      }
      throw error;
    }
    return classify(options.before, after);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
