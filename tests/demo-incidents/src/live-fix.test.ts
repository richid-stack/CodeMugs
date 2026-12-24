import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Secret } from "@codemugs/configuration";
import type { ModelProvider } from "@codemugs/model-gateway";
import { SandboxError } from "@codemugs/sandbox-manager";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadIncidents } from "./catalogue.js";
import { EVALUATION_CLASSES } from "./live-gateway.js";
import { PreflightFailed, runLiveFix, UnknownIncident } from "./live-fix.js";
import { materialiseIncident } from "./materialise.js";
import { ShopSandboxError } from "./sandbox-runner.js";
import { exited, reallyRun, standIn, type Handler } from "./sandbox-stand-in.js";
import type { Incident } from "./schema.js";
import {
  commentOnly,
  oracle,
  referenceFix,
  scriptedPipeline,
  type ProposalBehaviour,
} from "./scripted-model.js";

vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

const exec = promisify(execFile);

// Made of pieces, so that no scanner takes it for a key; it is not one.
const KEY = [
  "a",
  "key",
  "for",
  "the",
  "tests",
  "of",
  "the",
  "live",
  "fix",
  "run",
  "1122334455",
].join("-");
const IMAGE = `docker.io/library/node@sha256:${"d".repeat(64)}`;
const FREE = { inputMicrosPerMillionTokens: 0, outputMicrosPerMillionTokens: 0 };

interface Sent {
  readonly url: string;
  readonly authorization: string;
  readonly system: string;
  readonly user: string;
}

/** What a provider that speaks the OpenAI API is sent, and the answer of a scripted model in the shape that it answers in. */
function fakeApi(
  model: ModelProvider,
  respond?: (count: number) => Response | undefined,
): { fetch: typeof globalThis.fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      messages: { role: string; content: string }[];
    };
    const system = body.messages.find((message) => message.role === "system")?.content ?? "";
    const user = body.messages.find((message) => message.role === "user")?.content ?? "";
    sent.push({
      url,
      authorization: new Headers(init?.headers).get("authorization") ?? "",
      system,
      user,
    });
    const refusal = respond?.(sent.length);
    if (refusal !== undefined) return refusal;
    const answer = await model.complete({
      model: "a-model",
      system,
      user,
      jsonSchema: {},
      maxOutputTokens: 1,
      signal: AbortSignal.timeout(1_000),
    });
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: answer.text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1_000, completion_tokens: 50 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return { fetch, sent };
}

let incidents: Incident[];
let root: string;
let workspace: string;

beforeAll(async () => {
  incidents = await loadIncidents();
});

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "live-fix-test-")));
  workspace = join(root, "work");
  await mkdir(workspace);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function setup(
  model: ModelProvider,
  more: {
    handler?: Handler;
    driver?: Parameters<typeof standIn>[1];
    respond?: (count: number) => Response | undefined;
    options?: Partial<Parameters<typeof runLiveFix>[0]>;
  } = {},
) {
  const lines: string[] = [];
  const api = fakeApi(model, more.respond);
  const driver = standIn(more.handler ?? reallyRun, more.driver);
  const options: Parameters<typeof runLiveFix>[0] = {
    provider: "groq",
    apiKey: new Secret(KEY),
    model: "a-model",
    price: FREE,
    capMicros: 200_000,
    out: (line) => {
      lines.push(line);
    },
    sleep: () => Promise.resolve(),
    fetch: api.fetch,
    driver,
    workspaceRoot: workspace,
    image: IMAGE,
    minimumIsolation: "gvisor",
    ...more.options,
  };
  return { options, lines, api, driver };
}

const fixer = (propose: ProposalBehaviour): ModelProvider =>
  scriptedPipeline(oracle(incidents), propose);

describe("a run on the demo shop in which a model that knows the fix is asked", () => {
  let lines: string[];
  let sent: Sent[];
  let driver: ReturnType<typeof standIn>;
  let result: Awaited<ReturnType<typeof runLiveFix>>;
  let left: string[];
  let own: string;
  let leftInTemporary: string[];

  beforeAll(async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "live-fix-own-")));
    own = join(base, "work");
    await mkdir(own);
    const run = setup(fixer(referenceFix(incidents)), { options: { workspaceRoot: own } });
    // What is in the temporary folder before the run, so that what an earlier run left is not this one's.
    const before = new Set(await readdir(tmpdir()));
    result = await runLiveFix(run.options);
    lines = run.lines;
    sent = run.api.sent;
    driver = run.driver;
    left = await readdir(own);
    leftInTemporary = (await readdir(tmpdir())).filter(
      (name) => name.startsWith("fix-preflight-") && !before.has(name),
    );
    await rm(base, { recursive: true, force: true });
  });

  it("asks twice where the cause is in the files, and once where it is not, and sends only the shop's own text", () => {
    expect(sent).toHaveLength(incidents.length * 3);
    for (const one of sent) {
      expect(one.url).toBe("https://api.groq.com/openai/v1/chat/completions");
      expect(one.authorization).toBe(`Bearer ${KEY}`);
      expect(one.user).not.toContain(KEY);
      expect(one.system).not.toContain(KEY);
      expect(one.user).not.toContain(IMAGE);
    }
    const classes = new Set(
      sent.flatMap((one) =>
        [...one.user.matchAll(/class="([a-z_]+)">>>/g)].map((match) => match[1] ?? ""),
      ),
    );
    expect([...classes].every((name) => EVALUATION_CLASSES.includes(name as never))).toBe(true);
  });

  it("judges each change in the sandbox, which says that the model's fix fixed the fault", () => {
    expect(result.answered).toBe(true);
    expect(result.report.summary.full.outcomes.fixed).toBe(incidents.length);
    expect(result.report.summary.withheld.outcomes.no_diagnosis).toBe(incidents.length);
    expect(result.report.results.map((one) => `${one.incidentId}:${one.variant}`)).toEqual(
      incidents.flatMap((incident) => [`${incident.id}:full`, `${incident.id}:withheld`]),
    );
  });

  it("runs everything that it judges in the sandbox, with no network, in the image that it was given", () => {
    // The unchanged shop, and for each fault its baseline and the change: two runs each (the tests, the traffic).
    expect(driver.requests).toHaveLength(2 + incidents.length * 4);
    for (const request of driver.requests) {
      expect(request.policy.network).toEqual({ mode: "none" });
      expect(request.policy.image).toBe(IMAGE);
      expect(request.sourceDirectory?.startsWith(`${own}/`)).toBe(true);
    }
  });

  it("judges the unchanged shop on the same day of traffic as the changes: the first", () => {
    const traffic = driver.requests.filter((request) =>
      request.command.some((part) => part.endsWith("run-traffic.ts")),
    );
    // Half of the runs are the tests and half the traffic; the first traffic run is the unchanged shop's.
    expect(traffic).toHaveLength(driver.requests.length / 2);
    expect(traffic.map((request) => request.command.at(-1))).toEqual(traffic.map(() => "1"));
  });

  it("leaves nothing in the sandbox's folder, and no copy of the shop in the temporary folder", () => {
    expect(left).toEqual([]);
    expect(leftInTemporary).toEqual([]);
  });

  it("says first that the unchanged shop was judged healthy, then what came of each case, never what a model wrote or the key", () => {
    expect(lines[0]).toMatch(
      new RegExp(
        `^sandbox: stand-in \\(gvisor\\), image ${IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}; the unchanged shop was judged healthy in \\d+\\.\\ds$`,
      ),
    );
    expect(lines[1]).toBe(
      `fix evaluation: groq, model a-model, ${String(incidents.length * 2)} cases from ${String(incidents.length)} faults, pause 0s, every file shown`,
    );
    const first = incidents[0] as Incident;
    expect(lines[2]).toMatch(
      new RegExp(
        `^1/${String(incidents.length * 2)} ${first.id} full: fixed; diagnosis located at src/[a-z-]+\\.ts; \\d+ edits; 2000 in 100 out, \\d+\\.\\ds$`,
      ),
    );
    expect(lines[3]).toMatch(
      new RegExp(
        `^2/${String(incidents.length * 2)} ${first.id} withheld: no_diagnosis \\(abstained\\); diagnosis abstained; 0 edits; 1000 in 50 out, \\d+\\.\\ds$`,
      ),
    );
    // A line for each case, then an empty one, then the report.
    expect(lines[2 + incidents.length * 2]).toBe("");
    const text = lines.join("\n");
    expect(text).toContain(
      `full: ${String(incidents.length)} of ${String(incidents.length)} fixed`,
    );
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("Puts back what the fault changed");
  });
});

describe("a run in which the model's change does nothing", () => {
  it("is judged by the shop and not by the model: the fault is still there", async () => {
    const [one, two] = incidents;
    const run = setup(fixer(commentOnly), {
      options: { incidents: [(one as Incident).id, (two as Incident).id] },
    });
    const result = await runLiveFix(run.options);
    expect(result.report.summary.full.outcomes.left_broken).toBe(2);
    expect(result.report.summary.full.outcomes.fixed).toBe(0);
  });
});

describe("a run with a pause", () => {
  it("waits before each request to the model but the first, and does not count the wait in a case's time", async () => {
    const [one] = incidents;
    const waits: number[] = [];
    const run = setup(fixer(referenceFix(incidents)), {
      options: {
        incidents: [(one as Incident).id],
        pauseMs: 400,
        sleep: async (milliseconds) => {
          waits.push(milliseconds);
          await new Promise<void>((done) => setTimeout(done, milliseconds));
        },
      },
    });
    await runLiveFix(run.options);
    // The full case asks twice and the withheld case once: three requests, two waits.
    expect(waits).toEqual([400, 400]);
    expect(run.lines.find((text) => text.includes(" withheld: "))).toMatch(/, 0\.[0-2]s$/);
    expect(run.lines[1]).toContain("2 cases from 1 faults, pause 0.4s");
  });
});

describe("a run in which the files are chosen", () => {
  it("shows the model less, says so, and still sends the shop's files and nothing else", async () => {
    const [one] = incidents;
    const only = [(one as Incident).id];
    const every = setup(fixer(referenceFix(incidents)), { options: { incidents: only } });
    await runLiveFix(every.options);
    expect(every.lines[1]).toContain("every file shown");

    const chosen = setup(fixer(referenceFix(incidents)), {
      options: { incidents: only, fileCharacters: 12_000 },
    });
    await runLiveFix(chosen.options);
    expect(chosen.lines[1]).toContain("files chosen, at most 12000 characters");
    expect(chosen.api.sent[0]?.user.length).toBeLessThan(
      (every.api.sent[0]?.user.length ?? 0) * 0.7,
    );
    for (const sentOne of chosen.api.sent) {
      for (const path of [...sentOne.user.matchAll(/path: (\S+)\n/g)].map(
        (match) => match[1] ?? "",
      )) {
        expect(path).toMatch(/^src\/[a-z]+\.ts$/);
      }
    }
  });

  it("refuses a number of characters that a choice does not take, before the sandbox is used or anything is asked", async () => {
    const run = setup(fixer(referenceFix(incidents)), { options: { fileCharacters: 0 } });
    await expect(runLiveFix(run.options)).rejects.toMatchObject({ code: "invalid_budget" });
    expect(run.api.sent).toEqual([]);
    expect(run.driver.requests).toEqual([]);
  });
});

describe("a run that does not start", () => {
  it("is stopped before any model is asked when the tests pass and a detector still finds something in the unchanged shop", async () => {
    const [one] = incidents;
    // The sandbox answers the tests as the shop is, and the traffic as the shop is with a fault in it.
    const noticing: Handler = async (request) => {
      if (!request.command.some((part) => part.endsWith("run-traffic.ts"))) {
        return await reallyRun(request);
      }
      const faulty = await mkdtemp(join(root, "faulty-"));
      await materialiseIncident(faulty, one as Incident);
      const { stdout } = await exec(
        process.execPath,
        [
          join(request.sourceDirectory ?? "", "harness", "run-traffic.ts"),
          faulty,
          request.command.at(-1) ?? "1",
        ],
        { env: {}, maxBuffer: 32 * 1_048_576 },
      );
      return exited(stdout);
    };
    const run = setup(fixer(referenceFix(incidents)), { handler: noticing });
    const stopped = runLiveFix(run.options);
    await expect(stopped).rejects.toBeInstanceOf(PreflightFailed);
    await expect(stopped).rejects.toMatchObject({ name: "PreflightFailed" });
    expect(run.api.sent).toEqual([]);
  });

  it("is stopped before any model is asked when the sandbox does not judge the unchanged shop as healthy", async () => {
    const failing: Handler = async (request) =>
      request.command[1]?.includes("run-tests.ts") === true
        ? exited(
            `${JSON.stringify({ files: 1, tests: [{ file: "a", name: "b", status: "failed" }] })}\n`,
          )
        : await reallyRun(request);
    const run = setup(fixer(referenceFix(incidents)), { handler: failing });
    await expect(runLiveFix(run.options)).rejects.toBeInstanceOf(PreflightFailed);
    expect(run.api.sent).toEqual([]);
    expect(run.lines.join("\n")).not.toContain("fix evaluation:");
    expect(await readdir(workspace)).toEqual([]);
  });

  it("is stopped before any model is asked when the sandbox is not available, and says so with a code", async () => {
    const run = setup(fixer(referenceFix(incidents)), { driver: { available: false } });
    const error = await runLiveFix(run.options).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ShopSandboxError);
    expect((error as ShopSandboxError).code).toBe("sandbox_unavailable");
    expect(run.api.sent).toEqual([]);
    expect(run.driver.requests).toEqual([]);
  });

  it("is stopped before any model is asked when the sandbox isolates less than was asked for", async () => {
    const run = setup(fixer(referenceFix(incidents)), {
      driver: { isolation: "hardened-container" },
    });
    const error = await runLiveFix(run.options).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect((error as ShopSandboxError).code).toBe("sandbox_too_weak");
    expect(run.api.sent).toEqual([]);
    expect(run.driver.requests).toEqual([]);
  });

  it("is stopped when a fault is asked for that does not exist, with nothing sent and nothing judged", async () => {
    const run = setup(fixer(referenceFix(incidents)), {
      options: { incidents: ["no-such-fault"] },
    });
    const refused = runLiveFix(run.options);
    await expect(refused).rejects.toBeInstanceOf(UnknownIncident);
    // The command prints the name of an error and nothing of it, so the name is what a person reads.
    await expect(refused).rejects.toMatchObject({ name: "UnknownIncident" });
    expect(run.api.sent).toEqual([]);
    expect(run.driver.requests).toEqual([]);
  });
});

describe("a run in which the provider refuses", () => {
  it("has the sandbox judge the unchanged shop and nothing else, says what the provider said without the key, and did not answer", async () => {
    const run = setup(fixer(referenceFix(incidents)), {
      respond: () =>
        new Response(
          JSON.stringify({ error: { message: `Rate limit reached for the key ${KEY}` } }),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
    });
    const result = await runLiveFix(run.options);
    expect(result.answered).toBe(false);
    expect(run.api.sent).toHaveLength(incidents.length * 2);
    expect(run.driver.requests).toHaveLength(2);
    expect(result.report.results.every((one) => one.outcome === "no_diagnosis")).toBe(true);
    const text = run.lines.join("\n");
    expect(text).toContain("the provider answered 429: ");
    expect(text).not.toContain(KEY);
  });
});

describe("whether a run was answered", () => {
  it("was answered if the provider answered any case, though it refused the others", async () => {
    const run = setup(fixer(referenceFix(incidents)), {
      // The first case asks twice; everything after it is refused.
      respond: (count) =>
        count <= 2 ? undefined : new Response("{}", { status: 429, headers: {} }),
    });
    const result = await runLiveFix(run.options);
    expect(result.report.results[0]?.outcome).toBe("fixed");
    expect(result.report.results.slice(1).every((one) => one.diagnosis === "failed")).toBe(true);
    expect(result.answered).toBe(true);
  });

  it("was not answered if no file fitted any case, so that nothing was asked", async () => {
    const run = setup(fixer(referenceFix(incidents)), { options: { fileCharacters: 1 } });
    const result = await runLiveFix(run.options);
    expect(run.api.sent).toEqual([]);
    expect(result.report.results.every((one) => one.diagnosis === "not_asked")).toBe(true);
    expect(result.answered).toBe(false);
  });
});

describe("a sandbox that fails while a change is being judged", () => {
  it("stops the run with the sandbox's failure, which is not a verdict on the change", async () => {
    let runs = 0;
    const breaking: Handler = async (request) => {
      runs += 1;
      // The two runs of the unchanged shop, and then the sandbox is gone.
      if (runs > 2) throw new SandboxError("run_failed");
      return await reallyRun(request);
    };
    const run = setup(fixer(referenceFix(incidents)), { handler: breaking });
    const error = await runLiveFix(run.options).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ShopSandboxError);
    expect((error as ShopSandboxError).code).toBe("sandbox_failed");
    expect(run.lines.filter((line) => /^\d+\/\d+ /.test(line))).toEqual([]);
    expect(await readdir(workspace)).toEqual([]);
  });
});
