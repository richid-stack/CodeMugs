import { execFileSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SHOP_DIRECTORY } from "./materialise.js";
import { STAGED, STAGING_LIMITS, StagingError, stageShop } from "./sandbox-stage.js";

const TRAFFIC = fileURLToPath(new URL("../traffic/", import.meta.url));

let root: string;
let workspace: string;
let shop: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "stage-test-")));
  workspace = join(root, "work");
  shop = join(root, "shop");
  await mkdir(workspace);
  await mkdir(shop);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Every path under a directory, with what it is, in order. */
async function listing(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of (await readdir(directory, { recursive: true })).sort()) {
    const info = await lstat(join(directory, name));
    found.push(`${info.isDirectory() ? "d" : info.isFile() ? "f" : "?"} ${name}`);
  }
  return found;
}

async function refused(directory: string = shop): Promise<unknown> {
  return await stageShop(workspace, directory).then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("what is staged", () => {
  it("is the two scripts, the copy of the shop and a package.json that says modules", async () => {
    const staged = await stageShop(workspace, SHOP_DIRECTORY);
    try {
      expect(relative(workspace, staged.directory)).toMatch(/^shop-[A-Za-z0-9]{6}$/);
      expect(await readdir(staged.directory)).toEqual(
        [STAGED.harness, "package.json", STAGED.shop].sort(),
      );
      expect(await readFile(join(staged.directory, "package.json"), "utf8")).toBe(
        '{"type":"module"}\n',
      );
      for (const script of [STAGED.testsScript, STAGED.trafficScript]) {
        expect(await readFile(join(staged.directory, STAGED.harness, script))).toEqual(
          await readFile(join(TRAFFIC, script)),
        );
      }
      expect(await readdir(join(staged.directory, STAGED.harness))).toHaveLength(2);
      expect(await listing(join(staged.directory, STAGED.shop))).toEqual(
        await listing(SHOP_DIRECTORY),
      );
    } finally {
      await staged.cleanup();
    }
  });

  it("copies the bytes of every file as they are, whatever the name", async () => {
    await mkdir(join(shop, "src"));
    await writeFile(join(shop, "src", "a b\nc.ts"), "export const a = 1;\n");
    await writeFile(join(shop, "binary.bin"), Buffer.from([0, 255, 10, 13, 128]));
    const staged = await stageShop(workspace, shop);
    try {
      const copy = join(staged.directory, STAGED.shop);
      expect(await readFile(join(copy, "src", "a b\nc.ts"), "utf8")).toBe("export const a = 1;\n");
      expect(await readFile(join(copy, "binary.bin"))).toEqual(Buffer.from([0, 255, 10, 13, 128]));
    } finally {
      await staged.cleanup();
    }
  });

  it("makes everything readable by the run's user, whatever the umask of the host", async () => {
    await mkdir(join(shop, "src"));
    await writeFile(join(shop, "src", "a.ts"), "x", { mode: 0o600 });
    const before = process.umask(0o077);
    let staged;
    try {
      staged = await stageShop(workspace, shop);
    } finally {
      process.umask(before);
    }
    try {
      const modes = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;
      expect(await modes(staged.directory)).toBe(0o755);
      expect(await modes(join(staged.directory, "package.json"))).toBe(0o644);
      expect(await modes(join(staged.directory, STAGED.harness))).toBe(0o755);
      expect(await modes(join(staged.directory, STAGED.harness, STAGED.testsScript))).toBe(0o644);
      expect(await modes(join(staged.directory, STAGED.shop))).toBe(0o755);
      expect(await modes(join(staged.directory, STAGED.shop, "src"))).toBe(0o755);
      expect(await modes(join(staged.directory, STAGED.shop, "src", "a.ts"))).toBe(0o644);
    } finally {
      await staged.cleanup();
    }
  });

  it("is under an absolute directory, whether the workspace and the copy are given as relative paths or not", async () => {
    await writeFile(join(shop, "a.ts"), "x");
    const staged = await stageShop(
      relative(process.cwd(), workspace),
      relative(process.cwd(), shop),
    );
    try {
      expect(isAbsolute(staged.directory)).toBe(true);
      expect(staged.directory.startsWith(`${workspace}/`)).toBe(true);
      expect(await readFile(join(staged.directory, STAGED.shop, "a.ts"), "utf8")).toBe("x");
    } finally {
      await staged.cleanup();
    }
  });

  it("is a directory of its own for each staging, removed by its cleanup, and by nothing else", async () => {
    const one = await stageShop(workspace, shop);
    const two = await stageShop(workspace, shop);
    expect(one.directory).not.toBe(two.directory);
    await one.cleanup();
    expect((await readdir(workspace)).length).toBe(1);
    await two.cleanup();
    expect(await readdir(workspace)).toEqual([]);
    await one.cleanup(); // twice is not an error
  });
});

describe("what is refused", () => {
  const nothingLeft = async (): Promise<void> => {
    expect(await readdir(workspace)).toEqual([]);
  };

  it("a link to a file, a link to a directory, and a link that leads nowhere", async () => {
    await writeFile(join(root, "outside.txt"), "SECRET");
    await mkdir(join(root, "outside"));
    await writeFile(join(root, "outside", "inner.txt"), "SECRET");
    for (const [name, target] of [
      ["file-link", join(root, "outside.txt")],
      ["directory-link", join(root, "outside")],
      ["dangling-link", join(root, "nowhere")],
    ] as const) {
      await symlink(target, join(shop, name));
      expect(await refused()).toBeInstanceOf(StagingError);
      await nothingLeft();
      await rm(join(shop, name));
    }
  });

  it("a link inside a directory of the copy", async () => {
    await mkdir(join(shop, "src"));
    await symlink(join(root, "outside.txt"), join(shop, "src", "link.ts"));
    expect(await refused()).toBeInstanceOf(StagingError);
    await nothingLeft();
  });

  it("a pipe, which is neither a file nor a directory", async () => {
    execFileSync("mkfifo", [join(shop, "pipe")]);
    expect(await refused()).toBeInstanceOf(StagingError);
    await nothingLeft();
  });

  it("a copy that is not there, and a workspace that is not there", async () => {
    expect(await refused(join(root, "missing"))).toBeInstanceOf(StagingError);
    await nothingLeft();
    const error = await stageShop(join(root, "no-workspace"), shop).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(StagingError);
  });

  it("a copy of more entries than the limit, and accepts one of exactly the limit", async () => {
    // The limit is for the entries of the copy of the shop: the scripts and the package.json are not in it.
    await Promise.all(
      Array.from({ length: STAGING_LIMITS.entries }, (_, index) =>
        writeFile(join(shop, `f${index}`), ""),
      ),
    );
    const staged = await stageShop(workspace, shop);
    await staged.cleanup();
    await writeFile(join(shop, "one-more"), "");
    expect(await refused()).toBeInstanceOf(StagingError);
    await nothingLeft();
  }, 60_000);

  it("has the limits that are written here", () => {
    expect(STAGING_LIMITS).toEqual({ entries: 2_000, bytes: 16 * 1_048_576, depth: 16 });
  });

  it("a copy that is exactly the bytes of the limit is staged, with the two scripts counted in it, and one byte more is not", async () => {
    let scripts = 0;
    for (const script of [STAGED.testsScript, STAGED.trafficScript]) {
      scripts += (await stat(join(TRAFFIC, script))).size;
    }
    await writeFile(join(shop, "big.bin"), "");
    await truncate(join(shop, "big.bin"), STAGING_LIMITS.bytes - scripts);
    const staged = await stageShop(workspace, shop);
    await staged.cleanup();
    await truncate(join(shop, "big.bin"), STAGING_LIMITS.bytes - scripts + 1);
    expect(await refused()).toBeInstanceOf(StagingError);
    await nothingLeft();
  });

  it("a copy that is more bytes than the limit, without reading the file that is too large", async () => {
    await writeFile(join(shop, "big.bin"), "");
    await truncate(join(shop, "big.bin"), STAGING_LIMITS.bytes + 1);
    expect(await refused()).toBeInstanceOf(StagingError);
    await nothingLeft();
  });

  it("a copy that is nested deeper than the limit, and accepts one of exactly the limit", async () => {
    let path = shop;
    for (let level = 0; level < STAGING_LIMITS.depth; level += 1) {
      path = join(path, "d");
      await mkdir(path);
    }
    const staged = await stageShop(workspace, shop);
    await staged.cleanup();
    await mkdir(join(path, "d"));
    expect(await refused()).toBeInstanceOf(StagingError);
    await nothingLeft();
  });

  it.skipIf(process.getuid?.() === 0)("a file that cannot be read", async () => {
    await writeFile(join(shop, "secret.ts"), "x");
    await chmod(join(shop, "secret.ts"), 0o000);
    expect(await refused()).toBeInstanceOf(StagingError);
    await nothingLeft();
  });

  it("with a sentence that holds no path and none of what was in the copy", async () => {
    await symlink(join(root, "outside.txt"), join(shop, "SECRET-NAME"));
    const error = (await refused()) as StagingError;
    expect(error.message).toBe("the copy of the shop could not be staged for the sandbox");
    expect(error.name).toBe("StagingError");
    expect(JSON.stringify(error)).not.toContain("SECRET-NAME");
  });
});
