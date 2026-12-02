import { randomUUID } from "node:crypto";
import {
  createMemoryBudget,
  createMockProvider,
  createModelGateway,
  permitClasses,
  unlimitedBudget,
  type CallContext,
  type ModelProvider,
  type ModelRequest,
} from "@codemugs/model-gateway";
import { INVESTIGATION_LIMITS, prepareInput, type Diagnosis } from "@codemugs/root-cause-analysis";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadIncidents } from "./catalogue.js";
import { buildCases, readShopSource, type DiagnosisCase } from "./diagnosis-cases.js";
import {
  formatReport,
  MAX_PAUSE_MS,
  runDiagnosisEvaluation,
  summarise,
  taskIdOf,
} from "./diagnosis-run.js";
import { scoreDiagnosis } from "./diagnosis-score.js";
import { SHOP_DIRECTORY } from "./materialise.js";
import type { Incident } from "./schema.js";
import {
  abstainer,
  confidentlyWrong,
  inventsQuotes,
  oracle,
  scriptedProvider,
  type Behaviour,
} from "./scripted-model.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

let incidents: Incident[];
let cases: DiagnosisCase[];

beforeAll(async () => {
  incidents = await loadIncidents();
  cases = await buildCases(incidents);
});

function gatewayOf(provider: ModelProvider) {
  return createModelGateway({
    providers: [provider],
    policy: permitClasses(["telemetry", "customer_communications", "source_code"]),
    budget: unlimitedBudget(),
  });
}

const context = () => ({ organisationId: randomUUID() });

async function run(behaviour: Behaviour) {
  return runDiagnosisEvaluation({
    gateway: gatewayOf(scriptedProvider(behaviour)),
    context: context(),
    cases,
  });
}

describe("the shop's source that a model is shown", () => {
  it("is the source and not the tests, with paths relative to the shop", async () => {
    const files = await readShopSource(SHOP_DIRECTORY);
    const paths = files.map((file) => file.path);
    expect(paths).toEqual([...paths].sort());
    expect(paths).toContain("src/orders.ts");
    expect(paths).toContain("src/server.ts");
    expect(paths.some((path) => path.endsWith(".test.ts"))).toBe(false);
    expect(paths).not.toContain("src/testing.ts");
    expect(paths.every((path) => /^src\/[a-z]+\.ts$/.test(path))).toBe(true);
  });
});

describe("the cases", () => {
  it("are a full and a withheld case for each incident, in order", () => {
    expect(cases.map((item) => `${item.incidentId}:${item.variant}`)).toEqual(
      incidents.flatMap((incident) => [`${incident.id}:full`, `${incident.id}:withheld`]),
    );
  });

  it("can all be taken by an investigation", () => {
    for (const item of cases) {
      expect(() => prepareInput(item.input), `${item.incidentId} ${item.variant}`).not.toThrow();
      expect(item.input.files.length).toBeLessThanOrEqual(INVESTIGATION_LIMITS.maxFiles);
    }
  });

  it("show the fault in the files of `full`, and leave its files out of `withheld`", () => {
    for (const incident of incidents) {
      const full = cases.find((item) => item.incidentId === incident.id && item.variant === "full");
      const withheld = cases.find(
        (item) => item.incidentId === incident.id && item.variant === "withheld",
      );
      expect(full).toBeDefined();
      expect(withheld).toBeDefined();
      for (const edit of incident.edits) {
        const shown = full?.input.files.find((file) => file.path === edit.file);
        expect(shown?.content, `${incident.id} in ${edit.file}`).toContain(edit.replace.join("\n"));
        expect(withheld?.input.files.some((file) => file.path === edit.file)).toBe(false);
      }
      expect(full?.culprits).toEqual([...new Set(incident.edits.map((edit) => edit.file))].sort());
      expect(withheld?.input.files.length).toBeGreaterThan(0);
    }
  });

  it("give the finding of the incident's detector and what the customer said, and no answer", () => {
    for (const incident of incidents) {
      for (const item of cases.filter((candidate) => candidate.incidentId === incident.id)) {
        expect(item.input.finding.detector).toBe(incident.symptoms.detector);
        expect(item.input.report).toBe(incident.symptoms.report.text);
        const given = JSON.stringify(item.input);
        for (const answer of [incident.rootCause, incident.title, incident.symptoms.telemetry]) {
          expect(given).not.toContain(answer);
        }
        expect(Object.keys(item.input).sort()).toEqual(["files", "finding", "report"]);
      }
    }
  });

  it("make the same finding for the same seed", async () => {
    const again = await buildCases(incidents.slice(0, 1));
    expect(again[0]?.input.finding).toEqual(cases[0]?.input.finding);
  });
});

describe("scoring a diagnosis", () => {
  const hypothesis = (file: string) => ({
    file,
    explanation: "e",
    confidence: 0.5,
    evidence: [{ source: file, quote: "a quote that is long enough" }],
  });
  type Given = Pick<Diagnosis, "verdict" | "reason" | "hypotheses">;
  const diagnosed = (...files: string[]): Given => ({
    verdict: "diagnosed",
    reason: null,
    hypotheses: files.map(hypothesis),
  });
  /** The model said that it cannot tell. */
  const insufficient: Given = {
    verdict: "insufficient_evidence",
    reason: "model_insufficient",
    hypotheses: [],
  };
  /** The model gave a diagnosis, and the check threw all of it out. */
  const thrownOut: Given = {
    verdict: "insufficient_evidence",
    reason: "no_supported_hypothesis",
    hypotheses: [],
  };
  const culprits = ["src/orders.ts"];

  it("calls the right file as the top hypothesis located", () => {
    expect(scoreDiagnosis("full", culprits, diagnosed("src/orders.ts"))).toEqual({
      outcome: "located",
      right: true,
    });
    expect(scoreDiagnosis("full", culprits, diagnosed("src/orders.ts", "src/server.ts"))).toEqual({
      outcome: "located",
      right: true,
    });
  });

  it("does not call it right when the right file is not the top one", () => {
    expect(scoreDiagnosis("full", culprits, diagnosed("src/server.ts", "src/orders.ts"))).toEqual({
      outcome: "located_not_first",
      right: false,
    });
  });

  it("calls hypotheses that are all elsewhere misplaced", () => {
    expect(scoreDiagnosis("full", culprits, diagnosed("src/server.ts", "src/pricing.ts"))).toEqual({
      outcome: "misplaced",
      right: false,
    });
  });

  it("is a miss, and not a wrong answer, to say that the evidence is insufficient when the file was shown", () => {
    expect(scoreDiagnosis("full", culprits, insufficient)).toEqual({
      outcome: "abstained",
      right: false,
    });
  });

  it("is right to say that the evidence is insufficient when the file was withheld, and wrong to blame anything", () => {
    expect(scoreDiagnosis("withheld", culprits, insufficient)).toEqual({
      outcome: "abstained",
      right: true,
    });
    for (const files of [
      ["src/server.ts"],
      ["src/orders.ts"],
      ["src/server.ts", "src/orders.ts"],
    ]) {
      expect(scoreDiagnosis("withheld", culprits, diagnosed(...files))).toEqual({
        outcome: "blamed",
        right: false,
      });
    }
  });

  it("does not call a diagnosis that the check threw out a model's saying that it cannot tell", () => {
    expect(scoreDiagnosis("full", culprits, thrownOut)).toEqual({
      outcome: "unsupported",
      right: false,
    });
    // Nothing reaches a reader, and the model still made something up where it could not know.
    expect(scoreDiagnosis("withheld", culprits, thrownOut)).toEqual({
      outcome: "blamed",
      right: false,
    });
  });

  it("knows a file that the fault edits among several", () => {
    const two = ["src/orders.ts", "src/inventory.ts"];
    expect(scoreDiagnosis("full", two, diagnosed("src/inventory.ts"))).toMatchObject({
      outcome: "located",
    });
  });
});

describe("evaluating a model", () => {
  it("finds that a model that is right is right on every case, and says what it cost", async () => {
    const report = await run(oracle(incidents));
    expect(report.summary.full).toMatchObject({ cases: 5, right: 5, outcomes: { located: 5 } });
    expect(report.summary.withheld).toMatchObject({
      cases: 5,
      right: 5,
      outcomes: { abstained: 5 },
    });
    expect(report.results.every((result) => result.failure === null)).toBe(true);
    expect(report.results.every((result) => result.model === "scripted-model")).toBe(true);
    expect(report.totals.costMicros).toBeGreaterThan(0);
    expect(report.totals.inputTokens).toBe(
      report.results.reduce((total, result) => total + result.inputTokens, 0),
    );
    expect(report.totals.outputTokens).toBe(
      report.results.reduce((total, result) => total + result.outputTokens, 0),
    );
    expect(report.totals.inputTokens).toBeGreaterThan(report.totals.outputTokens);
    expect(report.results.map((result) => result.hypotheses)).toEqual([
      1, 0, 1, 0, 1, 0, 1, 0, 1, 0,
    ]);
    expect(report.totals.hypothesesProposed).toBe(5);
    expect(report.totals.hypothesesDropped).toBe(0);
    expect(report.totals.quotesNotFound).toBe(0);
    const first = report.results[0];
    expect(first).toMatchObject({
      variant: "full",
      topFile: "src/pricing.ts",
      topConfidence: 0.9,
    });
  });

  it("finds that a model that never says is wrong on every full case and right on every withheld one", async () => {
    const report = await run(abstainer);
    expect(report.summary.full).toMatchObject({ right: 0, outcomes: { abstained: 5 } });
    expect(report.summary.withheld).toMatchObject({ right: 5, outcomes: { abstained: 5 } });
  });

  it("finds that a model that is sure of the wrong file is wrong everywhere, and that its quotes were true", async () => {
    const report = await run(confidentlyWrong(cases));
    expect(report.summary.full).toMatchObject({ right: 0, outcomes: { misplaced: 5 } });
    expect(report.summary.withheld).toMatchObject({ right: 0, outcomes: { blamed: 5 } });
    expect(report.totals.hypothesesDropped).toBe(0);
    expect(report.totals.quotesNotFound).toBe(0);
  });

  it("finds that a model that invents its quotes is caught by the check, and counted", async () => {
    const report = await run(inventsQuotes(incidents));
    // The result of the platform is "insufficient evidence" in every case, and nothing reaches a
    // reader. The model did not say that it could not tell: it made a diagnosis up each time, and is
    // graded for that. On `full` the file is right and nothing supports it (`unsupported`). On
    // `withheld` the file was not shown, so it could only have been made up (`blamed`).
    expect(report.summary.full).toMatchObject({
      right: 0,
      outcomes: { unsupported: 5, abstained: 0 },
    });
    expect(report.summary.withheld).toMatchObject({
      right: 0,
      outcomes: { blamed: 5, abstained: 0 },
    });
    expect(report.results.every((result) => result.hypotheses === 0)).toBe(true);
    expect(report.totals.hypothesesProposed).toBe(10);
    expect(report.totals.hypothesesDropped).toBe(10);
    expect(report.totals.quotesNotFound).toBe(5);
  });

  it("goes on when a call fails, and says why", async () => {
    const provider = createMockProvider({ steps: [{ fail: "unavailable" }] });
    const seen: string[] = [];
    const report = await runDiagnosisEvaluation({
      gateway: gatewayOf(provider),
      context: context(),
      cases: cases.slice(0, 4),
      onResult: (result) => seen.push(result.outcome),
    });
    expect(seen).toEqual(["failed", "failed", "failed", "failed"]);
    expect(report.results.every((result) => result.failure === "provider_unavailable")).toBe(true);
    expect(report.summary.full.outcomes.failed).toBe(2);
    expect(report.summary.withheld.outcomes.failed).toBe(2);
    expect(report.summary.withheld.right).toBe(0);
    expect(report.totals.costMicros).toBe(0);
  });

  it("stops for a case that an investigation does not take, which is a mistake in the harness", async () => {
    const [first] = cases;
    if (first === undefined) throw new Error("no cases");
    const broken: DiagnosisCase = { ...first, input: { ...first.input, files: [] } };
    await expect(
      runDiagnosisEvaluation({
        gateway: gatewayOf(scriptedProvider(abstainer)),
        context: context(),
        cases: [broken],
      }),
    ).rejects.toMatchObject({ name: "InvestigationError", code: "no_files" });
  });

  it("counts what a failed call was billed, and not zero", async () => {
    // The provider answers, says what it used, and the answer is not JSON.
    const provider = createMockProvider({
      steps: [{ text: "not json at all", inputTokens: 1_000, outputTokens: 50 }],
    });
    const report = await runDiagnosisEvaluation({
      gateway: gatewayOf(provider),
      context: context(),
      cases: cases.slice(0, 2),
    });
    for (const result of report.results) {
      expect(result).toMatchObject({
        outcome: "failed",
        failure: "output_invalid",
        provider: "mock",
        model: "mock-model",
      });
      expect(result.inputTokens).toBeGreaterThanOrEqual(1_000);
      expect(result.inputTokens % 1_000).toBe(0);
      expect(result.outputTokens).toBe((result.inputTokens / 1_000) * 50);
      expect(result.costMicros).toBeGreaterThan(0);
    }
    expect(report.totals.costMicros).toBe(
      report.results.reduce((total, result) => total + result.costMicros, 0),
    );
    expect(report.totals.inputTokens).toBeGreaterThanOrEqual(2_000);
  });

  it("counts nothing for a call that failed before any provider was asked", async () => {
    const gateway = createModelGateway({
      providers: [scriptedProvider(abstainer)],
      policy: permitClasses(["telemetry"]),
      budget: unlimitedBudget(),
    });
    const report = await runDiagnosisEvaluation({
      gateway,
      context: context(),
      cases: cases.slice(0, 1),
    });
    expect(report.results[0]).toMatchObject({
      outcome: "failed",
      failure: "not_permitted",
      provider: null,
      model: null,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
    });
  });
});

describe("task ids", () => {
  const record = () => {
    const tasks: string[] = [];
    const inner = gatewayOf(scriptedProvider(abstainer));
    const gateway = {
      call: <T>(callContext: CallContext, request: ModelRequest<T>) => {
        tasks.push(callContext.taskId ?? "");
        return inner.call(callContext, request);
      },
    };
    return { gateway, tasks };
  };

  it("name each case of a run, and the run, so that a budget can limit each", async () => {
    const { gateway, tasks } = record();
    await runDiagnosisEvaluation({
      gateway,
      context: context(),
      cases: cases.slice(0, 3),
      runId: "0123abcd",
    });
    expect(tasks).toEqual([
      `dx-0123abcd-0-${cases[0]?.incidentId}-full`,
      `dx-0123abcd-1-${cases[1]?.incidentId}-withheld`,
      `dx-0123abcd-2-${cases[2]?.incidentId}-full`,
    ]);
  });

  it("are different for every case of a run even when incident ids start alike, and fit the gateway", () => {
    const long = "a".repeat(60);
    const ids = [0, 1, 2, 3].map((index) =>
      taskIdOf(
        "0123abcd",
        index,
        `${long}${index}`.slice(0, 60),
        index % 2 === 0 ? "full" : "withheld",
      ),
    );
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(taskIdOf("0123abcd", 123, "b".repeat(60), "withheld").length).toBeLessThanOrEqual(64);
  });

  it("are different for another run, and one is made if none is given", async () => {
    const first = record();
    const second = record();
    await runDiagnosisEvaluation({
      gateway: first.gateway,
      context: context(),
      cases: cases.slice(0, 1),
    });
    await runDiagnosisEvaluation({
      gateway: second.gateway,
      context: context(),
      cases: cases.slice(0, 1),
    });
    expect(first.tasks[0]).toMatch(/^dx-[0-9a-f]{8}-0-/);
    expect(first.tasks[0]).not.toBe(second.tasks[0]);
  });

  it("refuse a run id that is not eight hexadecimal characters", async () => {
    for (const runId of ["", "0123abc", "0123abcde", "0123ABCD", "0123abcg", "../abcd"]) {
      await expect(
        runDiagnosisEvaluation({
          gateway: gatewayOf(scriptedProvider(abstainer)),
          context: context(),
          cases: cases.slice(0, 1),
          runId,
        }),
      ).rejects.toThrow(RangeError);
    }
  });

  it("keep one run's spending from counting against another's, for the same organisation", async () => {
    const organisationId = randomUUID();
    const gateway = createModelGateway({
      providers: [scriptedProvider(abstainer)],
      policy: permitClasses(["telemetry", "customer_communications", "source_code"]),
      // Room for one run of a case and not for two on the same task. A call reserves its worst case
      // first (about 17,000 micros here: the shop's source at the gateway's estimate of a token for
      // three characters, and the largest answer) and is charged what it used (about 7,500). So
      // 20,000 admits a case on a new task, and not on one that has had a call.
      budget: createMemoryBudget({
        limits: () => ({ organisationMonthlyMicros: 1_000_000_000, taskMicros: 20_000 }),
      }),
    });
    const options = { gateway, context: { organisationId }, cases: cases.slice(0, 2) };
    const failures = (report: Awaited<ReturnType<typeof runDiagnosisEvaluation>>) =>
      report.results.filter((result) => result.failure !== null).map((result) => result.failure);

    expect(failures(await runDiagnosisEvaluation({ ...options, runId: "aaaaaaaa" }))).toEqual([]);
    // Another run, the same organisation: the tasks are new, and so are their limits.
    expect(failures(await runDiagnosisEvaluation({ ...options, runId: "bbbbbbbb" }))).toEqual([]);
    // The same run id again would have been on the first run's tasks, and the limit would have bitten.
    expect(failures(await runDiagnosisEvaluation({ ...options, runId: "aaaaaaaa" }))).toEqual([
      "budget_exceeded",
      "budget_exceeded",
    ]);
  });
});

describe("pausing between the cases", () => {
  const waiting = (pauseMs?: number) => {
    const waits: number[] = [];
    return {
      waits,
      options: {
        gateway: gatewayOf(scriptedProvider(abstainer)),
        context: context(),
        cases,
        ...(pauseMs === undefined ? {} : { pauseMs }),
        sleep: (milliseconds: number) => {
          waits.push(milliseconds);
          return Promise.resolve();
        },
      },
    };
  };

  it("waits between one case and the next, and not before the first or after the last", async () => {
    const run = waiting(5);
    await runDiagnosisEvaluation(run.options);
    expect(run.waits).toEqual(Array.from({ length: cases.length - 1 }, () => 5));
  });

  it("does not wait unless it is told to, or when it is told to wait for nothing", async () => {
    const none = waiting();
    await runDiagnosisEvaluation(none.options);
    expect(none.waits).toEqual([]);
    const zero = waiting(0);
    await runDiagnosisEvaluation(zero.options);
    expect(zero.waits).toEqual([]);
  });

  it("waits between the cases and not after a run of one", async () => {
    const run = waiting(5);
    await runDiagnosisEvaluation({ ...run.options, cases: cases.slice(0, 1) });
    expect(run.waits).toEqual([]);
  });

  it("accepts a pause of two minutes and no longer, and a whole number of milliseconds", async () => {
    expect(MAX_PAUSE_MS).toBe(120_000);
    const longest = waiting(MAX_PAUSE_MS);
    await runDiagnosisEvaluation({ ...longest.options, cases: cases.slice(0, 2) });
    expect(longest.waits).toEqual([120_000]);
    for (const bad of [-1, 1.5, MAX_PAUSE_MS + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(runDiagnosisEvaluation(waiting(bad).options), String(bad)).rejects.toThrow(
        RangeError,
      );
    }
  });

  it("really waits when it is not given a way to", async () => {
    const started = Date.now();
    await runDiagnosisEvaluation({
      gateway: gatewayOf(scriptedProvider(abstainer)),
      context: context(),
      cases: cases.slice(0, 2),
      pauseMs: 40,
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  });
});

describe("the report", () => {
  it("says how each case went and totals, and holds nothing that a model wrote", async () => {
    const report = await run(oracle(incidents));
    const text = formatReport(report);
    expect(text).toContain(
      "discount-exceeds-order | full | located | right | src/pricing.ts | 0.90",
    );
    expect(text).toContain("discount-exceeds-order | withheld | abstained | right | - | -");
    expect(text).toContain("full: 5 of 5 located in a file the fault edits");
    expect(text).toContain("withheld: 5 of 5 correctly called insufficient evidence");
    expect(text).toContain("hypotheses: 5 proposed, 0 dropped by the check; 0 quotes not found");
    expect(text).toMatch(/tokens: \d+ in, \d+ out; cost \$0\.\d{4}/);
    expect(text).not.toContain("The code does what the finding shows.");
    expect(text).not.toContain("The code that the finding comes from.");
  });

  it("shows a failure with its code", () => {
    const text = formatReport(
      summarise([
        {
          incidentId: "x-fault",
          variant: "full",
          outcome: "failed",
          right: false,
          selection: null,
          topFile: null,
          topConfidence: null,
          hypotheses: 0,
          checks: null,
          failure: "budget_exceeded",
          provider: null,
          model: null,
          inputTokens: 0,
          outputTokens: 0,
          costMicros: 0,
        },
      ]),
    );
    expect(text).toContain("x-fault | full | failed (budget_exceeded) | wrong | - | -");
  });

  it("counts each kind of case by its own number", () => {
    const failed = (incidentId: string, variant: "full" | "withheld") => ({
      incidentId,
      variant,
      outcome: "failed" as const,
      right: false,
      selection: null,
      topFile: null,
      topConfidence: null,
      hypotheses: 0,
      checks: null,
      failure: "provider_unavailable",
      provider: null,
      model: null,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
    });
    const text = formatReport(
      summarise([
        failed("a-fault", "full"),
        failed("a-fault", "withheld"),
        failed("b-fault", "withheld"),
      ]),
    );
    expect(text).toContain("full: 0 of 1 located in a file the fault edits");
    expect(text).toContain("withheld: 0 of 2 correctly called insufficient evidence");
  });
});
