import { randomUUID } from "node:crypto";
import {
  createModelGateway,
  permitClasses,
  unlimitedBudget,
  type ModelProvider,
} from "@codemugs/model-gateway";
import { CHOOSE_LIMITS, DEFAULT_FILE_BUDGET, prepareInput } from "@codemugs/root-cause-analysis";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadIncidents } from "./catalogue.js";
import { buildCases, type DiagnosisCase, type SelectionStats } from "./diagnosis-cases.js";
import { formatReport, runDiagnosisEvaluation } from "./diagnosis-run.js";
import { OUTCOMES, scoreNotAsked } from "./diagnosis-score.js";
import type { Incident } from "./schema.js";
import { abstainer, oracle, scriptedProvider, type Behaviour } from "./scripted-model.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

let incidents: Incident[];
let everything: DiagnosisCase[];
let chosen: DiagnosisCase[];
let wide: DiagnosisCase[];

beforeAll(async () => {
  incidents = await loadIncidents();
  everything = await buildCases(incidents);
  // The default budget of the choice, and one that is wide enough for this shop's larger files.
  chosen = await buildCases(incidents, { fileBudget: {} });
  wide = await buildCases(incidents, { fileBudget: { maxCharacters: 20_000 } });
});

function gatewayOf(provider: ModelProvider) {
  return createModelGateway({
    providers: [provider],
    policy: permitClasses(["telemetry", "customer_communications", "source_code"]),
    budget: unlimitedBudget(),
  });
}

const characters = (files: readonly { content: string }[]): number =>
  files.reduce((sum, file) => sum + file.content.length, 0);

describe("the files that a case shows, when they are chosen", () => {
  it("are all of them when there is no budget, and then there is nothing to say about a choice", () => {
    for (const item of everything) expect(item.selection).toBeNull();
  });

  it("are some of the files that were offered, unchanged, within the budget, and never the file of the fault in `withheld`", () => {
    expect(chosen.map((item) => item.incidentId)).toEqual(
      everything.map((item) => item.incidentId),
    );
    expect(chosen.map((item) => item.variant)).toEqual(everything.map((item) => item.variant));
    for (const [index, item] of chosen.entries()) {
      const offered = everything[index];
      const label = `${item.incidentId} ${item.variant}`;
      expect(item.selection, label).not.toBeNull();
      const files = item.input.files;
      expect(files.length, label).toBeLessThanOrEqual(DEFAULT_FILE_BUDGET.maxFiles);
      expect(characters(files), label).toBeLessThanOrEqual(DEFAULT_FILE_BUDGET.maxCharacters);
      for (const file of files) {
        expect(
          offered?.input.files.find((one) => one.path === file.path),
          label,
        ).toEqual(file);
      }
      if (item.variant === "withheld") {
        expect(
          files.some((file) => item.culprits.includes(file.path)),
          label,
        ).toBe(false);
      }
      // What was said of the choice is what the choice was.
      expect(item.selection, label).toEqual({
        offered: offered?.input.files.length ?? -1,
        chosen: files.length,
        offeredCharacters: characters(offered?.input.files ?? []),
        chosenCharacters: characters(files),
        culpritsKept:
          item.variant === "full"
            ? item.culprits.every((path) => files.some((file) => file.path === path))
            : null,
      } satisfies SelectionStats);
      // The finding and the customer's message are the same: only the files change.
      expect(item.input.finding, label).toEqual(offered?.input.finding);
      expect(item.input.report, label).toBe(offered?.input.report);
    }
  });

  it("are far fewer than the shop has, and can all be taken by an investigation", () => {
    for (const item of chosen) {
      expect(() => prepareInput(item.input)).not.toThrow();
      expect(item.selection?.chosenCharacters).toBeLessThan(
        (item.selection?.offeredCharacters ?? 0) * 0.6,
      );
    }
  });

  it("keep the file of the fault in most of the full cases at the default budget, and in all of them when it is wider", () => {
    // The measurement that ADR 0052 gives, on this shop and these five faults. It is a floor, so that
    // a better choice does not fail it and a worse one does.
    const kept = (cases: readonly DiagnosisCase[]): number =>
      cases.filter((item) => item.selection?.culpritsKept === true).length;
    expect(kept(chosen)).toBeGreaterThanOrEqual(4);
    expect(kept(wide)).toBe(5);
    expect(wide.every((item) => (item.selection?.chosenCharacters ?? 0) <= 20_000)).toBe(true);
  });

  it("refuse a budget that a choice does not take, which is a mistake in the harness", async () => {
    await expect(
      buildCases(incidents.slice(0, 1), { fileBudget: { maxCharacters: 0 } }),
    ).rejects.toMatchObject({ code: "invalid_budget" });
    await expect(
      buildCases(incidents.slice(0, 1), {
        fileBudget: { maxCharacters: CHOOSE_LIMITS.maxCharacters + 1 },
      }),
    ).rejects.toMatchObject({ code: "invalid_budget" });
  });
});

describe("evaluating a model on the files that are chosen", () => {
  const context = () => ({ organisationId: randomUUID() });

  it("finds that a model that is right whenever the file is shown is right as often as the file was kept", async () => {
    for (const cases of [chosen, wide]) {
      const report = await runDiagnosisEvaluation({
        gateway: gatewayOf(scriptedProvider(oracle(incidents))),
        context: context(),
        cases,
      });
      const kept = cases.filter((item) => item.selection?.culpritsKept === true).length;
      expect(report.summary.full.right).toBe(kept);
      expect(report.summary.full.outcomes.located).toBe(kept);
      // What was not shown cannot be found, and the model says so.
      expect(report.summary.full.outcomes.abstained).toBe(5 - kept);
      expect(report.summary.withheld).toMatchObject({ right: 5, outcomes: { abstained: 5 } });
    }
  });

  it("sends less for the same cases", async () => {
    const tokens = async (cases: readonly DiagnosisCase[]): Promise<number> =>
      (
        await runDiagnosisEvaluation({
          gateway: gatewayOf(scriptedProvider(abstainer)),
          context: context(),
          cases,
        })
      ).totals.inputTokens;
    expect(await tokens(chosen)).toBeLessThan((await tokens(everything)) * 0.7);
  });

  it("asks no model about a case that chose nothing, and says so, and counts it right only for `withheld`", async () => {
    const complete = vi.fn<Behaviour>(() => {
      throw new Error("no model should be asked");
    });
    const base = chosen[0] as DiagnosisCase;
    const stats = base.selection as SelectionStats satisfies SelectionStats;
    const nothing = (variant: "full" | "withheld"): DiagnosisCase => ({
      ...base,
      variant,
      input: { ...base.input, files: [] },
      selection: {
        ...stats,
        chosen: 0,
        chosenCharacters: 0,
        culpritsKept: variant === "full" ? false : null,
      },
    });
    const seen: string[] = [];
    const report = await runDiagnosisEvaluation({
      gateway: gatewayOf(scriptedProvider(complete)),
      context: context(),
      cases: [nothing("full"), nothing("withheld")],
      onResult: (result) => seen.push(`${result.variant}:${result.outcome}`),
    });
    expect(complete).not.toHaveBeenCalled();
    expect(seen).toEqual(["full:not_asked", "withheld:not_asked"]);
    expect(report.summary.full).toMatchObject({ right: 0, outcomes: { not_asked: 1 } });
    expect(report.summary.withheld).toMatchObject({ right: 1, outcomes: { not_asked: 1 } });
    // It costs nothing and names no provider, and is not a failure.
    for (const result of report.results) {
      expect(result).toMatchObject({
        failure: null,
        provider: null,
        model: null,
        inputTokens: 0,
        outputTokens: 0,
        costMicros: 0,
        checks: null,
        topFile: null,
      });
    }
    expect(report.totals).toMatchObject({ inputTokens: 0, outputTokens: 0, costMicros: 0 });
  });

  it("still stops for a case with no files where nothing was chosen, which is a mistake in the harness", async () => {
    const base = everything[0] as DiagnosisCase;
    await expect(
      runDiagnosisEvaluation({
        gateway: gatewayOf(scriptedProvider(abstainer)),
        context: context(),
        cases: [{ ...base, input: { ...base.input, files: [] } }],
      }),
    ).rejects.toMatchObject({ code: "no_files" });
  });

  it("waits between requests, and not for a case that asks nothing", async () => {
    const base = chosen[0] as DiagnosisCase;
    const stats = base.selection as SelectionStats;
    const asks = base;
    const skips: DiagnosisCase = {
      ...base,
      input: { ...base.input, files: [] },
      selection: { ...stats, chosen: 0, chosenCharacters: 0 },
    };
    const sleeps = async (cases: DiagnosisCase[]): Promise<number[]> => {
      const waited: number[] = [];
      await runDiagnosisEvaluation({
        gateway: gatewayOf(scriptedProvider(abstainer)),
        context: context(),
        cases,
        pauseMs: 5_000,
        sleep: (ms) => {
          waited.push(ms);
          return Promise.resolve();
        },
      });
      return waited;
    };
    // Between the two requests there is one pause, whatever lies between them.
    expect(await sleeps([asks, skips, asks])).toEqual([5_000]);
    expect(await sleeps([asks, asks])).toEqual([5_000]);
    // Before the first request, and after the last, there is none.
    expect(await sleeps([skips, asks])).toEqual([]);
    expect(await sleeps([asks, skips])).toEqual([]);
    expect(await sleeps([skips, skips])).toEqual([]);
  });
});

describe("scoring a case that was not asked", () => {
  it("is the platform's answer of insufficient evidence: right where there is no cause to show, and a miss where there is", () => {
    expect(scoreNotAsked("withheld")).toEqual({ outcome: "not_asked", right: true });
    expect(scoreNotAsked("full")).toEqual({ outcome: "not_asked", right: false });
    expect(OUTCOMES).toContain("not_asked");
  });
});

describe("the report of a choice of files", () => {
  it("says how many files and characters were shown, in how many full cases the fault's file was among them, and how many cases were not asked", async () => {
    const report = await runDiagnosisEvaluation({
      gateway: gatewayOf(scriptedProvider(oracle(incidents))),
      context: { organisationId: randomUUID() },
      cases: wide,
    });
    const text = formatReport(report);
    const files = wide.reduce((sum, item) => sum + (item.selection?.chosen ?? 0), 0);
    const offered = wide.reduce((sum, item) => sum + (item.selection?.offered ?? 0), 0);
    expect(text).toContain(`files: ${files} of ${offered} shown, `);
    expect(text).toContain(
      "the fault's file was among them in 5 of 5 full cases; 0 cases not asked",
    );
    expect(text).toMatch(/files: \d+ of \d+ shown, \d+ of \d+ characters;/);
  });

  it("says nothing of a choice where every file was shown", async () => {
    const report = await runDiagnosisEvaluation({
      gateway: gatewayOf(scriptedProvider(oracle(incidents))),
      context: { organisationId: randomUUID() },
      cases: everything,
    });
    expect(formatReport(report)).not.toContain("files:");
  });
});
