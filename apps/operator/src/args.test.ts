import { describe, expect, it } from "vitest";
import { parseArgs } from "./args.js";

const ORG = "11111111-2222-3333-4444-555555555555";
const ME = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function failure(argv: string[]): string {
  const parsed = parseArgs(argv);
  if (parsed.ok) throw new Error("expected a failure");
  return parsed.message;
}

describe("budget show", () => {
  it("shows everything, or one organisation", () => {
    expect(parseArgs(["budget", "show"])).toEqual({
      ok: true,
      command: { kind: "show", organisationId: undefined },
    });
    expect(parseArgs(["budget", "show", "--organisation", ORG.toUpperCase()])).toEqual({
      ok: true,
      command: { kind: "show", organisationId: ORG },
    });
  });

  it("refuses what it does not know", () => {
    expect(failure(["budget", "show", "--organisation", "nope"])).toBe(
      "--organisation is not an id",
    );
    expect(failure(["budget", "show", "--organisation"])).toBe("--organisation needs a value");
    expect(failure(["budget", "show", "--organisation", "--as"])).toBe(
      "--organisation needs a value",
    );
    expect(failure(["budget", "show", "--monthly", "5"])).toContain("does not take");
    expect(failure(["budget", "show", "extra"])).toContain("does not take");
    expect(failure(["budget", "show", "--organisation", ORG, "--organisation", ORG])).toBe(
      "--organisation is given twice",
    );
  });
});

describe("budget set", () => {
  const base = ["budget", "set", "--organisation", ORG, "--monthly", "20", "--as", ME];

  it("reads a task limit", () => {
    expect(parseArgs([...base, "--task", "2.50"])).toEqual({
      ok: true,
      command: {
        kind: "set",
        organisationId: ORG,
        monthlyMicros: 20_000_000,
        taskMicros: 2_500_000,
        operatorId: ME,
      },
    });
  });

  it("reads the statement that there is no task limit", () => {
    expect(parseArgs([...base, "--no-task"])).toMatchObject({
      ok: true,
      command: { taskMicros: null },
    });
  });

  it("accepts the options in any order, and capitals in an id", () => {
    expect(
      parseArgs([
        "budget",
        "set",
        "--as",
        ME.toUpperCase(),
        "--no-task",
        "--monthly",
        "1",
        "--organisation",
        ORG,
      ]),
    ).toMatchObject({ ok: true, command: { organisationId: ORG, operatorId: ME } });
  });

  it("makes the person say what the task limit is, so that leaving it out changes nothing by accident", () => {
    expect(failure(base)).toBe("give --task <dollars> or --no-task");
    expect(failure([...base, "--task", "1", "--no-task"])).toBe(
      "--task and --no-task cannot both be given",
    );
  });

  it("needs each required option", () => {
    const without = (name: string): string[] => {
      const copy = [...base];
      const at = copy.indexOf(name);
      copy.splice(at, 2);
      return copy;
    };
    expect(failure([...without("--organisation"), "--no-task"])).toBe("--organisation is required");
    expect(failure([...without("--monthly"), "--no-task"])).toBe("--monthly is required");
    expect(failure([...without("--as"), "--no-task"])).toBe("--as is required");
  });

  it("refuses an amount or an id that is not one, naming the option and never the value", () => {
    const monthly = failure([
      "budget",
      "set",
      "--organisation",
      ORG,
      "--monthly",
      "1e9",
      "--as",
      ME,
      "--no-task",
    ]);
    expect(monthly).toBe("--monthly is not an amount of dollars");
    expect(monthly).not.toContain("1e9");
    expect(failure([...base, "--task", "$2"])).toBe("--task is not an amount of dollars");
    expect(
      failure(["budget", "set", "--organisation", "x", "--monthly", "1", "--as", ME, "--no-task"]),
    ).toBe("--organisation is not an id");
    expect(
      failure(["budget", "set", "--organisation", ORG, "--monthly", "1", "--as", "x", "--no-task"]),
    ).toBe("--as is not an id");
  });

  it("refuses a task limit above the monthly one, which could never apply", () => {
    expect(failure([...base, "--task", "20.000001"])).toBe(
      "--task is more than --monthly, so it could never apply",
    );
    expect(parseArgs([...base, "--task", "20"])).toMatchObject({ ok: true });
    expect(parseArgs([...base, "--task", "0"])).toMatchObject({ ok: true });
  });

  it("refuses a value that looks like an option, rather than taking it as the value", () => {
    expect(
      failure(["budget", "set", "--organisation", ORG, "--monthly", "--as", ME, "--no-task"]),
    ).toBe("--monthly needs a value");
    expect(failure([...base, "--no-task", "--no-task"])).toBe("--no-task is given twice");
  });
});

describe("anything else", () => {
  it.each([[[]], [["budget"]], [["budget", "delete"]], [["limits", "show"]], [["show"]]])(
    "is refused: %j",
    (argv) => {
      expect(failure(argv)).toBe("expected `budget show` or `budget set`");
    },
  );
});
