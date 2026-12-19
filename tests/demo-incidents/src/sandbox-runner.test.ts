import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  assertValidatedRequest,
  SandboxError,
  type IsolationLevel,
  type SandboxDriver,
  type SandboxResult,
  type SandboxRunRequest,
} from "@codemugs/sandbox-manager";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadIncidents } from "./catalogue.js";
import { evaluateShop, HarnessError } from "./evaluate.js";
import { materialiseIncident, materialiseShop } from "./materialise.js";
import {
  createSandboxRunner,
  SHOP_SANDBOX,
  ShopSandboxError,
  type SandboxRunnerOptions,
} from "./sandbox-runner.js";
import { STAGED } from "./sandbox-stage.js";
import type { Incident } from "./schema.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const exec = promisify(execFile);
const IMAGE = `docker.io/library/node@sha256:${"a".repeat(64)}`;

let root: string;
let workspace: string;
let shop: string;
let incidents: Incident[];

beforeAll(async () => {
  incidents = await loadIncidents();
});

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "runner-test-")));
  workspace = join(root, "work");
  shop = join(root, "shop");
  await materialiseShop(shop);
  await mkdir(workspace);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** What a run ended as, for a program that exited with 0 and printed `stdout`. */
function exited(stdout: string, more: Partial<SandboxResult> = {}): SandboxResult {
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

type Handler = (request: SandboxRunRequest) => SandboxResult | Promise<SandboxResult>;

interface StandIn extends SandboxDriver {
  readonly requests: SandboxRunRequest[];
  /** What the staged directory held at the time of each run, as `d` and `f` lines. */
  readonly seen: string[][];
}

function standIn(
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
const reallyRun: Handler = async (request) => {
  const mounted = request.sourceDirectory as string;
  const path = (item: string): string =>
    item.startsWith(`${SHOP_SANDBOX.sourcePath}/`)
      ? join(mounted, item.slice(SHOP_SANDBOX.sourcePath.length))
      : item;
  const [program, ...rest] = request.command;
  expect(program).toBe("node");
  const { stdout } = await exec(process.execPath, rest.map(path), {
    env: {},
    maxBuffer: 32 * 1_048_576,
  });
  return exited(stdout);
};

function runnerOf(driver: SandboxDriver, more: Partial<SandboxRunnerOptions> = {}) {
  return createSandboxRunner({
    driver,
    workspaceRoot: workspace,
    image: IMAGE,
    minimumIsolation: "gvisor",
    ...more,
  });
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

const TESTS_LINE = JSON.stringify({
  files: 1,
  tests: [{ file: "a.test.ts", name: "adds", status: "passed" }],
});
const TRAFFIC_LINE = JSON.stringify({ events: [], statuses: { "200": 3 } });

/** A run that answers each script with what that script prints. */
const answers: Handler = (request) =>
  exited(`${request.command[1]?.includes(STAGED.testsScript) ? TESTS_LINE : TRAFFIC_LINE}\n`);

describe("what the runner gives", () => {
  it("is what the shop gives when it runs on this machine, for the shop as it is", async () => {
    const driver = standIn(reallyRun);
    const inSandbox = await runnerOf(driver)(shop, 1);
    const here = await evaluateShop(shop, 1);
    expect(inSandbox).toEqual(here);
    expect(inSandbox.tests.length).toBeGreaterThan(20);
    expect(inSandbox.failing).toEqual([]);
  });

  it("is what it gives for each fault of the catalogue, failing tests and findings alike", async () => {
    for (const incident of incidents.slice(0, 2)) {
      const copy = join(root, `copy-${incident.id}`);
      await materialiseIncident(copy, incident);
      const inSandbox = await runnerOf(standIn(reallyRun))(copy, 2);
      expect(inSandbox).toEqual(await evaluateShop(copy, 2));
      expect(inSandbox.failing.length + inSandbox.findings.length).toBeGreaterThan(0);
    }
  });

  it("is built from the lines that the scripts printed, and from nothing else", async () => {
    const answer = await runnerOf(standIn(answers))(shop, 1);
    expect(answer).toEqual({
      tests: [{ file: "a.test.ts", name: "adds", status: "passed" }],
      failing: [],
      findings: [],
      statuses: { "200": 3 },
    });
  });

  it("takes the last line of what a script printed, and a failed test is a failure `file > name`", async () => {
    const failing = JSON.stringify({
      files: 1,
      tests: [{ file: "a.test.ts", name: "adds", status: "failed" }],
    });
    const driver = standIn((request) =>
      exited(
        request.command[1]?.includes(STAGED.testsScript)
          ? `noise\n{"not":"this"}\n${failing}\n\n`
          : `${TRAFFIC_LINE}\n`,
      ),
    );
    expect((await runnerOf(driver)(shop, 1)).failing).toEqual(["a.test.ts > adds"]);
  });
});

describe("what is asked of the sandbox", () => {
  it("is one run for the tests and one for the traffic, each with the policy that is written here", async () => {
    const driver = standIn(answers);
    await runnerOf(driver)(shop, 7);
    expect(driver.requests).toHaveLength(2);
    const [tests, traffic] = [...driver.requests].sort((a, b) =>
      (a.command[1] ?? "").localeCompare(b.command[1] ?? ""),
    ) as [SandboxRunRequest, SandboxRunRequest];
    // The scripts are sorted by name: run-tests.ts, run-traffic.ts.
    expect(tests.command).toEqual(["node", "/workspace/harness/run-tests.ts", "/workspace/shop"]);
    expect(traffic.command).toEqual([
      "node",
      "/workspace/harness/run-traffic.ts",
      "/workspace/shop",
      "7",
    ]);
    for (const request of driver.requests) {
      expect(request.policy).toEqual({
        image: IMAGE,
        limits: {
          cpus: 1,
          memoryMb: 1024,
          pids: 1000,
          wallClockSeconds: 150,
          outputBytes: 4194304,
        },
        mounts: {
          source: { containerPath: "/workspace" },
          scratch: { containerPath: "/scratch", sizeMb: 16 },
        },
        network: { mode: "none" },
      });
    }
  });

  it("shows the sandbox the two scripts, the copy and nothing of the host", async () => {
    const driver = standIn(answers);
    await runnerOf(driver)(shop, 1);
    for (const seen of driver.seen) {
      expect(seen.filter((name) => !name.startsWith(`${STAGED.shop}/`))).toEqual(
        [
          STAGED.harness,
          `${STAGED.harness}/${STAGED.testsScript}`,
          `${STAGED.harness}/${STAGED.trafficScript}`,
          "package.json",
          STAGED.shop,
        ].sort(),
      );
      expect(seen).toContain(`${STAGED.shop}/src/shop.ts`);
    }
  });

  it("starts both runs before either ends", async () => {
    let running = 0;
    let most = 0;
    const driver = standIn(async (request) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 50));
      running -= 1;
      return await answers(request);
    });
    await runnerOf(driver)(shop, 1);
    expect(most).toBe(2);
  });

  it("takes limits that are lower, and leaves the rest as they are written here", async () => {
    const driver = standIn(answers);
    await runnerOf(driver, { limits: { wallClockSeconds: 5, memoryMb: 256 } })(shop, 1);
    for (const request of driver.requests) {
      expect(request.policy.limits).toEqual({
        cpus: 1,
        memoryMb: 256,
        pids: 1000,
        wallClockSeconds: 5,
        outputBytes: 4194304,
      });
    }
  });

  it("does not take limits that the sandbox manager's policy refuses, and says nothing of them", async () => {
    const driver = standIn(answers);
    const error = await failureOf(runnerOf(driver, { limits: { memoryMb: 1 } })(shop, 1));
    expect(error).toBeInstanceOf(ShopSandboxError);
    expect((error as ShopSandboxError).code).toBe("sandbox_failed");
    expect(driver.requests).toEqual([]);
    expect(await readdir(workspace)).toEqual([]);
  });

  it.each([
    ["cpus", 2],
    ["memoryMb", 1_025],
    ["pids", 1_001],
    ["wallClockSeconds", 151],
    ["outputBytes", 4 * 1_048_576 + 1],
    ["memoryMb", Number.NaN],
    ["memoryMb", Number.POSITIVE_INFINITY],
  ])(
    "does not take a limit that is higher than the one that is written here: %s of %s",
    (key, value) => {
      const driver = standIn(answers);
      expect(() => runnerOf(driver, { limits: { [key]: value } })).toThrow(RangeError);
      expect(driver.requests).toEqual([]);
    },
  );

  it("takes a limit that is exactly the one that is written here", async () => {
    const driver = standIn(answers);
    await runnerOf(driver, { limits: { ...SHOP_SANDBOX.limits } })(shop, 1);
    expect(driver.requests[0]?.policy.limits).toEqual(SHOP_SANDBOX.limits);
  });

  it("does not take an image that is a tag and not a digest", async () => {
    const error = await failureOf(
      runnerOf(standIn(answers), { image: "docker.io/library/node:22" })(shop, 1),
    );
    expect((error as ShopSandboxError).code).toBe("sandbox_failed");
  });
});

describe("a seed", () => {
  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])(
    "of %s is refused before anything is asked of the sandbox or copied",
    async (seed) => {
      const driver = standIn(answers);
      await expect(runnerOf(driver)(shop, seed)).rejects.toThrow(RangeError);
      expect(driver.requests).toEqual([]);
      expect(await readdir(workspace)).toEqual([]);
    },
  );

  it("of 0 is a day of traffic", async () => {
    const driver = standIn(answers);
    await runnerOf(driver)(shop, 0);
    expect(driver.requests.some((request) => request.command.at(-1) === "0")).toBe(true);
  });
});

describe("a sandbox that is not what was asked for", () => {
  it("that is not available: nothing is staged and nothing runs, and the reason is not repeated", async () => {
    const driver = standIn(answers, { available: false });
    const error = await failureOf(runnerOf(driver)(shop, 1));
    expect(error).toBeInstanceOf(ShopSandboxError);
    expect((error as ShopSandboxError).code).toBe("sandbox_unavailable");
    expect((error as Error).message).toBe("the sandbox is not available");
    expect(driver.requests).toEqual([]);
    expect(await readdir(workspace)).toEqual([]);
  });

  it("that cannot say whether it is available", async () => {
    const driver = { ...standIn(answers), availability: () => Promise.reject(new Error("boom")) };
    const error = await failureOf(runnerOf(driver)(shop, 1));
    expect((error as ShopSandboxError).code).toBe("sandbox_unavailable");
  });

  it("that isolates less than is asked for: a hardened container when gVisor is the least", async () => {
    const driver = standIn(answers, { isolation: "hardened-container" });
    const error = await failureOf(runnerOf(driver, { minimumIsolation: "gvisor" })(shop, 1));
    expect((error as ShopSandboxError).code).toBe("sandbox_too_weak");
    expect(driver.requests).toEqual([]);
    expect(await readdir(workspace)).toEqual([]);
  });

  it.each([
    ["hardened-container", "hardened-container"],
    ["gvisor", "hardened-container"],
    ["gvisor", "gvisor"],
    ["microvm", "gvisor"],
  ] as const)(
    "that isolates as much as is asked for or more: %s for at least %s",
    async (has, asks) => {
      const driver = standIn(answers, { isolation: has });
      await runnerOf(driver, { minimumIsolation: asks })(shop, 1);
      expect(driver.requests).toHaveLength(2);
    },
  );

  it("that fails when it runs is a failure of the host's and not a verdict on the change", async () => {
    for (const thrown of [
      new SandboxError("start_failed"),
      new SandboxError("run_failed"),
      new SandboxError("cleanup_failed"),
      new Error("SECRET: the daemon said so"),
    ]) {
      const error = await failureOf(
        runnerOf(
          standIn(() => {
            throw thrown;
          }),
        )(shop, 1),
      );
      expect(error).toBeInstanceOf(ShopSandboxError);
      expect(error).not.toBeInstanceOf(HarnessError);
      expect((error as ShopSandboxError).code).toBe("sandbox_failed");
      expect(JSON.stringify(error)).not.toContain("SECRET");
      expect((error as Error).message).not.toContain("SECRET");
      expect(await readdir(workspace)).toEqual([]);
    }
  });

  it("that becomes unavailable while it runs", async () => {
    const error = await failureOf(
      runnerOf(
        standIn(() => {
          throw new SandboxError("unavailable");
        }),
      )(shop, 1),
    );
    expect((error as ShopSandboxError).code).toBe("sandbox_unavailable");
  });

  it("outranks a copy that did not run: when one run could not be made and the other timed out", async () => {
    const driver = standIn((request) => {
      if (request.command[1]?.includes(STAGED.testsScript)) {
        return exited("", { outcome: "timed_out", exitCode: null });
      }
      throw new SandboxError("start_failed");
    });
    const error = await failureOf(runnerOf(driver)(shop, 1));
    expect(error).toBeInstanceOf(ShopSandboxError);
    expect((error as ShopSandboxError).code).toBe("sandbox_failed");
  });

  it("is told by a copy that cannot be staged, not by a verdict on the change", async () => {
    const error = await failureOf(
      createSandboxRunner({
        driver: standIn(answers),
        workspaceRoot: join(root, "no-such-workspace"),
        image: IMAGE,
        minimumIsolation: "gvisor",
      })(shop, 1),
    );
    expect(error).toBeInstanceOf(ShopSandboxError);
    expect((error as ShopSandboxError).code).toBe("staging_failed");
  });

  it("with a symbolic link in the copy is refused, and nothing is run or left", async () => {
    await symlink(join(root, "outside"), join(shop, "link"));
    const driver = standIn(answers);
    const error = await failureOf(runnerOf(driver)(shop, 1));
    expect((error as ShopSandboxError).code).toBe("staging_failed");
    expect(driver.requests).toEqual([]);
    expect(await readdir(workspace)).toEqual([]);
  });
});

describe("a copy that does not run", () => {
  const harnessFailure = async (
    result: SandboxResult,
    which: "tests" | "traffic" | "both" = "both",
  ): Promise<HarnessError> => {
    const driver = standIn((request) => {
      const isTests = request.command[1]?.includes(STAGED.testsScript) === true;
      if (which === "both" || (which === "tests") === isTests) return result;
      return answers(request);
    });
    const error = await failureOf(runnerOf(driver)(shop, 1));
    expect(error).toBeInstanceOf(HarnessError);
    expect(error).not.toBeInstanceOf(ShopSandboxError);
    expect(await readdir(workspace)).toEqual([]);
    return error as HarnessError;
  };

  it.each([
    ["ran out of time", exited("", { outcome: "timed_out", exitCode: null }), "timed out"],
    [
      "ran out of memory",
      exited("", { outcome: "out_of_memory", exitCode: 137 }),
      "ran out of memory",
    ],
    [
      "printed more than is allowed",
      exited("x", { outcome: "output_limit_exceeded", exitCode: null }),
      "printed more than is allowed",
    ],
    ["ended with a failure", exited("", { exitCode: 1 }), "failed"],
    ["was stopped by a signal", exited("", { exitCode: null }), "failed"],
    [
      "printed a line that was cut off at the limit",
      exited(TESTS_LINE, { stdoutTruncated: true }),
      "printed more than is allowed",
    ],
    ["printed nothing", exited(""), "its last line of output is not JSON"],
    [
      "printed text that is not JSON",
      exited("all is well\n"),
      "its last line of output is not JSON",
    ],
  ])("because it %s", async (_name, result, detail) => {
    for (const which of ["tests", "traffic"] as const) {
      const error = await harnessFailure(result, which);
      expect(error.message).toContain(detail);
      expect(error.script).toBe(which === "tests" ? STAGED.testsScript : STAGED.trafficScript);
    }
  });

  it("because both did not, and says which script was the first of them", async () => {
    const error = await harnessFailure(exited("", { exitCode: 2 }));
    expect(error.script).toBe(STAGED.testsScript);
    expect(error.exitCode).toBe(2);
  });

  it("because its answer is not what the script prints, whatever else it is", async () => {
    const rejected = [
      "[]",
      "null",
      "42",
      '"text"',
      "{}",
      JSON.stringify({ files: 1 }),
      JSON.stringify({ files: 1, tests: [{ file: "a", name: "b", status: "weird" }] }),
      JSON.stringify({ files: 1, tests: [{ file: "a", name: "b", status: "passed", extra: 1 }] }),
      JSON.stringify({ files: 1, tests: [{ file: "a", name: 5, status: "passed" }] }),
      JSON.stringify({ files: -1, tests: [] }),
      JSON.stringify({ files: 1, tests: [], extra: true }),
      JSON.stringify({ files: 1, tests: [{ file: "a".repeat(513), name: "b", status: "passed" }] }),
      JSON.stringify({
        files: 1,
        tests: [{ file: "a", name: "b".repeat(4_097), status: "passed" }],
      }),
      JSON.stringify({ files: 100_001, tests: [] }),
    ];
    for (const line of rejected) {
      const error = await harnessFailure(exited(`${line}\n`), "tests");
      expect(error.message).toContain("its answer was rejected");
      expect(error.script).toBe(STAGED.testsScript);
    }
    const rejectedTraffic = [
      "[]",
      JSON.stringify({ events: [] }),
      JSON.stringify({ statuses: {} }),
      JSON.stringify({ events: [{ type: "a" }], statuses: {} }),
      JSON.stringify({
        events: [{ type: "a", occurredAt: "now", attributes: [] }],
        statuses: {},
      }),
      JSON.stringify({
        events: [{ type: "a", occurredAt: "now", attributes: {}, extra: 1 }],
        statuses: {},
      }),
      JSON.stringify({ events: [], statuses: { "200": "many" } }),
      JSON.stringify({ events: [], statuses: { "200": -1 } }),
      JSON.stringify({ events: [], statuses: { "200": 1.5 } }),
      JSON.stringify({ events: [], statuses: {}, extra: 1 }),
      JSON.stringify({ events: [{ type: "a", occurredAt: "now" }], statuses: {} }),
      JSON.stringify({
        events: [{ type: "a".repeat(257), occurredAt: "now", attributes: {} }],
        statuses: {},
      }),
      JSON.stringify({
        events: [{ type: "a", occurredAt: "n".repeat(65), attributes: {} }],
        statuses: {},
      }),
      JSON.stringify({
        events: [{ type: "a", occurredAt: "now", attributes: { ["k".repeat(257)]: 1 } }],
        statuses: {},
      }),
      JSON.stringify({ events: [], statuses: { ["2".repeat(17)]: 1 } }),
    ];
    for (const line of rejectedTraffic) {
      const error = await harnessFailure(exited(`${line}\n`), "traffic");
      expect(error.message).toContain("its answer was rejected");
      expect(error.script).toBe(STAGED.trafficScript);
    }
  });

  it("because it names more tests than a judgement may hold, and accepts exactly that many", async () => {
    const test = { file: "a", name: "b", status: "passed" };
    const many = (count: number): string =>
      `${JSON.stringify({ files: 1, tests: Array.from({ length: count }, () => test) })}\n`;
    const holds = await harnessFailure(exited(many(100_001)), "tests");
    expect(holds.message).toContain("its answer was rejected");
    const runner = runnerOf(
      standIn((request) =>
        request.command[1]?.includes(STAGED.testsScript) === true
          ? exited(many(100_000))
          : exited(`${TRAFFIC_LINE}\n`),
      ),
    );
    expect((await runner(shop, 1)).tests).toHaveLength(100_000);
  });

  it("and what it printed is never in the error", async () => {
    const poison = "SECRET-TOKEN /home/someone/.ssh/id_rsa ::error::forged";
    const results = [
      exited(`${poison}\n`),
      exited(poison, { stdoutTruncated: true }),
      exited(`${poison}\n`, { stderr: poison, exitCode: 1 }),
      exited(poison, { outcome: "timed_out", exitCode: null, stderr: poison }),
      exited(JSON.stringify({ files: 1, tests: [{ file: poison, name: "b", status: "nope" }] })),
    ];
    for (const result of results) {
      const error = await harnessFailure(result);
      expect(error.message).not.toContain("SECRET");
      expect(error.message).not.toContain("/home/");
      expect(error.message).not.toContain("forged");
    }
  });

  it("is judged by what a test is called and how it ended, and the names come through unchanged", async () => {
    const odd = {
      files: 2,
      tests: [
        {
          file: "a b/c.test.ts",
          name: "name with ' and \" and \n and ::error::",
          status: "failed",
        },
        { file: "z.test.ts", name: "skipped one", status: "skipped" },
      ],
    };
    const driver = standIn((request) =>
      exited(
        `${request.command[1]?.includes(STAGED.testsScript) ? JSON.stringify(odd) : TRAFFIC_LINE}\n`,
      ),
    );
    const answer = await runnerOf(driver)(shop, 1);
    expect(answer.tests).toEqual(odd.tests);
    expect(answer.failing).toEqual(["a b/c.test.ts > name with ' and \" and \n and ::error::"]);
  });
});

describe("the telemetry of a shop that is not well", () => {
  it("is read with the detectors of this package, as it is when the shop runs here", async () => {
    const events = [
      {
        type: "error.captured",
        occurredAt: "2026-01-15T09:00:00.000Z",
        attributes: { kind: "TypeError", message: "x" },
      },
    ];
    const driver = standIn((request) =>
      exited(
        `${
          request.command[1]?.includes(STAGED.testsScript)
            ? TESTS_LINE
            : JSON.stringify({ events, statuses: { "500": 1 } })
        }\n`,
      ),
    );
    const answer = await runnerOf(driver)(shop, 1);
    expect(answer.statuses).toEqual({ "500": 1 });
    expect(answer.findings.map((finding) => finding.detector)).toEqual(["crashes-on-request"]);
  });
});

describe("the policy that is written here", () => {
  it("has no way out and nothing that is not asked for", () => {
    expect(SHOP_SANDBOX).toEqual({
      sourcePath: "/workspace",
      scratchPath: "/scratch",
      scratchMb: 16,
      limits: { cpus: 1, memoryMb: 1024, pids: 1000, wallClockSeconds: 150, outputBytes: 4194304 },
    });
    expect(Object.isFrozen(SHOP_SANDBOX)).toBe(true);
    expect(Object.isFrozen(SHOP_SANDBOX.limits)).toBe(true);
  });

  it("has a time limit above the 120 seconds that a script was given on this machine", () => {
    expect(SHOP_SANDBOX.limits.wallClockSeconds).toBeGreaterThan(120);
  });
});

describe("the errors", () => {
  it("are a fixed sentence for each code", () => {
    const sentences = Object.fromEntries(
      (
        [
          "sandbox_unavailable",
          "sandbox_too_weak",
          "sandbox_failed",
          "staging_failed",
          "cleanup_failed",
        ] as const
      ).map((code) => [code, new ShopSandboxError(code).message]),
    );
    expect(sentences).toEqual({
      sandbox_unavailable: "the sandbox is not available",
      sandbox_too_weak: "the sandbox isolates less than the judgement requires",
      sandbox_failed: "the sandbox could not run the judgement",
      staging_failed: "the copy of the shop could not be staged for the sandbox",
      cleanup_failed: "the host's working copy of the shop could not be removed",
    });
    expect(new ShopSandboxError("sandbox_failed").name).toBe("ShopSandboxError");
  });
});
