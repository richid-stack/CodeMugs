import type { Dirent, Stats } from "node:fs";
import type * as Fs from "node:fs/promises";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StagingError, stageShop } from "./sandbox-stage.js";

/**
 * What a copy can do between the moment the host reads a directory and the moment it opens a file
 * in it: swap the file for a link, or make it grow. A test cannot win such a race, so the calls of
 * the file system are replaced by ones that lose it on purpose: a link that the listing calls a file,
 * and a file whose size was measured as smaller than it is.
 */
const hooks = vi.hoisted(() => ({
  listAsFiles: false,
  measureAsOneByte: "",
  opened: 0,
  closed: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  return {
    ...real,
    readdir: async (...args: Parameters<typeof real.readdir>) => {
      const entries = await (real.readdir as (...more: unknown[]) => Promise<Dirent[]>)(...args);
      if (!hooks.listAsFiles) return entries;
      return entries.map((entry) =>
        entry.isSymbolicLink()
          ? ({
              name: entry.name,
              isFile: () => true,
              isDirectory: () => false,
            } as unknown as Dirent)
          : entry,
      );
    },
    open: async (path: string, flags: number) => {
      const handle = await real.open(path, flags);
      hooks.opened += 1;
      return {
        stat: async () =>
          path.endsWith(hooks.measureAsOneByte) && hooks.measureAsOneByte !== ""
            ? ({ isFile: () => true, size: 1 } as unknown as Stats)
            : await handle.stat(),
        readFile: async () => await handle.readFile(),
        close: async () => {
          hooks.closed += 1;
          await handle.close();
        },
      };
    },
  };
});

let root: string;
let workspace: string;
let shop: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "stage-race-")));
  workspace = join(root, "work");
  shop = join(root, "shop");
  await mkdir(workspace);
  await mkdir(shop);
  hooks.listAsFiles = false;
  hooks.measureAsOneByte = "";
  hooks.opened = 0;
  hooks.closed = 0;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("a copy that changes while it is staged", () => {
  it("is not followed when a file of the listing has become a link: the link is refused and its target is not copied", async () => {
    await writeFile(join(root, "outside.txt"), "SECRET");
    await symlink(join(root, "outside.txt"), join(shop, "was-a-file.txt"));
    hooks.listAsFiles = true;
    const error = await stageShop(workspace, shop).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(StagingError);
    expect(await readdir(workspace)).toEqual([]);
  });

  it("is refused when a file is bigger than it was measured, and nothing is left", async () => {
    await writeFile(join(shop, "grows.txt"), "0123456789");
    hooks.measureAsOneByte = "grows.txt";
    const error = await stageShop(workspace, shop).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(StagingError);
    expect(await readdir(workspace)).toEqual([]);
  });

  it("is staged when the same file is measured as it is, which shows that the doubles are not the cause", async () => {
    await writeFile(join(shop, "grows.txt"), "0123456789");
    const staged = await stageShop(workspace, shop);
    try {
      expect(await readFile(join(staged.directory, "shop", "grows.txt"), "utf8")).toBe(
        "0123456789",
      );
    } finally {
      await staged.cleanup();
    }
  });

  it("has every file that it opened closed again, whether it was staged or refused", async () => {
    await writeFile(join(shop, "a.txt"), "a");
    await writeFile(join(shop, "grows.txt"), "0123456789");
    hooks.measureAsOneByte = "grows.txt";
    await stageShop(workspace, shop).then(
      () => undefined,
      () => undefined,
    );
    expect(hooks.opened).toBeGreaterThan(0);
    expect(hooks.closed).toBe(hooks.opened);
    hooks.measureAsOneByte = "";
    hooks.opened = 0;
    hooks.closed = 0;
    const staged = await stageShop(workspace, shop);
    await staged.cleanup();
    expect(hooks.opened).toBeGreaterThan(2);
    expect(hooks.closed).toBe(hooks.opened);
  });
});
