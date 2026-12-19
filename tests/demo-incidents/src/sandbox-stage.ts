import { constants } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Where the things of a run are, relative to the directory that the sandbox sees. */
export const STAGED = Object.freeze({
  /** The two scripts of this package that run the shop's tests and send it traffic. */
  harness: "harness",
  /** The copy of the shop that is being judged. */
  shop: "shop",
  testsScript: "run-tests.ts",
  trafficScript: "run-traffic.ts",
});

/** What the host will copy for one judgement. The demo shop is about 17 files and 100 KB. */
export const STAGING_LIMITS = Object.freeze({
  entries: 2_000,
  bytes: 16 * 1_048_576,
  depth: 16,
});

const DIRECTORY_MODE = 0o755;
const FILE_MODE = 0o644;

const HARNESS_SOURCE = fileURLToPath(new URL("../traffic/", import.meta.url));

/** Why a copy could not be staged. A fixed sentence for the code, and nothing of what was copied. */
export class StagingError extends Error {
  constructor() {
    super("the copy of the shop could not be staged for the sandbox");
    this.name = "StagingError";
  }
}

export interface Staged {
  /** The directory that the sandbox is shown, read-only: `harness/`, `shop/` and a `package.json`. */
  readonly directory: string;
  /** Removes it. It throws if it cannot, because the directory holds a copy of what was judged. */
  cleanup(): Promise<void>;
}

interface Budget {
  entries: number;
  bytes: number;
}

/**
 * Makes the directory that the sandbox is shown: the two scripts, the copy of the shop and a
 * `package.json` that says the scripts are modules. It is made under the sandbox manager's workspace
 * and is removed when the run ends.
 *
 * **The host only copies bytes.** It does not run, parse or open a path that the copy names: a file
 * is opened without following a link, anything that is not a file or a directory (a link, a pipe, a
 * socket, a device) stops the staging, and the copy is bounded in entries, in bytes and in depth.
 * The files are made readable by everyone, because the run's user is drawn at random and owns
 * nothing, and the scripts sit beside the copy and not in it, so nothing in the copy can name them.
 */
export async function stageShop(workspaceRoot: string, shopDirectory: string): Promise<Staged> {
  let directory: string;
  try {
    directory = await mkdtemp(join(resolve(workspaceRoot), "shop-"));
  } catch {
    throw new StagingError();
  }
  const cleanup = async (): Promise<void> => {
    await rm(directory, { recursive: true, force: true });
  };
  try {
    await chmod(directory, DIRECTORY_MODE);
    await writeFile(join(directory, "package.json"), '{"type":"module"}\n', {
      flag: "wx",
      mode: FILE_MODE,
    });
    await chmod(join(directory, "package.json"), FILE_MODE);
    const harness = join(directory, STAGED.harness);
    await mkdir(harness, { mode: DIRECTORY_MODE });
    await chmod(harness, DIRECTORY_MODE);
    const budget: Budget = { entries: 0, bytes: 0 };
    for (const script of [STAGED.testsScript, STAGED.trafficScript]) {
      await copyFile(join(HARNESS_SOURCE, script), join(harness, script), budget);
    }
    const shop = join(directory, STAGED.shop);
    await mkdir(shop, { mode: DIRECTORY_MODE });
    await chmod(shop, DIRECTORY_MODE);
    await copyTree(resolve(shopDirectory), shop, budget, 0);
  } catch {
    await cleanup().catch(() => undefined);
    throw new StagingError();
  }
  return { directory, cleanup };
}

async function copyTree(from: string, to: string, budget: Budget, depth: number): Promise<void> {
  if (depth > STAGING_LIMITS.depth) throw new StagingError();
  for (const entry of await readdir(from, { withFileTypes: true })) {
    budget.entries += 1;
    if (budget.entries > STAGING_LIMITS.entries) throw new StagingError();
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) {
      await mkdir(target, { mode: DIRECTORY_MODE });
      await chmod(target, DIRECTORY_MODE);
      await copyTree(source, target, budget, depth + 1);
    } else if (entry.isFile()) {
      await copyFile(source, target, budget);
    } else {
      throw new StagingError();
    }
  }
}

async function copyFile(from: string, to: string, budget: Budget): Promise<void> {
  // O_NOFOLLOW: a path that was a file when the directory was read and a link now is not followed.
  const handle = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new StagingError();
    budget.bytes += stat.size;
    if (budget.bytes > STAGING_LIMITS.bytes) throw new StagingError();
    const content = await handle.readFile();
    // A file that grew after it was measured is not copied: the budget was for its size.
    if (content.length > stat.size) throw new StagingError();
    await writeFile(to, content, { flag: "wx", mode: FILE_MODE });
    await chmod(to, FILE_MODE);
  } finally {
    await handle.close();
  }
}
