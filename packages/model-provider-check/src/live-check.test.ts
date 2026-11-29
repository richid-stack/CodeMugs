import type { IncomingMessage, ServerResponse } from "node:http";
import { Secret } from "@codemugs/configuration";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Dialect, DIALECTS, KEY, PAID } from "./dialects.js";
import { runLiveCheck } from "./live-check.js";
import { answer, closeServers, completion, fakeApi } from "./test-server.js";

afterEach(closeServers);

/** What the real API does, as far as the check can tell: refuses a bad key, and answers by the schema it is sent. */
function behaving(
  d: Dialect,
  overrides: {
    badKeyAccepted?: boolean;
    constrained?: (response: ServerResponse) => void;
    noCutOff?: boolean;
    /** Refuses an answer that is cut short with a 400, as Groq does, instead of reporting it as cut short. */
    cutOffRefused?: string;
    /** Answers every request with this status and body, once the key has been checked. */
    always?: { status: number; body: unknown };
  } = {},
): (request: IncomingMessage, response: ServerResponse, seen: { body: string }) => void {
  return (request, response, seen) => {
    if (!d.hasKey(request) && overrides.badKeyAccepted !== true) {
      d.refuseKey(response);
      return;
    }
    if (overrides.always !== undefined) {
      answer(response, overrides.always.status, overrides.always.body);
      return;
    }
    const names = d.names(seen.body);
    if (names.includes("word")) d.text(response, '{"word":"ready","count":1}');
    else if (names.includes("title")) {
      if (overrides.constrained !== undefined) overrides.constrained(response);
      else d.text(response, '{"title":"Blue","score":7,"tags":["a"]}');
    } else if (names.includes("story")) {
      if (overrides.noCutOff === true || d.limit(seen.body) > 20) {
        // An answer that fits in what was allowed is not cut short, and costs what it used.
        d.used(response, '{"story":"short"}', 20, Math.min(3, d.limit(seen.body)));
      } else if (overrides.cutOffRefused !== undefined)
        d.refuse(response, 400, overrides.cutOffRefused);
      else d.cutOff(response, '{"story":"Once');
    } else d.text(response, "{}");
  };
}

async function check(
  d: Dialect,
  url: string,
  options: { capMicros?: number | undefined; price?: typeof PAID } = {},
): Promise<{ lines: string[]; result: Awaited<ReturnType<typeof runLiveCheck>> }> {
  const lines: string[] = [];
  const result = await runLiveCheck({
    provider: d.provider,
    apiKey: new Secret(KEY),
    model: "a-model",
    price: d.price,
    baseUrl: url,
    ...options,
    out: (line) => lines.push(line),
  });
  return { lines, result };
}

/** The result of each step, with the Anthropic-only last step (a schema that cannot be sent) taken as passing. */
function outcome(d: Dialect, firstFour: readonly boolean[]): boolean[] {
  return d.provider === "anthropic" ? [...firstFour, true] : [...firstFour];
}

describe.each(DIALECTS)("the live check of the model provider $provider", (d) => {
  it("passes when the provider behaves as documented, and says so for each step", async () => {
    const api = await fakeApi(behaving(d));
    const { lines, result } = await check(d, api.url);
    expect(result.passed).toBe(true);
    expect(result.steps).toHaveLength(d.steps);
    expect(result.steps.every((step) => step.ok)).toBe(true);
    expect(lines.filter((line) => line.includes("ok  "))).toHaveLength(d.steps);
    expect(lines.at(-1)).toMatch(new RegExp(`^All ${String(d.steps)} steps passed\\.`));
    expect(lines[0]).toContain(`model provider ${d.provider}, model a-model.`);
    // The bad key, the plain answer, the constrained answer and the cut-off one are sent. A record is not.
    expect(api.seen).toHaveLength(4);
    for (const note of api.seen) {
      expect(note.url).toBe(d.path);
      expect((JSON.parse(note.body) as { model: string }).model).toBe("a-model");
    }
    if (d.price.inputMicrosPerMillionTokens === 0) {
      // A free price is counted as free, and the cap is never reached.
      expect(result.spentMicros).toBe(0);
    } else {
      expect(result.spentMicros).toBeGreaterThan(0);
      expect(result.spentMicros).toBeLessThanOrEqual(200_000);
    }
    expect(lines.at(-1)).toContain("of a cap of 200000.");
  });

  it("never prints the key, in any outcome", async () => {
    const outcomes = [
      behaving(d),
      behaving(d, { badKeyAccepted: true }),
      behaving(d, {
        constrained: (response) => {
          d.refuse(response, 400, `bad schema, and your key is ${KEY}`);
        },
      }),
    ];
    for (const handler of outcomes) {
      const api = await fakeApi(handler);
      const { lines } = await check(d, api.url);
      expect(lines.join("\n")).not.toContain(KEY);
    }
  });

  it("fails when a key that is not valid is accepted", async () => {
    const api = await fakeApi(behaving(d, { badKeyAccepted: true }));
    const { lines, result } = await check(d, api.url);
    expect(result.passed).toBe(false);
    expect(result.steps[0]?.ok).toBe(false);
    expect(lines.some((line) => line.includes("FAIL") && line.includes("not valid"))).toBe(true);
  });

  it("fails a step that the provider refuses, and says what it said, with the key taken out", async () => {
    const api = await fakeApi(
      behaving(d, {
        constrained: (response) => {
          d.refuse(response, 400, `bad schema, and your key is ${KEY}`);
        },
      }),
    );
    const { lines, result } = await check(d, api.url);
    expect(result.passed).toBe(false);
    expect(result.steps.map((step) => step.ok)).toEqual(outcome(d, [true, true, false, true]));
    const said = lines.find((line) => line.includes("the provider answered 400"));
    expect(said).toContain("bad schema");
    expect(said).toContain("[key]");
    expect(lines.some((line) => line.includes("FAIL") && line.includes("provider_rejected"))).toBe(
      true,
    );
  });

  it("cuts what the provider said to a short line", async () => {
    const api = await fakeApi(
      behaving(d, {
        constrained: (response) => {
          answer(response, 400, `{"error":"${"x".repeat(5_000)}"}`);
        },
      }),
    );
    const { lines } = await check(d, api.url);
    const said = lines.find((line) => line.includes("the provider answered 400"));
    expect(said?.length).toBeLessThan(700);
    expect(said).toContain("xxxx");
  });

  it("sends one request for each call and no more, so that a failing provider costs little", async () => {
    // Once the key has been checked, the provider is down for everything.
    const api = await fakeApi(behaving(d, { always: { status: 503, body: "" } }));
    const { lines, result } = await check(d, api.url);
    expect(result.passed).toBe(false);
    // The check of the bad key is one request; each of the three calls through the gateway is one (a retry
    // would be three): four in all, and none for a schema that is refused.
    expect(api.seen).toHaveLength(4);
    expect(result.steps.map((step) => step.ok)).toEqual(outcome(d, [true, false, false, false]));
    expect(lines.filter((line) => line.includes("provider_unavailable"))).toHaveLength(3);
  });

  it("names what a failed call was, down to the outcome of each attempt", async () => {
    const api = await fakeApi(behaving(d, { always: { status: 500, body: d.timedOut } }));
    const { lines } = await check(d, api.url);
    expect(lines.some((line) => line.includes("FAIL") && /attempts: timeout/.test(line))).toBe(
      true,
    );
  });

  it("fails the check of the bad key when what comes back is not a refusal of the key", async () => {
    // A provider that is down for every request, the bad key included.
    const down = await fakeApi((_request, response) => {
      answer(response, 503, "");
    });
    const { lines, result } = await check(d, down.url);
    expect(result.steps[0]?.ok).toBe(false);
    expect(lines.some((line) => line.includes("expected a refusal, got unavailable"))).toBe(true);
  });

  it("fails when an answer that should be cut short is not", async () => {
    const api = await fakeApi(behaving(d, { noCutOff: true }));
    const { result } = await check(d, api.url);
    expect(result.passed).toBe(false);
    expect(result.steps.map((step) => step.ok)).toEqual(outcome(d, [true, true, true, false]));
  });

  it("asks for an answer too short for its story, which is what cuts it short", async () => {
    const api = await fakeApi(behaving(d));
    await check(d, api.url);
    const limits = api.seen
      .map((note) => d.limit(note.body))
      .filter((limit) => !Number.isNaN(limit));
    expect(Math.min(...limits)).toBeLessThanOrEqual(20);
  });

  it("leaves a model that thinks before it answers room to answer", async () => {
    const api = await fakeApi(behaving(d));
    await check(d, api.url);
    const limits = api.seen.map((note) => d.limit(note.body)).sort((a, b) => a - b);
    // The two answers that must fit are asked for with room; only the one that must be cut short is not.
    expect(limits.filter((limit) => limit >= 300)).toHaveLength(2);
  });

  it("stops at its cap: when the cap is nothing and the model costs money, no call is sent and each step that goes through the gateway fails", async () => {
    const api = await fakeApi(behaving(d));
    const { lines, result } = await check(d, api.url, { capMicros: 0, price: PAID });
    expect(result.passed).toBe(false);
    expect(result.steps.map((step) => step.ok)).toEqual(
      d.provider === "anthropic" ? [true, false, false, false, false] : [true, false, false, false],
    );
    // Only the check of the bad key reached the provider, which does not go through the budget.
    expect(api.seen).toHaveLength(1);
    expect(lines.filter((line) => line.includes("budget_exceeded"))).toHaveLength(
      d.provider === "anthropic" ? 4 : 3,
    );
    expect(result.spentMicros).toBe(0);
  });
});

describe("the live check of a free tier, as it is asked to ask for JSON", () => {
  const groq = DIALECTS.find((d) => d.provider === "groq");
  if (groq === undefined) throw new Error("the dialects have no groq");

  it("asks for a JSON object unless it is told to hand over the schema, and then hands it over", async () => {
    for (const [mode, expected] of [
      [undefined, "json_object"],
      ["json_schema", "json_schema"],
    ] as const) {
      const api = await fakeApi(behaving(groq));
      const lines: string[] = [];
      const result = await runLiveCheck({
        provider: "groq",
        apiKey: new Secret(KEY),
        model: "a-model",
        price: groq.price,
        baseUrl: api.url,
        ...(mode === undefined ? {} : { structuredOutput: mode }),
        out: (line) => lines.push(line),
      });
      expect(result.passed).toBe(true);
      const kinds = api.seen.map(
        (note) =>
          (JSON.parse(note.body) as { response_format: { type: string } }).response_format.type,
      );
      expect(kinds).toEqual([expected, expected, expected, expected]);
    }
  });

  it("asks the model to think a certain amount in every request when it is told to", async () => {
    const api = await fakeApi(behaving(groq));
    const result = await runLiveCheck({
      provider: "groq",
      apiKey: new Secret(KEY),
      model: "a-model",
      price: groq.price,
      baseUrl: api.url,
      reasoningEffort: "low",
      out: () => undefined,
    });
    expect(result.passed).toBe(true);
    const efforts = api.seen.map(
      (note) => (JSON.parse(note.body) as { reasoning_effort?: string }).reasoning_effort,
    );
    expect(efforts).toEqual(["low", "low", "low", "low"]);
  });

  it("passes with a model that thinks in its answer, which the adapter takes off", async () => {
    const api = await fakeApi((request, response, seen) => {
      if (!groq.hasKey(request)) groq.refuseKey(response);
      else {
        const names = groq.names(seen.body);
        const json = names.includes("word")
          ? '{"word":"ready","count":1}'
          : names.includes("title")
            ? '{"title":"Blue","score":7,"tags":["a"]}'
            : '{"story":"Once';
        const answerText = `<think>let me think about it</think>${json}`;
        if (names.includes("story")) groq.cutOff(response, answerText);
        else groq.text(response, answerText);
      }
    });
    const lines: string[] = [];
    const result = await runLiveCheck({
      provider: "groq",
      apiKey: new Secret(KEY),
      model: "a-model",
      price: groq.price,
      baseUrl: api.url,
      out: (line) => lines.push(line),
    });
    expect(result.passed).toBe(true);
  });
});

describe("the live check of a provider that refuses an answer that is cut short", () => {
  const groq = DIALECTS.find((d) => d.provider === "groq");
  if (groq === undefined) throw new Error("the dialects have no groq");
  const REFUSAL = "Failed to validate JSON. Please adjust your prompt.";

  it("accepts the refusal as how the provider says cut short, and says so, when the request was good", async () => {
    const api = await fakeApi(behaving(groq, { cutOffRefused: REFUSAL }));
    const { lines, result } = await check(groq, api.url);
    expect(result.passed).toBe(true);
    expect(
      lines.some((line) => line.includes("ok  ") && line.includes("refused as not complete")),
    ).toBe(true);
  });

  it("does not accept a refusal when the request was not shown to be good by the steps before", async () => {
    // Every request after the key is checked is refused, so nothing shows the request to be good.
    const api = await fakeApi(
      behaving(groq, { always: { status: 400, body: { error: { message: REFUSAL } } } }),
    );
    const { result } = await check(groq, api.url);
    expect(result.steps.map((step) => step.ok)).toEqual([true, false, false, false]);
  });

  it("does not accept a refusal when only the step before it failed", async () => {
    const api = await fakeApi(
      behaving(groq, {
        cutOffRefused: REFUSAL,
        constrained: (response) => {
          groq.refuse(response, 400, "bad schema");
        },
      }),
    );
    const { result } = await check(groq, api.url);
    expect(result.steps.map((step) => step.ok)).toEqual([true, true, false, false]);
  });

  it("does not accept a refusal when only the first of the two steps before it failed", async () => {
    const api = await fakeApi((request, response, seen) => {
      if (groq.names(seen.body).includes("word") && groq.hasKey(request)) {
        groq.refuse(response, 400, "bad request");
      } else behaving(groq, { cutOffRefused: REFUSAL })(request, response, seen);
    });
    const { result } = await check(groq, api.url);
    expect(result.steps.map((step) => step.ok)).toEqual([true, false, true, false]);
  });

  it("does not need the check of the bad key to have passed to take the request for good", async () => {
    const api = await fakeApi(behaving(groq, { badKeyAccepted: true, cutOffRefused: REFUSAL }));
    const { result } = await check(groq, api.url);
    expect(result.steps.map((step) => step.ok)).toEqual([false, true, true, true]);
  });

  it("does not accept a failure that is not a refusal, even when the request was good", async () => {
    // The cut-off answer is a 503 here, which is an outage and not how any provider says cut short.
    const down = await fakeApi((request, response, seen) => {
      const names = groq.names(seen.body);
      if (names.includes("story")) answer(response, 503, "");
      else behaving(groq)(request, response, seen);
    });
    const { result } = await check(groq, down.url);
    expect(result.steps.map((step) => step.ok)).toEqual([true, true, true, false]);
  });
});

describe("the live check, when an answer does not fit its schema", () => {
  it("prints the answer, cut and with the key taken out, because it is the thing to read", async () => {
    for (const d of DIALECTS) {
      const api = await fakeApi(
        behaving(d, {
          constrained: (response) => {
            d.text(
              response,
              `{"title":"Blue","score":70,"tags":["a"],"note":"${KEY}${"x".repeat(900)}"}`,
            );
          },
        }),
      );
      const { lines, result } = await check(d, api.url);
      expect(result.steps[2]?.ok).toBe(false);
      const printed = lines.find((line) => line.includes("the answer that did not fit"));
      // The reply is inside the provider's own envelope, so its quotes are escaped.
      expect(printed).toMatch(/score\\?":70/);
      expect(printed).toContain("[key]");
      expect(printed).not.toContain(KEY);
      expect((printed ?? "").length).toBeLessThan(700);
      expect(lines.filter((line) => line.includes("the answer that did not fit"))).toHaveLength(1);
    }
  });

  it("prints nothing of the sort when a step fails in another way", async () => {
    const api = await fakeApi(
      behaving(DIALECTS[1] as Dialect, { always: { status: 503, body: "" } }),
    );
    const { lines } = await check(DIALECTS[1] as Dialect, api.url);
    expect(lines.some((line) => line.includes("the answer that did not fit"))).toBe(false);
  });

  it("prints nothing of the sort for an answer that was refused, though it has an answer to show", async () => {
    const groq = DIALECTS[1] as Dialect;
    const api = await fakeApi((request, response, seen) => {
      if (groq.hasKey(request) && groq.names(seen.body).includes("word")) {
        answer(
          response,
          200,
          completion({
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "" },
                finish_reason: "content_filter",
              },
            ],
          }),
        );
      } else behaving(groq)(request, response, seen);
    });
    const { lines, result } = await check(groq, api.url);
    expect(result.steps[1]?.ok).toBe(false);
    expect(lines.some((line) => line.includes("the answer that did not fit"))).toBe(false);
  });

  it("says how long each step took, in seconds", async () => {
    // Each look at the clock is a second later than the one before.
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 1_000));
    try {
      const api = await fakeApi(behaving(DIALECTS[1] as Dialect));
      const { lines } = await check(DIALECTS[1] as Dialect, api.url);
      const steps = lines.filter((line) => line.startsWith("  ok  "));
      expect(steps).toHaveLength(4);
      for (const line of steps) expect(line).toMatch(/ \[\d+\.0s\]$/);
      expect(steps.some((line) => line.endsWith(" [1.0s]"))).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });
});
