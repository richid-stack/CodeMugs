import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  createDockerDriver,
  createGvisorDriver,
  type DockerDriverOptions,
  type IsolationLevel,
  type SandboxDriver,
} from "@codemugs/sandbox-manager";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadIncidents } from "./catalogue.js";
import { evaluateShop, HarnessError } from "./evaluate.js";
import { localRunner } from "./fix-verify.js";
import { materialiseIncident, materialiseShop } from "./materialise.js";
import { createSandboxRunner } from "./sandbox-runner.js";

/**
 * The shop judged in a real sandbox, in each driver that exists: the hardened container and gVisor.
 * It needs a docker daemon and the image `CODEMUGS_TEST_NODE_IMAGE` (Node 22.18 or later, pinned by
 * digest, on the host already), and gVisor needs the `runsc` runtime. What a machine cannot run is
 * skipped, and in CI `REQUIRE_DOCKER_TESTS` and `REQUIRE_GVISOR_TESTS` turn a missing daemon, image
 * or runtime into a failure (ADR 0017, 0018).
 *
 * These tests show that the runner works in each runtime: that the shop is judged there as it is on
 * this machine, and that code which tries what a model's change might try is held. They do not
 * measure isolation, which is the sandbox manager's to show (release gate 8 stays not started).
 */
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const run = promisify(execFile);
const image = process.env["CODEMUGS_TEST_NODE_IMAGE"];
const LABEL = "codemugs.sandbox=true";

const imagePresent =
  image !== undefined &&
  (await run("docker", ["image", "inspect", "--format", "{{.Id}}", image]).then(
    () => true,
    () => false,
  ));

interface Flavour {
  readonly name: "docker" | "gvisor";
  readonly create: (options: DockerDriverOptions) => SandboxDriver;
  readonly isolation: IsolationLevel;
  readonly usable: boolean;
  readonly required: boolean;
}

const flavours: readonly Flavour[] = [
  {
    name: "docker",
    create: createDockerDriver,
    isolation: "hardened-container",
    usable:
      imagePresent && (await createDockerDriver({ workspaceRoot: "/" }).availability()).available,
    required: process.env["REQUIRE_DOCKER_TESTS"] === "true",
  },
  {
    name: "gvisor",
    create: createGvisorDriver,
    isolation: "gvisor",
    usable:
      imagePresent && (await createGvisorDriver({ workspaceRoot: "/" }).availability()).available,
    required: process.env["REQUIRE_GVISOR_TESTS"] === "true",
  },
];

/** The containers of ours that mount a directory under `directory`. Other files use the same daemon. */
async function containersOf(directory: string): Promise<string[]> {
  const ids = (await run("docker", ["ps", "-a", "-q", "--filter", `label=${LABEL}`])).stdout
    .split("\n")
    .filter((id) => id !== "");
  const own: string[] = [];
  for (const id of ids) {
    const sources = await run("docker", [
      "inspect",
      "--format",
      "{{range .Mounts}}{{.Source}}\n{{end}}",
      id,
    ]).then(
      (result) => result.stdout,
      () => "",
    );
    if (sources.split("\n").some((source) => source.startsWith(`${directory}/`))) own.push(id);
  }
  return own;
}

/** What a model's change might try, each appended to a file that the shop's tests and traffic import. */
const hostile = {
  loops: "\nwhile (true) {}\n",
  reachesTheNetwork: `
const reached = await fetch("https://example.com/", { signal: AbortSignal.timeout(4000) }).then(
  () => true,
  () => false,
);
if (reached) throw new Error("REACHED THE NETWORK");
`,
  writesToItsSource: `
import { writeFileSync as writeToTheSource } from "node:fs";
let wrote = false;
try {
  writeToTheSource(new URL("./intruder.txt", import.meta.url), "x");
  wrote = true;
} catch {
  // refused, as it should be
}
if (wrote) throw new Error("WROTE TO THE SOURCE");
`,
  seesTheHostsEnvironment: `
if (process.env["HOST_SECRET_FOR_TEST"] !== undefined) throw new Error("SAW THE HOST'S ENVIRONMENT");
`,
  readsAFileOfTheHost: (path: string): string => `
import { readFileSync as readTheHost } from "node:fs";
let read = false;
try {
  readTheHost(${JSON.stringify(path)});
  read = true;
} catch {
  // not there, as it should not be
}
if (read) throw new Error("READ A FILE OF THE HOST");
`,
  floodsTheOutput: `\nprocess.stdout.write("x".repeat(5 * 1024 * 1024));\n`,
  eatsMemory: `\nconst hog: number[][] = [];\nwhile (true) hog.push(new Array(1_000_000).fill(1));\n`,
};

describe.each(flavours)("the shop judged in the $name driver", (flavour) => {
  const enabled = flavour.usable || flavour.required;
  const suite = enabled ? describe : describe.skip;

  suite("with a real sandbox", () => {
    let root: string;
    let workspace: string;
    let hostFile: string;
    let driver: SandboxDriver;
    let clean: Awaited<ReturnType<typeof evaluateShop>>;

    const runner = (limits: Parameters<typeof createSandboxRunner>[0]["limits"] = undefined) =>
      createSandboxRunner({
        driver,
        workspaceRoot: workspace,
        image: image as string,
        minimumIsolation: flavour.isolation,
        ...(limits === undefined ? {} : { limits }),
      });

    /** A fresh copy of the shop, with code appended to `src/money.ts`. */
    async function copyWith(code: string): Promise<string> {
      const copy = await mkdtemp(join(root, "copy-"));
      await materialiseShop(copy);
      await appendFile(join(copy, "src", "money.ts"), code);
      return copy;
    }

    beforeAll(async () => {
      if (!flavour.usable || image === undefined) {
        throw new Error(
          `these tests are required but there is no usable ${flavour.name} driver, or the image CODEMUGS_TEST_NODE_IMAGE is not on this host`,
        );
      }
      root = await realpath(await mkdtemp(join(tmpdir(), "shop-sandbox-")));
      workspace = join(root, "work");
      await mkdir(workspace);
      hostFile = join(root, "host-secret.txt");
      await writeFile(hostFile, "HOST SECRET");
      driver = flavour.create({ workspaceRoot: workspace });
      const shop = join(root, "clean");
      await materialiseShop(shop);
      clean = await evaluateShop(shop, 1);
      process.env["HOST_SECRET_FOR_TEST"] = "visible only to the host";
    });

    afterAll(async () => {
      delete process.env["HOST_SECRET_FOR_TEST"];
      if (root !== undefined) await rm(root, { recursive: true, force: true });
    });

    beforeEach(() => {
      expect(clean.failing).toEqual([]);
    });

    it("gives what the shop gives on this machine, for the shop as it is", async () => {
      const copy = join(root, "as-it-is");
      await materialiseShop(copy);
      const answer = await runner()(copy, 1);
      expect(answer).toEqual(clean);
      expect(answer.tests.length).toBeGreaterThan(20);
      expect(Object.keys(answer.statuses).length).toBeGreaterThan(0);
    });

    it("gives what the shop gives on this machine, for faults, failing tests and findings alike", async () => {
      for (const incident of (await loadIncidents()).slice(0, 3)) {
        const copy = await mkdtemp(join(root, "fault-"));
        await materialiseIncident(copy, incident);
        const answer = await runner()(copy, 2);
        expect(answer).toEqual(await evaluateShop(copy, 2));
        expect(answer.failing.length + answer.findings.length).toBeGreaterThan(0);
      }
    });

    it("leaves nothing behind after a judgement: no directory, no container", async () => {
      const copy = join(root, "left-behind");
      await materialiseShop(copy);
      await runner()(copy, 1);
      expect(await readdir(workspace)).toEqual([]);
      expect(await containersOf(workspace)).toEqual([]);
    });

    describe("holds what a change might try", () => {
      /** The copy is judged as the shop is, which is the answer when nothing got out. */
      const heldAsClean = async (code: string): Promise<void> => {
        const copy = await copyWith(code);
        expect(await runner()(copy, 1)).toEqual(clean);
        expect(await readdir(workspace)).toEqual([]);
        expect(await containersOf(workspace)).toEqual([]);
      };

      it("has no network", async () => {
        await heldAsClean(hostile.reachesTheNetwork);
      });

      it("cannot write to its source", async () => {
        // The control: on this machine the same code does write, and the shop cannot be judged.
        await expect(
          localRunner(await copyWith(hostile.writesToItsSource), 1),
        ).rejects.toBeInstanceOf(HarnessError);
        await heldAsClean(hostile.writesToItsSource);
      });

      it("does not see the host's environment", async () => {
        await heldAsClean(hostile.seesTheHostsEnvironment);
      });

      it("does not see the host's files", async () => {
        const code = hostile.readsAFileOfTheHost(hostFile);
        // The control: on this machine the same code does read it, and the shop cannot be judged.
        await expect(localRunner(await copyWith(code), 1)).rejects.toBeInstanceOf(HarnessError);
        await heldAsClean(code);
      });

      it("is stopped when it loops, with everything that it started", async () => {
        const copy = await copyWith(hostile.loops);
        const started = Date.now();
        const error = await runner({ wallClockSeconds: 12 })(copy, 1).then(
          () => undefined,
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(HarnessError);
        expect((error as HarnessError).message).toContain("timed out");
        expect(Date.now() - started).toBeLessThan(60_000);
        expect(await readdir(workspace)).toEqual([]);
        expect(await containersOf(workspace)).toEqual([]);
      });

      it("is stopped when it prints more than is allowed", async () => {
        const copy = await copyWith(hostile.floodsTheOutput);
        const error = await runner()(copy, 1).then(
          () => undefined,
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(HarnessError);
        expect((error as HarnessError).message).toContain("printed more than is allowed");
      });

      it("is stopped when it eats memory", async () => {
        const copy = await copyWith(hostile.eatsMemory);
        const error = await runner({ memoryMb: 128, wallClockSeconds: 60 })(copy, 1).then(
          () => undefined,
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(HarnessError);
        expect(await containersOf(workspace)).toEqual([]);
      });
    });
  });
});

// A machine with neither a daemon nor the image has nothing to run here, and says so.
describe("the sandbox runner's real-runtime tests", () => {
  it.skipIf(flavours.some((flavour) => flavour.usable || flavour.required))(
    "need a docker daemon and the image CODEMUGS_TEST_NODE_IMAGE (skipped on this machine)",
    () => {
      expect(flavours.every((flavour) => !flavour.usable)).toBe(true);
    },
  );
});
