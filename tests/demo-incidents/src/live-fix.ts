import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Settings } from "@codemugs/model-provider-check";
import type { IsolationLevel, SandboxDriver } from "@codemugs/sandbox-manager";
import { loadIncidents } from "./catalogue.js";
import { buildCases } from "./diagnosis-cases.js";
import { runFixEvaluation, formatFixReport, type FixReport, type FixResult } from "./fix-run.js";
import { createEvaluationGateway, EVALUATION_ORGANISATION } from "./live-gateway.js";
import { materialiseShop } from "./materialise.js";
import { createSandboxRunner } from "./sandbox-runner.js";

/**
 * The fix evaluation, run by hand against the real API of one provider (ADR 0057). Each of the demo shop's
 * labelled faults is taken from the finding to the shop's verdict: the investigation says where the cause
 * is, the model is asked for a change, the platform's check lets it through or not, and a change that
 * passes is put into a copy of the shop with the fault in it and **judged in the sandbox**, by the shop's own
 * tests and detectors and by nothing that the model said.
 *
 * What a model is sent is the demo shop's own synthetic text, as in the diagnosis evaluation (ADR 0051): there
 * is no setting, argument or file through which anything else could be put in front of the provider. What a
 * model writes is never printed. It is run, and only in the sandbox, with no network, no environment and no
 * key, at the isolation that the caller names and with no fallback to less.
 *
 * Before any model is asked, the sandbox judges the unchanged shop, which has to come out healthy. A
 * sandbox that cannot run here, or that does not agree with the shop's own tests about a shop that is
 * known to be well, stops the run before anything is spent.
 */

export interface LiveFixOptions extends Settings {
  /** Which faults to run, by id. Default: all of them. An id that does not exist is an error. */
  readonly incidents?: readonly string[];
  /** If set, the files of each case are chosen for its evidence, with at most this many characters (ADR 0052). Default: every file is shown. */
  readonly fileCharacters?: number | null;
  /** Where the API is. Only a test changes this. */
  readonly baseUrl?: string;
  /** Waited before each request to the model but the first, so that a limit on the requests in a minute is not what is measured. Default 0. */
  readonly pauseMs?: number;
  readonly fetch?: typeof globalThis.fetch;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly out: (line: string) => void;
  /** What judges the changes. There is no default. */
  readonly driver: SandboxDriver;
  /** The folder that the sandbox manager keeps its working copies in. */
  readonly workspaceRoot: string;
  /** The image the changes are judged in, pinned by digest. */
  readonly image: string;
  /** The weakest isolation that is accepted. */
  readonly minimumIsolation: IsolationLevel;
}

export interface LiveFixResult {
  readonly report: FixReport;
  /** Whether the provider answered in any case. A run in which it did not is not a measurement, whatever the reason. */
  readonly answered: boolean;
}

export class UnknownIncident extends Error {
  constructor() {
    super("the incidents to run name one that does not exist");
    this.name = "UnknownIncident";
  }
}

export class PreflightFailed extends Error {
  constructor() {
    super("the sandbox did not judge the unchanged shop as healthy");
    this.name = "PreflightFailed";
  }
}

function line(index: number, total: number, result: FixResult, seconds: number): string {
  const outcome = result.outcome + (result.reason === null ? "" : ` (${result.reason})`);
  const diagnosis = `diagnosis ${result.diagnosis}${result.topFile === null ? "" : ` at ${result.topFile}`}`;
  return `${String(index)}/${String(total)} ${result.incidentId} ${result.variant}: ${outcome}; ${diagnosis}; ${String(result.edits)} edits; ${String(result.inputTokens)} in ${String(result.outputTokens)} out, ${seconds.toFixed(1)}s`;
}

export async function runLiveFix(options: LiveFixOptions): Promise<LiveFixResult> {
  const { out } = options;
  const all = await loadIncidents();
  const wanted = options.incidents ?? [];
  if (wanted.some((id) => !all.some((incident) => incident.id === id))) {
    throw new UnknownIncident();
  }
  const chosen = wanted.length === 0 ? all : all.filter((incident) => wanted.includes(incident.id));
  const fileCharacters = options.fileCharacters ?? null;
  const cases = await buildCases(
    chosen,
    fileCharacters === null ? {} : { fileBudget: { maxCharacters: fileCharacters } },
  );

  const runner = createSandboxRunner({
    driver: options.driver,
    workspaceRoot: options.workspaceRoot,
    image: options.image,
    minimumIsolation: options.minimumIsolation,
  });

  // Before a model is asked: the unchanged shop, judged in the sandbox, has to be healthy.
  const started = Date.now();
  const copy = await mkdtemp(join(tmpdir(), "fix-preflight-"));
  try {
    await materialiseShop(copy);
    const healthy = await runner(copy, 1);
    if (healthy.failing.length > 0 || healthy.findings.length > 0) throw new PreflightFailed();
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
  out(
    `sandbox: ${options.driver.name} (${options.driver.isolation}), image ${options.image}; the unchanged shop was judged healthy in ${((Date.now() - started) / 1000).toFixed(1)}s`,
  );

  const gateway = createEvaluationGateway({
    provider: options.provider,
    apiKey: options.apiKey,
    model: options.model,
    price: options.price,
    capMicros: options.capMicros,
    structuredOutput: options.structuredOutput,
    reasoningEffort: options.reasoningEffort,
    baseUrl: options.baseUrl,
    fetch: options.fetch,
    out,
  });

  const pauseMs = options.pauseMs ?? 0;
  out(
    `fix evaluation: ${options.provider}, model ${options.model}, ${String(cases.length)} cases from ${String(chosen.length)} faults, pause ${String(pauseMs / 1000)}s, ${fileCharacters === null ? "every file shown" : `files chosen, at most ${String(fileCharacters)} characters`}`,
  );
  let done = 0;
  let mark = Date.now();
  const report = await runFixEvaluation({
    gateway,
    context: { organisationId: EVALUATION_ORGANISATION },
    cases,
    incidents: chosen,
    runner,
    pauseMs,
    // The time of a case is the time of its calls and of the judgement, and not of the pauses.
    sleep: async (milliseconds) => {
      const slept = Date.now();
      await (options.sleep ?? ((ms: number) => new Promise<void>((end) => setTimeout(end, ms))))(
        milliseconds,
      );
      mark += Date.now() - slept;
    },
    onResult: (result) => {
      done += 1;
      out(line(done, cases.length, result, (Date.now() - mark) / 1000));
      mark = Date.now();
    },
  });
  out("");
  out(formatFixReport(report));
  return {
    report,
    answered: report.results.some(
      (result) => result.diagnosis !== "failed" && result.diagnosis !== "not_asked",
    ),
  };
}
