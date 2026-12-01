import { Secret } from "@codemugs/configuration";
import { describe, expect, it } from "vitest";
import { evaluateFromEnvironment } from "./live-diagnosis-cli.js";
import { UnknownIncident, type runLiveDiagnosis } from "./live-diagnosis.js";

// Made of pieces, so that no scanner takes it for a key; it is not one.
const KEY = ["a", "key", "for", "the", "tests", "of", "the", "command", "1357913579"].join("-");

const ENV = {
  CODEMUGS_MODEL_PROVIDER: "groq",
  CODEMUGS_MODEL_API_KEY: KEY,
  CODEMUGS_MODEL_NAME: "a-model",
};

type Run = typeof runLiveDiagnosis;

function io(run?: Run) {
  const said: string[] = [];
  const complained: string[] = [];
  return {
    said,
    complained,
    io: {
      out: (text: string) => said.push(text),
      error: (text: string) => complained.push(text),
      ...(run === undefined ? {} : { run }),
    },
  };
}

const NOTHING = { results: [], summary: {}, totals: {} } as never;

describe("the command that runs the evaluation from the environment", () => {
  it("is 0 when a case was answered, and hands the run the settings and the way to print", async () => {
    let seen: Parameters<Run>[0] | undefined;
    const run: Run = (options) => {
      seen = options;
      options.out("a line");
      return Promise.resolve({ report: NOTHING, answered: true });
    };
    const c = io(run);
    const code = await evaluateFromEnvironment(
      {
        ...ENV,
        CODEMUGS_EVALUATION_PAUSE_SECONDS: "3",
        CODEMUGS_EVALUATION_INCIDENTS: "one,two",
      },
      c.io,
    );
    expect(code).toBe(0);
    expect(c.said).toEqual(["a line"]);
    expect(c.complained).toEqual([]);
    expect(seen?.provider).toBe("groq");
    expect(seen?.model).toBe("a-model");
    expect(seen?.pauseMs).toBe(3_000);
    expect(seen?.incidents).toEqual(["one", "two"]);
    expect(seen?.apiKey).toBeInstanceOf(Secret);
  });

  it("is 1 when no case was answered, which is not a measurement", async () => {
    const c = io(() => Promise.resolve({ report: NOTHING, answered: false }));
    expect(await evaluateFromEnvironment(ENV, c.io)).toBe(1);
    expect(c.complained).toEqual([]);
  });

  it("is 2 for a setting that is not valid, and runs nothing", async () => {
    let ran = false;
    const c = io(() => {
      ran = true;
      return Promise.resolve({ report: NOTHING, answered: true });
    });
    expect(await evaluateFromEnvironment({ ...ENV, CODEMUGS_MODEL_NAME: "" }, c.io)).toBe(2);
    expect(c.complained).toEqual(["CODEMUGS_MODEL_NAME is not set"]);
    expect(
      await evaluateFromEnvironment({ ...ENV, CODEMUGS_EVALUATION_PAUSE_SECONDS: "x" }, c.io),
    ).toBe(2);
    expect(ran).toBe(false);
  });

  it("is 2 for a fault that does not exist, in a sentence that does not repeat it", async () => {
    const c = io(() => Promise.reject(new UnknownIncident()));
    expect(
      await evaluateFromEnvironment({ ...ENV, CODEMUGS_EVALUATION_INCIDENTS: "x" }, c.io),
    ).toBe(2);
    expect(c.complained).toEqual([
      "CODEMUGS_EVALUATION_INCIDENTS names an incident that does not exist",
    ]);
  });

  it("is 3 when the run itself fails, says the name of the error and never its message", async () => {
    class ShopNotFound extends Error {
      constructor() {
        super(`could not read /somewhere/with/${KEY}`);
        this.name = "ShopNotFound";
      }
    }
    const c = io(() => Promise.reject(new ShopNotFound()));
    expect(await evaluateFromEnvironment(ENV, c.io)).toBe(3);
    expect(c.complained).toEqual(["the evaluation could not be run (ShopNotFound)"]);
    expect(c.complained.join("")).not.toContain(KEY);
    expect(c.said).toEqual([]);
  });

  it("is 3 for something thrown that is not an error, or an error whose name is not a name", async () => {
    // Anything can be thrown, and what is thrown here is not an error: the command still says it failed.
    const thrown = io(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- a test of a value that is not an error
      throw "not an error";
    });
    expect(await evaluateFromEnvironment(ENV, thrown.io)).toBe(3);
    expect(thrown.complained).toEqual(["the evaluation could not be run (Error)"]);

    // A name is letters, at most sixty of them: anything else could be a line, or a command to the runner.
    const names = [
      `Odd\n::add-mask::${KEY}`,
      "Bad\nname",
      "::stop",
      "A:B",
      "Odd1",
      "x".repeat(61),
      "",
    ];
    for (const name of names) {
      const odd = io(() => {
        const error = new Error("x");
        error.name = name;
        return Promise.reject(error);
      });
      expect(await evaluateFromEnvironment(ENV, odd.io), name).toBe(3);
      expect(odd.complained, name).toEqual(["the evaluation could not be run (Error)"]);
    }
    // Sixty letters is a name.
    const longest = io(() => {
      const error = new Error("x");
      error.name = "x".repeat(60);
      return Promise.reject(error);
    });
    await evaluateFromEnvironment(ENV, longest.io);
    expect(longest.complained).toEqual([`the evaluation could not be run (${"x".repeat(60)})`]);
  });

  it("runs the real evaluation when it is not given another, and stops at a fault that does not exist before asking anything", async () => {
    const c = {
      said: [] as string[],
      complained: [] as string[],
    };
    const code = await evaluateFromEnvironment(
      { ...ENV, CODEMUGS_EVALUATION_INCIDENTS: "no-such-fault" },
      {
        out: (text) => c.said.push(text),
        error: (text) => c.complained.push(text),
      },
    );
    expect(code).toBe(2);
    expect(c.said).toEqual([]);
    expect(c.complained).toEqual([
      "CODEMUGS_EVALUATION_INCIDENTS names an incident that does not exist",
    ]);
  });
});
