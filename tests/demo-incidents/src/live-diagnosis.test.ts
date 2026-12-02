import { Secret } from "@codemugs/configuration";
import { MAX_OUTPUT_TOKENS } from "@codemugs/root-cause-analysis";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadIncidents } from "./catalogue.js";
import { EVALUATION_CLASSES, runLiveDiagnosis, UnknownIncident } from "./live-diagnosis.js";
import type { Incident } from "./schema.js";
import { oracle, type Behaviour } from "./scripted-model.js";

vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

// Made of pieces, so that no scanner takes it for a key; it is not one.
const KEY = ["a", "key", "for", "the", "tests", "of", "the", "live", "run", "9753197531"].join("-");

interface Sent {
  readonly url: string;
  readonly authorization: string;
  readonly body: Record<string, unknown>;
  readonly system: string;
  readonly user: string;
}

/** What a provider that speaks the OpenAI API is sent, and an answer from a script in the shape that it answers in. */
function fakeApi(
  behave: Behaviour,
  respond?: (count: number) => Response | undefined,
): { fetch: typeof globalThis.fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
      string,
      unknown
    >;
    const messages = body["messages"] as { role: string; content: string }[];
    const system = messages.find((message) => message.role === "system")?.content ?? "";
    const user = messages.find((message) => message.role === "user")?.content ?? "";
    const headers = new Headers(init?.headers);
    sent.push({ url, authorization: headers.get("authorization") ?? "", body, system, user });
    const refusal = respond?.(sent.length);
    if (refusal !== undefined) return Promise.resolve(refusal);
    const text = JSON.stringify(
      behave({
        model: "a-model",
        system,
        user,
        jsonSchema: {},
        maxOutputTokens: 1,
        signal: AbortSignal.timeout(1_000),
      }),
    );
    return Promise.resolve(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1_000, completion_tokens: 50 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  };
  return { fetch, sent };
}

const FREE = { inputMicrosPerMillionTokens: 0, outputMicrosPerMillionTokens: 0 };

function options(extra: Partial<Parameters<typeof runLiveDiagnosis>[0]> = {}) {
  const lines: string[] = [];
  return {
    lines,
    options: {
      provider: "groq" as const,
      apiKey: new Secret(KEY),
      model: "a-model",
      price: FREE,
      capMicros: 200_000,
      out: (line: string) => {
        lines.push(line);
      },
      sleep: () => Promise.resolve(),
      ...extra,
    },
  };
}

let incidents: Incident[];
let first: Incident;

beforeAll(async () => {
  incidents = await loadIncidents();
  const [one] = incidents;
  if (one === undefined) throw new Error("there are no incidents");
  first = one;
});

describe("a run on the demo shop against a provider's API", () => {
  let lines: string[];
  let sent: Sent[];
  let result: Awaited<ReturnType<typeof runLiveDiagnosis>>;

  beforeAll(async () => {
    const api = fakeApi(oracle(incidents));
    const run = options({ fetch: api.fetch });
    result = await runLiveDiagnosis(run.options);
    lines = run.lines;
    sent = api.sent;
  });

  it("asks about every fault in two ways, once each, at the provider's own address", () => {
    expect(sent).toHaveLength(incidents.length * 2);
    for (const one of sent) {
      expect(one.url).toBe("https://api.groq.com/openai/v1/chat/completions");
      expect(one.authorization).toBe(`Bearer ${KEY}`);
      expect(one.body["model"]).toBe("a-model");
    }
    expect(result.report.results.map((one) => `${one.incidentId}:${one.variant}`)).toEqual(
      incidents.flatMap((incident) => [`${incident.id}:full`, `${incident.id}:withheld`]),
    );
  });

  it("grades what comes back: a model that reads the prompt is right on all of them", () => {
    expect(result.answered).toBe(true);
    expect(result.report.summary.full.right).toBe(incidents.length);
    expect(result.report.summary.withheld.right).toBe(incidents.length);
    expect(result.report.totals.inputTokens).toBe(1_000 * incidents.length * 2);
    expect(result.report.totals.outputTokens).toBe(50 * incidents.length * 2);
    expect(result.report.totals.costMicros).toBe(0);
  });

  it("asks for as much of an answer as the investigation does, and a provider that is declared for it", () => {
    for (const one of sent) {
      expect(one.body["max_completion_tokens"]).toBe(MAX_OUTPUT_TOKENS);
      // Nothing about thinking is sent unless the run is told to.
      expect(one.body).not.toHaveProperty("reasoning_effort");
    }
  });

  it("sends the demo shop and nothing else: three classes of data, only its source, and no answer", () => {
    const classes = new Set(
      sent.flatMap((one) =>
        [...one.user.matchAll(/class="([a-z_]+)">>>/g)].map((match) => match[1] ?? ""),
      ),
    );
    expect([...classes].sort()).toEqual([...EVALUATION_CLASSES].sort());
    for (const one of sent) {
      const paths = [...one.user.matchAll(/class="source_code">>>\npath: (\S+)\n/g)].map(
        (match) => match[1] ?? "",
      );
      expect(paths.length).toBeGreaterThan(0);
      expect(paths.every((path) => /^src\/[a-z]+\.ts$/.test(path))).toBe(true);
      for (const incident of incidents) {
        expect(one.user).not.toContain(incident.rootCause);
        expect(one.user).not.toContain(incident.title);
      }
      expect(one.user).not.toContain(KEY);
      expect(one.system).not.toContain(KEY);
    }
  });

  it("says for each case what came of it, and then reports, and never prints the key", () => {
    expect(lines[0]).toBe(
      `diagnosis evaluation: groq, model a-model, ${String(incidents.length * 2)} cases from ${String(incidents.length)} faults, pause 0s, every file shown`,
    );
    expect(lines[1]).toMatch(
      new RegExp(
        `^1/${String(incidents.length * 2)} ${first.id} full: located, 1000 in 50 out, \\d+\\.\\ds$`,
      ),
    );
    expect(lines[2]).toMatch(
      new RegExp(
        `^2/${String(incidents.length * 2)} ${first.id} withheld: abstained, 1000 in 50 out, \\d+\\.\\ds$`,
      ),
    );
    expect(lines.join("\n")).toContain(
      `full: ${String(incidents.length)} of ${String(incidents.length)} located`,
    );
    expect(lines.join("\n")).not.toContain(KEY);
  });
});

describe("a run in which the provider refuses", () => {
  it("goes on to every case, says what the provider said without the key, and did not answer", async () => {
    const api = fakeApi(
      oracle(incidents),
      () =>
        new Response(
          JSON.stringify({
            error: { message: `Rate limit reached for the key ${KEY}`, type: "tokens" },
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
    );
    const run = options({ fetch: api.fetch });
    const result = await runLiveDiagnosis(run.options);

    // A provider that fails again and again is still asked about the next case.
    expect(api.sent).toHaveLength(incidents.length * 2);
    expect(result.answered).toBe(false);
    expect(result.report.results.every((one) => one.outcome === "failed")).toBe(true);
    const text = run.lines.join("\n");
    expect(text).toContain("the provider answered 429: ");
    expect(text).toContain("Rate limit reached for the key [key]");
    expect(text).not.toContain(KEY);
    expect(run.lines.filter((one) => one.includes("the provider answered 429"))).toHaveLength(
      incidents.length * 2,
    );
    // A failure is told by its short code.
    expect(text).toMatch(/failed \([a-z_]+\)/);
  });

  it("says no more than the first four hundred characters of what a provider said", async () => {
    const long = `${"x".repeat(400)}${"y".repeat(600)}`;
    const api = fakeApi(
      oracle(incidents),
      () => new Response(long, { status: 400, headers: { "content-type": "text/plain" } }),
    );
    const run = options({ fetch: api.fetch, incidents: [first.id] });
    await runLiveDiagnosis(run.options);
    const said = run.lines.filter((one) => one.includes("the provider answered 400"));
    expect(said).toHaveLength(2);
    for (const one of said) {
      expect(one).toBe(`      the provider answered 400: ${"x".repeat(400)}`);
    }
  });

  it("takes the key out before it cuts, so that a key that crosses the cut is not left in part", async () => {
    const echoed = `${"x".repeat(380)}${KEY}${"y".repeat(100)}`;
    expect(echoed.indexOf(KEY) + KEY.length).toBeGreaterThan(400);
    expect(echoed.indexOf(KEY)).toBeLessThan(400);
    const api = fakeApi(
      oracle(incidents),
      () => new Response(echoed, { status: 401, headers: { "content-type": "text/plain" } }),
    );
    const run = options({ fetch: api.fetch, incidents: [first.id] });
    await runLiveDiagnosis(run.options);
    const said = run.lines.filter((one) => one.includes("the provider answered 401"));
    expect(said).toHaveLength(2);
    for (const one of said) {
      expect(one).toBe(`      the provider answered 401: ${"x".repeat(380)}[key]${"y".repeat(15)}`);
      // Not the key, and not the start of it.
      expect(one).not.toContain(KEY.slice(0, 12));
    }
  });

  it("prints what a provider said on one line, whatever it holds", async () => {
    const forged =
      "one\n1/10 an-incident full: located, 0 in 0 out, 0.0s\r\n::add-mask::x\u2028\u2029tab\there\u0000end";
    const api = fakeApi(
      oracle(incidents),
      () => new Response(forged, { status: 400, headers: { "content-type": "text/plain" } }),
    );
    const run = options({ fetch: api.fetch, incidents: [first.id] });
    await runLiveDiagnosis(run.options);
    const said = run.lines.filter((one) => one.includes("the provider answered 400"));
    expect(said).toHaveLength(2);
    for (const one of said) {
      expect(one).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u);
      expect(one).toContain("one 1/10 an-incident full: located");
      expect(one).toContain("tab here");
    }
    // Every printed line is a line that the run wrote: none begins like a case or a workflow command.
    for (const one of run.lines) expect(one).not.toMatch(/^(::|\d+\/\d+ an-incident)/);
  });

  it("is a run that answered when one case was answered and the first was not", async () => {
    const api = fakeApi(oracle(incidents), (count) =>
      count === 1 ? new Response("{}", { status: 500 }) : undefined,
    );
    const run = options({ fetch: api.fetch, incidents: [first.id] });
    const result = await runLiveDiagnosis(run.options);
    expect(result.report.results.map((one) => one.outcome)).toEqual(["failed", "abstained"]);
    expect(result.answered).toBe(true);
    // The case that failed was asked once, and not again.
    expect(api.sent).toHaveLength(2);
  });

  it("says nothing of an answer that was given, only of a refusal", async () => {
    const api = fakeApi(oracle(incidents));
    const run = options({ fetch: api.fetch, incidents: [first.id] });
    await runLiveDiagnosis(run.options);
    expect(run.lines.some((one) => one.includes("the provider answered"))).toBe(false);
    // Nothing that the model wrote is in what is printed.
    expect(run.lines.join("\n")).not.toContain("The code does what the finding shows");
  });
});

describe("which faults, and how fast", () => {
  it("runs only the faults that it is given, and refuses one that does not exist before it asks anything", async () => {
    const api = fakeApi(oracle(incidents));
    const run = options({ fetch: api.fetch, incidents: [first.id] });
    const result = await runLiveDiagnosis(run.options);
    expect(result.report.results.map((one) => one.incidentId)).toEqual([first.id, first.id]);
    expect(api.sent).toHaveLength(2);

    const nothing = fakeApi(oracle(incidents));
    const refused = options({ fetch: nothing.fetch, incidents: [first.id, "no-such-fault"] });
    await expect(runLiveDiagnosis(refused.options)).rejects.toBeInstanceOf(UnknownIncident);
    expect(nothing.sent).toHaveLength(0);
    expect(refused.lines).toEqual([]);
  });

  it("waits between the cases and not before the first or after the last", async () => {
    const api = fakeApi(oracle(incidents));
    const waits: number[] = [];
    const run = options({
      fetch: api.fetch,
      incidents: [first.id],
      pauseMs: 7_000,
      sleep: (milliseconds: number) => {
        waits.push(milliseconds);
        return Promise.resolve();
      },
    });
    await runLiveDiagnosis(run.options);
    expect(waits).toEqual([7_000]);
    expect(run.lines[0]).toContain("pause 7s");
  });

  it("shows every file unless it is told to choose, and says which", async () => {
    const api = fakeApi(oracle(incidents));
    const run = options({ fetch: api.fetch, incidents: [first.id] });
    await runLiveDiagnosis(run.options);
    expect(run.lines[0]).toContain("every file shown");
    expect(run.lines.join("\n")).not.toContain("files:");
    const pathsOf = (user: string): string[] =>
      [...user.matchAll(/path: (\S+)\n/g)].map((match) => match[1] ?? "");
    for (const one of api.sent) expect(pathsOf(one.user).length).toBeGreaterThanOrEqual(8);
  });

  it("chooses the files of each case when it is told to, sends fewer of them, and reports how it went", async () => {
    const every = fakeApi(oracle(incidents));
    await runLiveDiagnosis(options({ fetch: every.fetch, incidents: [first.id] }).options);

    const api = fakeApi(oracle(incidents));
    const run = options({ fetch: api.fetch, incidents: [first.id], fileCharacters: 12_000 });
    const result = await runLiveDiagnosis(run.options);
    expect(run.lines[0]).toContain("files chosen, at most 12000 characters");
    expect(api.sent).toHaveLength(2);
    for (const [index, one] of api.sent.entries()) {
      expect(one.user.length).toBeLessThan((every.sent[index]?.user.length ?? 0) * 0.7);
    }
    expect(run.lines.join("\n")).toMatch(
      /files: \d+ of \d+ shown, \d+ of \d+ characters; the fault's file was among them in [01] of 1 full cases; \d+ cases not asked/,
    );
    expect(result.answered).toBe(true);
    // Still nothing but the demo shop: the paths sent are the shop's own.
    for (const one of api.sent) {
      for (const path of [...one.user.matchAll(/path: (\S+)\n/g)].map((match) => match[1] ?? "")) {
        expect(path).toMatch(/^src\/[a-z]+\.ts$/);
      }
    }
  });

  it("refuses a number of characters that a choice does not take, before it asks anything", async () => {
    const api = fakeApi(oracle(incidents));
    const run = options({ fetch: api.fetch, fileCharacters: 0 });
    await expect(runLiveDiagnosis(run.options)).rejects.toMatchObject({ code: "invalid_budget" });
    expect(api.sent).toHaveLength(0);
  });

  it("asks the provider at the address that it is given", async () => {
    const api = fakeApi(oracle(incidents));
    const run = options({
      fetch: api.fetch,
      incidents: [first.id],
      baseUrl: "http://127.0.0.1:9/v1",
    });
    await runLiveDiagnosis(run.options);
    expect(api.sent.map((one) => one.url)).toEqual([
      "http://127.0.0.1:9/v1/chat/completions",
      "http://127.0.0.1:9/v1/chat/completions",
    ]);
  });

  it("passes on how the answer is asked for and how much to think, when it is told", async () => {
    const api = fakeApi(oracle(incidents));
    const run = options({
      provider: "gemini",
      fetch: api.fetch,
      incidents: [first.id],
      reasoningEffort: "low",
      structuredOutput: "json_object",
    });
    await runLiveDiagnosis(run.options);
    for (const one of api.sent) {
      expect(one.url).toBe(
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      );
      expect(one.body["reasoning_effort"]).toBe("low");
      expect((one.body["response_format"] as { type: string }).type).toBe("json_object");
    }
  });

  it("counts a paid model's cost, and stops at the cap that it is given", async () => {
    const api = fakeApi(oracle(incidents));
    const run = options({
      fetch: api.fetch,
      incidents: [first.id],
      price: { inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 5_000_000 },
      capMicros: 1,
    });
    const result = await runLiveDiagnosis(run.options);
    // The cap is smaller than anything that can be reserved, so nothing is sent.
    expect(api.sent).toHaveLength(0);
    expect(result.answered).toBe(false);
    expect(run.lines.join("\n")).toContain("failed (budget_exceeded)");

    const roomy = fakeApi(oracle(incidents));
    const rich = options({
      fetch: roomy.fetch,
      incidents: [first.id],
      price: { inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 5_000_000 },
      capMicros: 1_000_000,
    });
    const paid = await runLiveDiagnosis(rich.options);
    expect(paid.report.totals.costMicros).toBe(
      1_000 * 2 + Math.ceil((50 * 5_000_000) / 1_000_000) * 2,
    );
  });
});
