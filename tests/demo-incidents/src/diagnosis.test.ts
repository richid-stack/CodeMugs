import { randomUUID } from "node:crypto";
import {
  createMockProvider,
  createModelGateway,
  permitClasses,
  unlimitedBudget,
  type ModelProvider,
} from "@codemugs/model-gateway";
import { INVESTIGATION_LIMITS, prepareInput, type Diagnosis } from "@codemugs/root-cause-analysis";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadIncidents } from "./catalogue.js";
import { buildCases, readShopSource, type DiagnosisCase } from "./diagnosis-cases.js";
import { formatReport, runDiagnosisEvaluation, summarise } from "./diagnosis-run.js";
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
  const diagnosed = (...files: string[]): Pick<Diagnosis, "verdict" | "hypotheses"> => ({
    verdict: "diagnosed",
    hypotheses: files.map(hypothesis),
  });
  const insufficient: Pick<Diagnosis, "verdict" | "hypotheses"> = {
    verdict: "insufficient_evidence",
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
    // On `full` the file is right and nothing supports it: insufficient evidence, and a miss. On
    // `withheld` the file was not shown, so the hypothesis is dropped for that, and it is right.
    expect(report.summary.full).toMatchObject({ right: 0, outcomes: { abstained: 5 } });
    expect(report.summary.withheld).toMatchObject({ right: 5, outcomes: { abstained: 5 } });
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

  it("names a task for each case, so that a budget can limit each", async () => {
    const provider = scriptedProvider(abstainer);
    const tasks: string[] = [];
    const gateway = {
      call: (
        callContext: { taskId?: string },
        ...rest: Parameters<ReturnType<typeof gatewayOf>["call"]> extends [unknown, ...infer R]
          ? R
          : never
      ) => {
        tasks.push(callContext.taskId ?? "");
        return gatewayOf(provider).call({ organisationId: randomUUID() }, ...rest);
      },
    };
    await runDiagnosisEvaluation({
      gateway: gateway as never,
      context: context(),
      cases: cases.slice(0, 2),
    });
    expect(tasks).toEqual([
      `diagnose-${cases[0]?.incidentId}-full`,
      `diagnose-${cases[0]?.incidentId}-withheld`,
    ]);
    for (const task of tasks) expect(task).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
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
