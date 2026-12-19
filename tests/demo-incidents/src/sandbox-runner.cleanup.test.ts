import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxDriver } from "@codemugs/sandbox-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HarnessError } from "./evaluate.js";
import type * as StageModule from "./sandbox-stage.js";
import { createSandboxRunner, ShopSandboxError } from "./sandbox-runner.js";

// A working copy that cannot be removed is a failure of its own, whatever else happened, so the
// staging is replaced by one whose cleanup fails.
vi.mock("./sandbox-stage.js", async (importOriginal) => {
  const original = await importOriginal<typeof StageModule>();
  return {
    ...original,
    stageShop: async (workspaceRoot: string, shop: string) => {
      const staged = await original.stageShop(workspaceRoot, shop);
      return {
        directory: staged.directory,
        cleanup: async () => {
          await staged.cleanup();
          throw new Error("SECRET: the disk said so");
        },
      };
    },
  };
});

let root: string;
let workspace: string;
let shop: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "runner-cleanup-")));
  workspace = join(root, "work");
  shop = join(root, "shop");
  await mkdir(workspace);
  await mkdir(shop);
  await writeFile(join(shop, "a.ts"), "export {};\n");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const driver = (outcome: "ok" | "timed_out"): SandboxDriver => ({
  name: "stand-in",
  isolation: "gvisor",
  availability: () => Promise.resolve({ available: true }),
  run: (request) =>
    Promise.resolve({
      outcome: outcome === "ok" ? "exited" : "timed_out",
      exitCode: outcome === "ok" ? 0 : null,
      stdout: request.command[1]?.includes("run-tests")
        ? '{"files":0,"tests":[]}\n'
        : '{"events":[],"statuses":{}}\n',
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 1,
    }),
});

async function failureOf(outcome: "ok" | "timed_out"): Promise<unknown> {
  const runner = createSandboxRunner({
    driver: driver(outcome),
    workspaceRoot: workspace,
    image: `docker.io/library/node@sha256:${"a".repeat(64)}`,
    minimumIsolation: "gvisor",
  });
  return await runner(shop, 1).then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("a working copy that cannot be removed", () => {
  it("is a failure of its own after a judgement that went well, saying nothing of why", async () => {
    const error = await failureOf("ok");
    expect(error).toBeInstanceOf(ShopSandboxError);
    expect((error as ShopSandboxError).code).toBe("cleanup_failed");
    expect(JSON.stringify(error)).not.toContain("SECRET");
    expect((error as Error).message).not.toContain("SECRET");
  });

  it("is reported even when the copy did not run, because the directory holds a copy of what was judged", async () => {
    const error = await failureOf("timed_out");
    expect(error).toBeInstanceOf(ShopSandboxError);
    expect(error).not.toBeInstanceOf(HarnessError);
    expect((error as ShopSandboxError).code).toBe("cleanup_failed");
  });
});
