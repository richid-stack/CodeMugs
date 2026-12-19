import { access } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { fixFromEnvironment, makeSandbox, type CommandLine, type Sandbox } from "./live-fix-cli.js";
import { PreflightFailed, UnknownIncident, type runLiveFix } from "./live-fix.js";
import { ShopSandboxError } from "./sandbox-runner.js";

// Made of pieces, so that no scanner takes it for a key; it is not one.
const KEY = ["a", "key", "for", "the", "tests", "of", "the", "fix", "command", "2468024680"].join(
  "-",
);
const IMAGE = `docker.io/library/node@sha256:${"c".repeat(64)}`;

const ENV = {
  CODEMUGS_MODEL_PROVIDER: "groq",
  CODEMUGS_MODEL_API_KEY: KEY,
  CODEMUGS_MODEL_NAME: "a-model",
  CODEMUGS_SANDBOX_IMAGE: IMAGE,
};

type Run = typeof runLiveFix;

function command(run?: Run, cleanup: () => Promise<void> = () => Promise.resolve()) {
  const said: string[] = [];
  const complained: string[] = [];
  const made: string[] = [];
  let cleaned = 0;
  const io: CommandLine = {
    out: (text) => said.push(text),
    error: (text) => complained.push(text),
    sandbox: (name) => {
      made.push(name);
      const sandbox: Sandbox = {
        driver: { name: "a-driver", isolation: "gvisor" } as Sandbox["driver"],
        workspaceRoot: "/a/workspace",
        minimumIsolation: name === "gvisor" ? "gvisor" : "hardened-container",
        cleanup: async () => {
          cleaned += 1;
          await cleanup();
        },
      };
      return Promise.resolve(sandbox);
    },
    ...(run === undefined ? {} : { run }),
  };
  return {
    said,
    complained,
    made,
    cleaned: () => cleaned,
    io,
  };
}

const NOTHING = { results: [], summary: {}, totals: {} } as never;
const answered: Run = () => Promise.resolve({ report: NOTHING, answered: true });

describe("the command that runs the fix evaluation from the environment", () => {
  it("is 0 when the provider answered, and hands the run the settings, the sandbox and the way to print", async () => {
    let seen: Parameters<Run>[0] | undefined;
    const c = command((options) => {
      seen = options;
      options.out("a line");
      return Promise.resolve({ report: NOTHING, answered: true });
    });
    const code = await fixFromEnvironment(
      { ...ENV, CODEMUGS_EVALUATION_PAUSE_SECONDS: "3", CODEMUGS_EVALUATION_INCIDENTS: "one,two" },
      c.io,
    );
    expect(code).toBe(0);
    expect(c.said).toEqual(["a line"]);
    expect(c.complained).toEqual([]);
    expect(c.made).toEqual(["gvisor"]);
    expect(seen?.image).toBe(IMAGE);
    expect(seen?.workspaceRoot).toBe("/a/workspace");
    expect(seen?.minimumIsolation).toBe("gvisor");
    expect(seen?.pauseMs).toBe(3_000);
    expect(seen?.incidents).toEqual(["one", "two"]);
    expect(c.cleaned()).toBe(1);
  });

  it("asks for no less than a hardened container when it is told to use one, and for gVisor otherwise", async () => {
    const isolations: string[] = [];
    const run: Run = (options) => {
      isolations.push(options.minimumIsolation);
      return answered(options);
    };
    await fixFromEnvironment({ ...ENV, CODEMUGS_SANDBOX_DRIVER: "docker" }, command(run).io);
    await fixFromEnvironment(ENV, command(run).io);
    expect(isolations).toEqual(["hardened-container", "gvisor"]);
  });

  it("is 1 when the provider answered in no case, which is not a measurement", async () => {
    const c = command(() => Promise.resolve({ report: NOTHING, answered: false }));
    expect(await fixFromEnvironment(ENV, c.io)).toBe(1);
    expect(c.cleaned()).toBe(1);
  });

  it("is 2 for a setting that is not valid, and makes no sandbox and runs nothing", async () => {
    let ran = false;
    const c = command(() => {
      ran = true;
      return answered({} as never);
    });
    expect(await fixFromEnvironment({ ...ENV, CODEMUGS_SANDBOX_IMAGE: "node:22" }, c.io)).toBe(2);
    expect(c.complained).toEqual([
      "CODEMUGS_SANDBOX_IMAGE is not an image pinned by digest (name@sha256:<64 hex digits>)",
    ]);
    expect(ran).toBe(false);
    expect(c.made).toEqual([]);
    expect(c.cleaned()).toBe(0);
  });

  it("is 2 for a fault that does not exist, and removes the sandbox's folder", async () => {
    const c = command(() => Promise.reject(new UnknownIncident()));
    expect(await fixFromEnvironment(ENV, c.io)).toBe(2);
    expect(c.complained).toEqual([
      "CODEMUGS_EVALUATION_INCIDENTS names an incident that does not exist",
    ]);
    expect(c.cleaned()).toBe(1);
  });

  it.each([
    "sandbox_unavailable",
    "sandbox_too_weak",
    "sandbox_failed",
    "staging_failed",
    "cleanup_failed",
  ] as const)(
    "is 3 for a sandbox that failed with %s, which it says, and nothing else",
    async (code) => {
      const c = command(() => Promise.reject(new ShopSandboxError(code)));
      expect(await fixFromEnvironment(ENV, c.io)).toBe(3);
      expect(c.complained).toEqual([
        `the fix evaluation could not be run (ShopSandboxError: ${code})`,
      ]);
      expect(c.cleaned()).toBe(1);
    },
  );

  it("is 3 when the sandbox did not judge the unchanged shop as healthy, and says that nothing was run", async () => {
    const c = command(() => Promise.reject(new PreflightFailed()));
    expect(await fixFromEnvironment(ENV, c.io)).toBe(3);
    expect(c.complained).toEqual([
      "the fix evaluation was not run: the sandbox did not judge the unchanged shop as healthy (PreflightFailed)",
    ]);
  });

  it("is 3 for anything else, saying the name of the error and never its message, which can hold the key", async () => {
    const c = command(() => Promise.reject(new TypeError(`bad ${KEY} at /home/someone`)));
    expect(await fixFromEnvironment(ENV, c.io)).toBe(3);
    expect(c.complained).toEqual(["the fix evaluation could not be run (TypeError)"]);
    const strange = command(() =>
      Promise.reject(Object.assign(new Error("x"), { name: "x".repeat(200) })),
    );
    expect(await fixFromEnvironment(ENV, strange.io)).toBe(3);
    expect(strange.complained).toEqual(["the fix evaluation could not be run (Error)"]);
  });

  it("is 3 when the sandbox cannot be made, and has nothing to remove", async () => {
    const c = command(answered);
    const io: CommandLine = {
      ...c.io,
      sandbox: () => Promise.reject(new Error(`no folder for ${KEY}`)),
    };
    expect(await fixFromEnvironment(ENV, io)).toBe(3);
    expect(c.complained).toEqual(["the fix evaluation could not be run (Error)"]);
    expect(c.cleaned()).toBe(0);
  });

  it("says so, and keeps its exit code, when the sandbox's folder cannot be removed", async () => {
    const c = command(answered, () => Promise.reject(new Error(`stuck at /home/someone ${KEY}`)));
    expect(await fixFromEnvironment(ENV, c.io)).toBe(0);
    expect(c.complained).toEqual(["the sandbox's working folder could not be removed"]);
  });

  it("never says the key", async () => {
    const c = command(() => Promise.reject(new Error(KEY)));
    await fixFromEnvironment(ENV, c.io);
    expect([...c.said, ...c.complained].join("\n")).not.toContain(KEY);
  });
});

describe("the sandbox that the command makes", () => {
  it.each([
    ["gvisor", "gvisor", "gvisor"],
    ["docker", "docker", "hardened-container"],
  ] as const)(
    "is %s: a driver that isolates as %s, accepted at no less than %s",
    async (name, driver, isolation) => {
      const sandbox = await makeSandbox(name);
      try {
        expect(sandbox.driver.name).toBe(driver);
        expect(sandbox.driver.isolation).toBe(isolation);
        expect(sandbox.minimumIsolation).toBe(isolation);
        expect(sandbox.workspaceRoot.startsWith("/")).toBe(true);
        await access(sandbox.workspaceRoot);
      } finally {
        await sandbox.cleanup();
      }
      await expect(access(sandbox.workspaceRoot)).rejects.toThrow();
    },
  );

  it("is a folder of its own each time, and cleaning one up leaves the other", async () => {
    const one = await makeSandbox("docker");
    const other = await makeSandbox("docker");
    try {
      expect(one.workspaceRoot).not.toBe(other.workspaceRoot);
      await one.cleanup();
      await access(other.workspaceRoot);
    } finally {
      await one.cleanup();
      await other.cleanup();
    }
  });
});
