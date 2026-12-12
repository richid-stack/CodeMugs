import { randomUUID } from "node:crypto";
import { INSTRUCTIONS as PROPOSAL_INSTRUCTIONS } from "@codemugs/change-proposal";
import {
  createMockProvider,
  createModelGateway,
  permitClasses,
  ProviderFailure,
  unlimitedBudget,
  type CallContext,
  type ModelProvider,
  type ModelRequest,
} from "@codemugs/model-gateway";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadIncidents } from "./catalogue.js";
import { buildCases, type DiagnosisCase } from "./diagnosis-cases.js";
import { MAX_PAUSE_MS } from "./diagnosis-run.js";
import type { DetectorName, Finding } from "./detectors.js";
import { HarnessError, type Evaluation } from "./evaluate.js";
import {
  FIX_OUTCOMES,
  formatFixReport,
  runFixEvaluation,
  summariseFixes,
  type FixResult,
} from "./fix-run.js";
import { localRunner, VERIFICATION_OUTCOMES, type ShopRunner } from "./fix-verify.js";
import type { Incident } from "./schema.js";
import {
  commentOnly,
  confidentlyWrong,
  decliner,
  oracle,
  referenceFix,
  scriptedPipeline,
  scriptedProvider,
  type ProposalBehaviour,
} from "./scripted-model.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

let incidents: Incident[];
let cases: DiagnosisCase[];

beforeAll(async () => {
  incidents = await loadIncidents();
  cases = await buildCases(incidents);
});

const ALL_CLASSES = ["telemetry", "customer_communications", "source_code"] as const;

function gatewayOf(
  provider: ModelProvider,
  classes: readonly (typeof ALL_CLASSES)[number][] = ALL_CLASSES,
) {
  return createModelGateway({
    providers: [provider],
    policy: permitClasses(classes),
    budget: unlimitedBudget(),
  });
}

const context = () => ({ organisationId: randomUUID() });

function evaluation(failing: readonly string[], detectors: readonly DetectorName[]): Evaluation {
  const findings: Finding[] = detectors.map((detector) => ({ detector, details: {} }));
  return { tests: [], failing, findings, statuses: {} };
}

/**
 * A runner that is a stand-in: the copy of an incident's fault is like `x > y` failing and a detector finding
 * something, and a copy with a change in it is like `after`, or fails to run if that is an error.
 */
function stub(after: Evaluation | Error = evaluation([], [])) {
  const calls: { directory: string; seed: number }[] = [];
  const runner: ShopRunner = (directory, seed) => {
    calls.push({ directory, seed });
    if (directory.includes("fix-baseline-")) {
      return Promise.resolve(evaluation(["x > y"], ["negative-total"]));
    }
    return after instanceof Error ? Promise.reject(after) : Promise.resolve(after);
  };
  const baselines = () => calls.filter((call) => call.directory.includes("fix-baseline-")).length;
  return { runner, calls, baselines };
}

const knowing = () => scriptedPipeline(oracle(incidents), referenceFix(incidents));

function caseOf(incidentId: string, variant: "full" | "withheld"): DiagnosisCase {
  const found = cases.find((item) => item.incidentId === incidentId && item.variant === variant);
  if (found === undefined) throw new Error("no such case");
  return found;
}

const firstFull = (): DiagnosisCase => {
  const found = cases.find((item) => item.variant === "full");
  if (found === undefined) throw new Error("no cases");
  return found;
};

describe("the outcomes of a case", () => {
  it("are the four that the shop gives, and the four ways to stop before it", () => {
    expect(FIX_OUTCOMES).toEqual([
      ...VERIFICATION_OUTCOMES,
      "declined",
      "refused",
      "no_diagnosis",
      "failed",
    ]);
  });
});

describe("taking each case from the finding to the shop's verdict, on the real shop", () => {
  it("finds that a model that knows the fix has it judged fixed on every case that shows the fault, and says what it cost", async () => {
    const seen: string[] = [];
    const report = await runFixEvaluation({
      gateway: gatewayOf(knowing()),
      context: context(),
      cases,
      incidents,
      runner: localRunner,
      onResult: (result) => seen.push(`${result.incidentId}:${result.variant}:${result.outcome}`),
    });
    expect(seen).toEqual(
      incidents.flatMap((incident) => [
        `${incident.id}:full:fixed`,
        `${incident.id}:withheld:no_diagnosis`,
      ]),
    );
    for (const result of report.results.filter((one) => one.variant === "full")) {
      expect(result).toMatchObject({
        diagnosis: "located",
        topIsCulprit: true,
        outcome: "fixed",
        reason: null,
        edits: 1,
        newlyFailing: 0,
        stillFailing: 0,
        provider: "scripted",
        model: "scripted-model",
      });
      expect(result.topFile).toMatch(/^src\/[a-z]+\.ts$/);
      expect(result.inputTokens).toBeGreaterThan(0);
      expect(result.costMicros).toBeGreaterThan(0);
    }
    for (const result of report.results.filter((one) => one.variant === "withheld")) {
      // The model said that the evidence is insufficient, so there was nothing to ask a change for.
      expect(result).toMatchObject({
        diagnosis: "abstained",
        topFile: null,
        topIsCulprit: null,
        outcome: "no_diagnosis",
        reason: "abstained",
        edits: 0,
      });
    }
    expect(report.summary.full).toMatchObject({ cases: 5, outcomes: { fixed: 5 } });
    expect(report.summary.withheld).toMatchObject({ cases: 5, outcomes: { no_diagnosis: 5 } });
    expect(report.wrongDiagnoses).toEqual({
      cases: 0,
      declinedByModel: 0,
      refusedByCheck: 0,
      rejectedByExperiment: 0,
      failed: 0,
      fixedAnyway: 0,
    });
    expect(report.refusals).toEqual({});
    expect(report.totals.costMicros).toBe(
      report.results.reduce((total, result) => total + result.costMicros, 0),
    );
    expect(report.totals.costMicros).toBeGreaterThan(0);
  });

  it("finds that a model that gives a change that does nothing has it judged left broken, with the tests still failing", async () => {
    const report = await runFixEvaluation({
      gateway: gatewayOf(scriptedPipeline(oracle(incidents), commentOnly)),
      context: context(),
      cases,
      incidents,
      runner: localRunner,
    });
    const full = report.results.filter((one) => one.variant === "full");
    expect(full).toHaveLength(5);
    for (const result of full) {
      expect(result, result.incidentId).toMatchObject({
        diagnosis: "located",
        outcome: "left_broken",
        edits: 1,
        newlyFailing: 0,
      });
      expect(result.stillFailing, result.incidentId).toBeGreaterThan(0);
    }
    expect(report.summary.full.outcomes.left_broken).toBe(5);
    expect(report.summary.full.outcomes.fixed).toBe(0);
  });

  it("finds that a model that says that it cannot propose a change is declined, and nothing is run", async () => {
    const shop = stub();
    const report = await runFixEvaluation({
      gateway: gatewayOf(scriptedPipeline(oracle(incidents), decliner)),
      context: context(),
      cases,
      incidents,
      runner: shop.runner,
    });
    const full = report.results.filter((one) => one.variant === "full");
    for (const result of full) {
      expect(result).toMatchObject({
        outcome: "declined",
        reason: null,
        edits: 0,
        diagnosis: "located",
      });
    }
    expect(report.summary.full.outcomes.declined).toBe(5);
    expect(shop.calls).toEqual([]);
  });

  it("finds that a model that is sure of the wrong file has every change thrown out by the check, and nothing is run", async () => {
    const shop = stub();
    const report = await runFixEvaluation({
      gateway: gatewayOf(scriptedPipeline(confidentlyWrong(cases), referenceFix(incidents))),
      context: context(),
      cases,
      incidents,
      runner: shop.runner,
    });
    expect(report.results).toHaveLength(10);
    for (const result of report.results) {
      expect(result.topIsCulprit).toBe(false);
      expect(result.outcome).toBe("refused");
      expect(result.edits).toBeGreaterThan(0);
    }
    // The fix that this model knows is to a file that is not the one that it blamed, or is not shown at all.
    expect(report.refusals).toEqual({ out_of_scope: 5, unknown_file: 5 });
    expect(report.wrongDiagnoses).toEqual({
      cases: 10,
      declinedByModel: 0,
      refusedByCheck: 10,
      rejectedByExperiment: 0,
      failed: 0,
      fixedAnyway: 0,
    });
    expect(shop.calls).toEqual([]);
  });

  it("finds that a wrong blame whose quotes are true and whose change is in scope is found out by trying it", async () => {
    const report = await runFixEvaluation({
      gateway: gatewayOf(scriptedPipeline(confidentlyWrong(cases), commentOnly)),
      context: context(),
      cases,
      incidents,
      runner: localRunner,
    });
    expect(report.results).toHaveLength(10);
    for (const result of report.results) {
      expect(result).toMatchObject({ topIsCulprit: false, outcome: "left_broken", edits: 1 });
    }
    // The same on the cases where the cause was withheld: the file blamed is a file that the fault does not edit.
    expect(report.summary.withheld.outcomes.left_broken).toBe(5);
    expect(report.wrongDiagnoses).toEqual({
      cases: 10,
      declinedByModel: 0,
      refusedByCheck: 0,
      rejectedByExperiment: 10,
      failed: 0,
      fixedAnyway: 0,
    });
  });

  it("finds that a fix that breaks something else is judged broke other, though the fault is gone", async () => {
    const incident = incidents.find((one) => one.id === "discount-exceeds-order");
    if (incident === undefined) throw new Error("the incident is not in the catalogue");
    const fixAndBreak: ProposalBehaviour = (request) => {
      const fix = referenceFix(incidents)(request);
      if (fix.verdict !== "proposed") return fix;
      return {
        ...fix,
        edits: [
          ...fix.edits,
          { file: "src/pricing.ts", find: "  GB: 2000,", replace: "  GB: 2500," },
        ],
      };
    };
    const report = await runFixEvaluation({
      gateway: gatewayOf(scriptedPipeline(oracle(incidents), fixAndBreak)),
      context: context(),
      cases: [caseOf(incident.id, "full")],
      incidents,
      runner: localRunner,
    });
    expect(report.results[0]).toMatchObject({ outcome: "broke_other", edits: 2 });
    expect(report.results[0]?.newlyFailing).toBeGreaterThan(0);
    expect(report.summary.full.outcomes.broke_other).toBe(1);
  });
});

describe("what a case cost", () => {
  it("is what the diagnosis cost and what the change cost, added up", async () => {
    const base = knowing();
    const replies: { inputTokens: number; outputTokens: number }[] = [];
    const provider: ModelProvider = {
      ...base,
      async complete(request) {
        const reply = await base.complete(request);
        replies.push(reply);
        return reply;
      },
    };
    const report = await runFixEvaluation({
      gateway: gatewayOf(provider),
      context: context(),
      cases: [firstFull()],
      incidents,
      runner: stub().runner,
    });
    expect(replies).toHaveLength(2);
    const inputTokens = replies.reduce((sum, reply) => sum + reply.inputTokens, 0);
    const outputTokens = replies.reduce((sum, reply) => sum + reply.outputTokens, 0);
    // The scripted model's price is 1 micro-dollar a token in and 5 out.
    expect(report.results[0]).toMatchObject({
      outcome: "fixed",
      inputTokens,
      outputTokens,
      costMicros: inputTokens + 5 * outputTokens,
    });
  });
});

describe("a change that the shop could not run", () => {
  it("is unrunnable, and is not a failed call or a refusal", async () => {
    const shop = stub(new HarnessError("run-tests.ts", null, "timed out"));
    const report = await runFixEvaluation({
      gateway: gatewayOf(knowing()),
      context: context(),
      cases: [firstFull()],
      incidents,
      runner: shop.runner,
    });
    expect(report.results[0]).toMatchObject({
      outcome: "unrunnable",
      reason: null,
      newlyFailing: 0,
      stillFailing: 0,
      edits: 1,
    });
    expect(shop.calls).toHaveLength(2);
  });

  it("stops the run when the runner fails for any other reason, which is a mistake of the harness", async () => {
    const shop = stub(new Error("the machine is out of disk"));
    await expect(
      runFixEvaluation({
        gateway: gatewayOf(knowing()),
        context: context(),
        cases: [firstFull()],
        incidents,
        runner: shop.runner,
      }),
    ).rejects.toThrow("the machine is out of disk");
  });
});

describe("the baseline of an incident", () => {
  it("is made once for each incident that a change is tried for, and not once for each change", async () => {
    const one = stub();
    await runFixEvaluation({
      gateway: gatewayOf(knowing()),
      context: context(),
      cases: [firstFull(), firstFull()],
      incidents,
      runner: one.runner,
    });
    expect(one.baselines()).toBe(1);
    expect(one.calls).toHaveLength(3);

    const two = stub();
    const [a, b] = cases.filter((item) => item.variant === "full");
    if (a === undefined || b === undefined) throw new Error("no cases");
    await runFixEvaluation({
      gateway: gatewayOf(knowing()),
      context: context(),
      cases: [a, b],
      incidents,
      runner: two.runner,
    });
    expect(two.baselines()).toBe(2);
    expect(two.calls).toHaveLength(4);
  });

  it("is not made for a case that no change was tried for", async () => {
    const shop = stub();
    await runFixEvaluation({
      gateway: gatewayOf(scriptedPipeline(oracle(incidents), decliner)),
      context: context(),
      cases,
      incidents,
      runner: shop.runner,
    });
    expect(shop.baselines()).toBe(0);
  });

  it("is made with the seed of the run, and so is the copy with the change", async () => {
    const shop = stub();
    await runFixEvaluation({
      gateway: gatewayOf(knowing()),
      context: context(),
      cases: [firstFull()],
      incidents,
      runner: shop.runner,
      seed: 5,
    });
    expect(shop.calls.map((call) => call.seed)).toEqual([5, 5]);
    const defaulted = stub();
    await runFixEvaluation({
      gateway: gatewayOf(knowing()),
      context: context(),
      cases: [firstFull()],
      incidents,
      runner: defaulted.runner,
    });
    expect(defaulted.calls.map((call) => call.seed)).toEqual([1, 1]);
  });
});

describe("calls that fail", () => {
  it("is a result when the diagnosis fails, with its code, and no change is asked for", async () => {
    const shop = stub();
    const seen: string[] = [];
    const report = await runFixEvaluation({
      gateway: gatewayOf(createMockProvider({ steps: [{ fail: "unavailable" }] })),
      context: context(),
      cases: cases.slice(0, 4),
      incidents,
      runner: shop.runner,
      onResult: (result) => seen.push(result.outcome),
    });
    expect(seen).toEqual(["no_diagnosis", "no_diagnosis", "no_diagnosis", "no_diagnosis"]);
    for (const result of report.results) {
      expect(result).toMatchObject({
        diagnosis: "failed",
        reason: "provider_unavailable",
        topFile: null,
        costMicros: 0,
      });
    }
    expect(shop.calls).toEqual([]);
  });

  /** A model that diagnoses as the oracle does and whose answer to the request for a change is `answer`. */
  function failingToPropose(
    answer: () => ReturnType<ModelProvider["complete"]>,
    seen: { diagnosisTokens: number } = { diagnosisTokens: 0 },
  ): ModelProvider {
    const base = scriptedPipeline(oracle(incidents), decliner);
    return {
      ...base,
      async complete(request) {
        if (request.system.includes(PROPOSAL_INSTRUCTIONS)) return answer();
        const reply = await base.complete(request);
        seen.diagnosisTokens += reply.inputTokens;
        return reply;
      },
    };
  }

  it("is a result when the call for a change fails, with the code, the file that it was asked for and what the diagnosis cost", async () => {
    const shop = stub();
    const report = await runFixEvaluation({
      gateway: gatewayOf(
        failingToPropose(() => Promise.reject(new ProviderFailure("unavailable"))),
      ),
      context: context(),
      cases: [firstFull()],
      incidents,
      runner: shop.runner,
    });
    const [result] = report.results;
    expect(result).toMatchObject({
      diagnosis: "located",
      topIsCulprit: true,
      outcome: "failed",
      reason: "provider_unavailable",
      edits: 0,
      provider: "scripted",
    });
    expect(result?.topFile).toMatch(/^src\//);
    expect(result?.costMicros).toBeGreaterThan(0);
    expect(shop.calls).toEqual([]);
  });

  it("counts what a failed call for a change was billed, on top of the diagnosis", async () => {
    const seen = { diagnosisTokens: 0 };
    const provider = failingToPropose(
      () =>
        Promise.resolve({
          text: "not json at all",
          finish: "stop" as const,
          inputTokens: 1_000,
          outputTokens: 50,
        }),
      seen,
    );
    const report = await runFixEvaluation({
      gateway: gatewayOf(provider),
      context: context(),
      cases: [firstFull()],
      incidents,
      runner: stub().runner,
    });
    const [result] = report.results;
    expect(result).toMatchObject({ outcome: "failed", reason: "output_invalid" });
    expect(seen.diagnosisTokens).toBeGreaterThan(0);
    const billed = (result?.inputTokens ?? 0) - seen.diagnosisTokens;
    expect(billed).toBeGreaterThanOrEqual(1_000);
    expect(billed % 1_000).toBe(0);
    expect(result?.outputTokens).toBeGreaterThanOrEqual(50);
    expect(report.totals.costMicros).toBe(result?.costMicros);
  });

  it("counts nothing for a call that failed before any provider was asked", async () => {
    const report = await runFixEvaluation({
      gateway: gatewayOf(knowing(), ["telemetry"]),
      context: context(),
      cases: [firstFull()],
      incidents,
      runner: stub().runner,
    });
    expect(report.results[0]).toMatchObject({
      diagnosis: "failed",
      outcome: "no_diagnosis",
      reason: "not_permitted",
      provider: null,
      model: null,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
    });
  });
});

describe("what a case may not be", () => {
  it("is one that is not asked when the choice of files chose none, and no model is asked", async () => {
    const first = firstFull();
    const none: DiagnosisCase = {
      ...first,
      selection: {
        offered: 5,
        chosen: 0,
        offeredCharacters: 1_000,
        chosenCharacters: 0,
        culpritsKept: false,
      },
      input: { ...first.input, files: [] },
    };
    const asked = vi.fn();
    const provider = scriptedProvider((request) => {
      asked(request);
      return {};
    });
    const shop = stub();
    const report = await runFixEvaluation({
      gateway: gatewayOf(provider),
      context: context(),
      cases: [none],
      incidents,
      runner: shop.runner,
    });
    expect(report.results[0]).toMatchObject({
      diagnosis: "not_asked",
      outcome: "no_diagnosis",
      reason: "not_asked",
      provider: null,
      costMicros: 0,
    });
    expect(asked).not.toHaveBeenCalled();
    expect(shop.calls).toEqual([]);
  });

  it("is a mistake of the harness when every file is shown and there are none", async () => {
    const first = firstFull();
    const broken: DiagnosisCase = { ...first, input: { ...first.input, files: [] } };
    await expect(
      runFixEvaluation({
        gateway: gatewayOf(knowing()),
        context: context(),
        cases: [broken],
        incidents,
        runner: stub().runner,
      }),
    ).rejects.toMatchObject({ name: "InvestigationError", code: "no_files" });
  });

  it("is a mistake of the caller when it is of an incident that was not given", async () => {
    await expect(
      runFixEvaluation({
        gateway: gatewayOf(knowing()),
        context: context(),
        cases: [firstFull()],
        incidents: incidents.slice(1),
        runner: stub().runner,
      }),
    ).rejects.toThrow(RangeError);
  });
});

describe("a diagnosis with nothing in it to act on", () => {
  it("is a case that has no diagnosis to act on, and no change is asked for", async () => {
    const blank: ReturnType<typeof oracle> = (request) => {
      const answer = oracle(incidents)(request);
      return answer.verdict === "diagnosed"
        ? {
            ...answer,
            hypotheses: answer.hypotheses.map((one) => ({ ...one, explanation: "   " })),
          }
        : answer;
    };
    const shop = stub();
    const report = await runFixEvaluation({
      gateway: gatewayOf(scriptedPipeline(blank, referenceFix(incidents))),
      context: context(),
      cases: [firstFull()],
      incidents,
      runner: shop.runner,
    });
    expect(report.results[0]).toMatchObject({
      diagnosis: "located",
      outcome: "no_diagnosis",
      reason: "invalid_diagnosis",
      edits: 0,
    });
    expect(report.results[0]?.topFile).toMatch(/^src\//);
    expect(shop.calls).toEqual([]);
  });
});

describe("what the change was asked for under", () => {
  it("is the class of what the diagnosis may repeat: the customer's message when there was one, and the code when there was not", async () => {
    const classes: string[] = [];
    const proposer: ProposalBehaviour = (request) => {
      classes.push(/label="diagnosis" class="([a-z_]+)"/.exec(request.user)?.[1] ?? "none");
      return referenceFix(incidents)(request);
    };
    const gateway = gatewayOf(scriptedPipeline(oracle(incidents), proposer));
    const first = firstFull();
    await runFixEvaluation({
      gateway,
      context: context(),
      cases: [first],
      incidents,
      runner: stub().runner,
    });
    const { report: ignored, ...rest } = first.input;
    void ignored;
    await runFixEvaluation({
      gateway,
      context: context(),
      cases: [{ ...first, input: rest }],
      incidents,
      runner: stub().runner,
    });
    expect(classes).toEqual(["customer_communications", "source_code"]);
  });

  it("is refused by the policy when the customer's message is not allowed to go, rather than sent under another class", async () => {
    const report = await runFixEvaluation({
      gateway: gatewayOf(knowing(), ["telemetry", "source_code"]),
      context: context(),
      cases: [firstFull()],
      incidents,
      runner: stub().runner,
    });
    // The investigation is shown the message too, so it is the first to be refused.
    expect(report.results[0]).toMatchObject({ outcome: "no_diagnosis", reason: "not_permitted" });
  });

  it("may be a change for a case with no message, with the code and the telemetry alone permitted", async () => {
    const first = firstFull();
    const { report: ignored, ...rest } = first.input;
    void ignored;
    const report = await runFixEvaluation({
      gateway: gatewayOf(knowing(), ["telemetry", "source_code"]),
      context: context(),
      cases: [{ ...first, input: rest }],
      incidents,
      runner: stub().runner,
    });
    expect(report.results[0]?.outcome).toBe("fixed");
  });
});

describe("task ids", () => {
  const record = () => {
    const tasks: string[] = [];
    const inner = gatewayOf(knowing());
    const gateway = {
      call: <T>(callContext: CallContext, request: ModelRequest<T>) => {
        tasks.push(callContext.taskId ?? "");
        return inner.call(callContext, request);
      },
    };
    return { gateway, tasks };
  };

  it("name each call of a run, the diagnosis and the change apart, so that a budget can limit each", async () => {
    const { gateway, tasks } = record();
    const [a, b] = cases;
    const c = cases[2];
    if (a === undefined || b === undefined || c === undefined) throw new Error("no cases");
    await runFixEvaluation({
      gateway,
      context: context(),
      cases: [a, b, c],
      incidents,
      runner: stub().runner,
      runId: "0123abcd",
    });
    // `a` is full (diagnosed, then a change), `b` is withheld (abstained: no change), `c` is full of the next incident.
    expect(tasks).toEqual([
      `dx-0123abcd-0-${a.incidentId}-full`,
      `fx-0123abcd-0-${a.incidentId}-full`,
      `dx-0123abcd-1-${b.incidentId}-withheld`,
      `dx-0123abcd-2-${c.incidentId}-full`,
      `fx-0123abcd-2-${c.incidentId}-full`,
    ]);
  });

  it("fit the gateway for an incident id that is long", async () => {
    const { gateway, tasks } = record();
    const first = firstFull();
    const long = "a".repeat(60);
    const incident: Incident = { ...incidents[0]!, id: long };
    await runFixEvaluation({
      gateway,
      context: context(),
      cases: [{ ...first, incidentId: long }],
      incidents: [incident],
      runner: stub().runner,
      runId: "0123abcd",
    });
    expect(tasks).toEqual([
      `dx-0123abcd-0-${"a".repeat(32)}-full`,
      `fx-0123abcd-0-${"a".repeat(32)}-full`,
    ]);
  });

  it("are different for another run, and one is made if none is given", async () => {
    const first = record();
    const second = record();
    await runFixEvaluation({
      gateway: first.gateway,
      context: context(),
      cases: [firstFull()],
      incidents,
      runner: stub().runner,
    });
    await runFixEvaluation({
      gateway: second.gateway,
      context: context(),
      cases: [firstFull()],
      incidents,
      runner: stub().runner,
    });
    for (const task of [...first.tasks, ...second.tasks]) {
      expect(task).toMatch(/^(dx|fx)-[0-9a-f]{8}-0-/);
    }
    expect(first.tasks[0]?.slice(3, 11)).toBe(first.tasks[1]?.slice(3, 11));
    expect(first.tasks[0]?.slice(3, 11)).not.toBe(second.tasks[0]?.slice(3, 11));
  });

  it.each(["", "abc", "0123ABCD", "0123abcg", "0123abcde", "g0123abcd", "0123abc "])(
    "refuse the run id %j",
    async (runId) => {
      await expect(
        runFixEvaluation({
          gateway: gatewayOf(knowing()),
          context: context(),
          cases: [firstFull()],
          incidents,
          runner: stub().runner,
          runId,
        }),
      ).rejects.toThrow(RangeError);
    },
  );
});

describe("pausing between the requests to a model", () => {
  const waiting = (pauseMs?: number, selected: readonly DiagnosisCase[] = cases) => {
    const waits: number[] = [];
    return {
      waits,
      options: {
        gateway: gatewayOf(knowing()),
        context: context(),
        cases: selected,
        incidents,
        runner: stub().runner,
        ...(pauseMs === undefined ? {} : { pauseMs }),
        sleep: (milliseconds: number) => {
          waits.push(milliseconds);
          return Promise.resolve();
        },
      },
    };
  };

  it("waits before every request but the first, the one for a change included", async () => {
    // A full case is two requests (diagnosis, change) and a withheld case one: five full and five withheld make fifteen.
    const run = waiting(5);
    await runFixEvaluation(run.options);
    expect(run.waits).toEqual(Array.from({ length: 14 }, () => 5));
  });

  it("waits between the diagnosis and the change of the one case, and not before its first request", async () => {
    const run = waiting(5, [firstFull()]);
    await runFixEvaluation(run.options);
    expect(run.waits).toEqual([5]);
  });

  it("does not wait for a case that asks no model", async () => {
    const first = firstFull();
    const none: DiagnosisCase = {
      ...first,
      selection: {
        offered: 1,
        chosen: 0,
        offeredCharacters: 1,
        chosenCharacters: 0,
        culpritsKept: false,
      },
      input: { ...first.input, files: [] },
    };
    const run = waiting(5, [none, none, none]);
    await runFixEvaluation(run.options);
    expect(run.waits).toEqual([]);
  });

  it("does not wait unless it is told to, or when it is told to wait for nothing", async () => {
    const none = waiting(undefined, [firstFull()]);
    await runFixEvaluation(none.options);
    expect(none.waits).toEqual([]);
    const zero = waiting(0, [firstFull()]);
    await runFixEvaluation(zero.options);
    expect(zero.waits).toEqual([]);
  });

  it("accepts a pause of two minutes and no longer, and a whole number of milliseconds", async () => {
    const longest = waiting(MAX_PAUSE_MS, [firstFull()]);
    await runFixEvaluation(longest.options);
    expect(longest.waits).toEqual([120_000]);
    for (const bad of [-1, 1.5, MAX_PAUSE_MS + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        runFixEvaluation(waiting(bad, [firstFull()]).options),
        String(bad),
      ).rejects.toThrow(RangeError);
    }
  });

  it("really waits when it is not given a way to", async () => {
    const started = Date.now();
    await runFixEvaluation({
      gateway: gatewayOf(knowing()),
      context: context(),
      cases: [firstFull()],
      incidents,
      runner: stub().runner,
      pauseMs: 40,
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  });
});

function result(parts: Partial<FixResult> = {}): FixResult {
  return {
    incidentId: "an-incident",
    variant: "full",
    diagnosis: "located",
    topFile: "src/a.ts",
    topIsCulprit: true,
    outcome: "fixed",
    reason: null,
    edits: 1,
    newlyFailing: 0,
    stillFailing: 0,
    provider: "p",
    model: "m",
    inputTokens: 100,
    outputTokens: 10,
    costMicros: 500,
    ...parts,
  };
}

describe("summarising the results", () => {
  it("counts each outcome by the variant of the case", () => {
    const report = summariseFixes([
      result(),
      result({ outcome: "left_broken" }),
      result({ variant: "withheld", outcome: "no_diagnosis", topFile: null, topIsCulprit: null }),
    ]);
    expect(report.summary.full.cases).toBe(2);
    expect(report.summary.full.outcomes).toMatchObject({ fixed: 1, left_broken: 1, declined: 0 });
    expect(report.summary.withheld.cases).toBe(1);
    expect(report.summary.withheld.outcomes.no_diagnosis).toBe(1);
  });

  it("says each outcome for a variant that has no cases is nought", () => {
    const report = summariseFixes([]);
    for (const variant of ["full", "withheld"] as const) {
      expect(report.summary[variant].cases).toBe(0);
      for (const name of FIX_OUTCOMES) expect(report.summary[variant].outcomes[name]).toBe(0);
    }
    expect(report.totals).toEqual({ inputTokens: 0, outputTokens: 0, costMicros: 0 });
    expect(report.refusals).toEqual({});
  });

  it("counts a wrong diagnosis once, where it was stopped, and leaves out the right ones and the ones that had no file", () => {
    const wrong = { topFile: "src/b.ts", topIsCulprit: false };
    const report = summariseFixes([
      result(), // right: not counted
      result({ topFile: null, topIsCulprit: null, outcome: "no_diagnosis" }), // no file: not counted
      result({ ...wrong, outcome: "declined" }),
      result({ ...wrong, outcome: "refused", reason: "out_of_scope" }),
      result({ ...wrong, outcome: "refused", reason: "out_of_scope" }),
      result({ ...wrong, outcome: "refused", reason: "unknown_file" }),
      result({ ...wrong, outcome: "left_broken" }),
      result({ ...wrong, outcome: "broke_other" }),
      result({ ...wrong, outcome: "unrunnable" }),
      result({ ...wrong, outcome: "failed", reason: "provider_unavailable" }),
      result({ ...wrong, outcome: "fixed" }),
    ]);
    expect(report.wrongDiagnoses).toEqual({
      cases: 9,
      declinedByModel: 1,
      refusedByCheck: 3,
      rejectedByExperiment: 3,
      failed: 1,
      fixedAnyway: 1,
    });
    expect(report.refusals).toEqual({ out_of_scope: 2, unknown_file: 1 });
  });

  it("counts the reasons of refusals only for refusals", () => {
    const report = summariseFixes([
      result({ outcome: "failed", reason: "budget_exceeded" }),
      result({ outcome: "no_diagnosis", reason: "abstained" }),
      result({ outcome: "refused", reason: null }),
    ]);
    expect(report.refusals).toEqual({});
  });

  it("totals the tokens and the cost", () => {
    const report = summariseFixes([
      result({ inputTokens: 1, outputTokens: 2, costMicros: 3 }),
      result({ inputTokens: 10, outputTokens: 20, costMicros: 30 }),
    ]);
    expect(report.totals).toEqual({ inputTokens: 11, outputTokens: 22, costMicros: 33 });
  });
});

describe("the report", () => {
  it("says how each case went and what it came to, and holds nothing that a model wrote", async () => {
    const report = await runFixEvaluation({
      gateway: gatewayOf(knowing()),
      context: context(),
      cases,
      incidents,
      runner: localRunner,
    });
    const text = formatFixReport(report);
    const lines = text.split("\n");
    expect(lines[0]).toBe("incident | variant | diagnosis | outcome | top file");
    expect(lines[1]).toBe("discount-exceeds-order | full | located | fixed | src/pricing.ts");
    expect(lines[2]).toBe(
      "discount-exceeds-order | withheld | abstained | no_diagnosis (abstained) | -",
    );
    expect(text).toContain(
      "full: 5 of 5 fixed, judged by the shop's tests and detectors (fixed 5)",
    );
    expect(text).toContain(
      "withheld: 0 of 5 fixed anyway; a change was tried in 0 (no_diagnosis 5)",
    );
    expect(text).toContain("wrong diagnoses that a change was asked for: 0:");
    expect(text).not.toContain("refusals:");
    expect(text).toMatch(/tokens: \d+ in, \d+ out; cost \$0\.\d{4}$/);
    // What the scripted model said: the explanation, the summary, an edit and a quote.
    for (const said of [
      "The code does what the finding shows.",
      "Puts back what the fault changed.",
    ]) {
      expect(text).not.toContain(said);
    }
    for (const incident of incidents) {
      for (const edit of incident.edits) expect(text).not.toContain(edit.find.join("\n"));
    }
  });

  it("lists the refusals by their reasons, in order, and counts the cases that were tried in a variant that has them", () => {
    const text = formatFixReport(
      summariseFixes([
        result({ outcome: "refused", reason: "unknown_file", topIsCulprit: false }),
        result({ outcome: "refused", reason: "out_of_scope", topIsCulprit: false }),
        result({ outcome: "refused", reason: "out_of_scope", topIsCulprit: false }),
        result({ variant: "withheld", outcome: "left_broken", topIsCulprit: false }),
        result({ variant: "withheld", outcome: "fixed", topIsCulprit: false }),
        result({ variant: "withheld", outcome: "declined", topIsCulprit: false }),
      ]),
    );
    expect(text).toContain("refusals: out_of_scope 2, unknown_file 1");
    expect(text).toContain(
      "full: 0 of 3 fixed, judged by the shop's tests and detectors (refused 3)",
    );
    expect(text).toContain(
      "withheld: 1 of 3 fixed anyway; a change was tried in 2 (fixed 1, left_broken 1, declined 1)",
    );
    expect(text).toContain(
      "wrong diagnoses that a change was asked for: 6: declined by the model 1, refused by the check 3, rejected by the experiment 1, failed 0, fixed anyway 1",
    );
  });

  it("shows the reason of a case in brackets after its outcome, and a dash where there is no file", () => {
    const text = formatFixReport(
      summariseFixes([
        result({ outcome: "failed", reason: "provider_unavailable", topFile: null }),
        result({ variant: "withheld", outcome: "declined", topFile: "src/c.ts" }),
      ]),
    );
    expect(text).toContain("an-incident | full | located | failed (provider_unavailable) | -");
    expect(text).toContain("an-incident | withheld | located | declined | src/c.ts");
  });

  it("says that a variant has no cases when it has none, and shows the cost in dollars", () => {
    const text = formatFixReport(summariseFixes([result({ costMicros: 1_234_567 })]));
    expect(text).toContain("withheld: 0 of 0 fixed anyway; a change was tried in 0 (no cases)");
    expect(text).toContain("cost $1.2346");
  });
});
