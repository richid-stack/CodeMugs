import { describe, expect, it } from "vitest";
import { run, type Environment } from "./run.js";
import { fakeNet, json, rowOf } from "./test-fixtures.js";
import { diffOf } from "./test-fixtures.js";
import type { Net } from "./source.js";

function environmentOf(
  net: Net,
  parts: Partial<Environment> = {},
): { environment: Environment; printed: string[] } {
  const printed: string[] = [];
  return {
    environment: { ...net, token: undefined, print: (line) => printed.push(line), ...parts },
    printed,
  };
}

const rows = [
  rowOf({ instance_id: "a-1", repo: "o/a", patch: diffOf([{ path: "src/a.ts" }]) }),
  rowOf({ instance_id: "a-2", repo: "o/a", patch: diffOf([{ path: "src/b.js" }]) }),
  rowOf({ instance_id: "g-1", repo: "o/g", patch: diffOf([{ path: "main.go" }]) }),
];

describe("a run", () => {
  it("reads the dataset, says what is in it twice (as text and as a notice), and succeeds", async () => {
    const { net } = fakeNet(rows);
    const { environment, printed } = environmentOf(net);
    expect(await run(environment)).toBe(0);
    expect(printed).toHaveLength(2);
    expect(printed[0]).toContain("read 3 rows: 3 usable, 0 not");
    expect(printed[0]).toContain("  o/a: 2 rows, licence MIT");
    expect(printed[0]).toContain("(the dataset says: licence mit)");
    expect(printed[1]?.startsWith("::notice title=Real bugs::")).toBe(true);
    expect(printed[1]?.includes("\n")).toBe(false);
    expect(printed[1]).toContain("read 3 rows: 3 usable, 0 not");
  });

  it("writes the summary page when it has one, and does without when it has not", async () => {
    const { net } = fakeNet(rows);
    const written: string[] = [];
    const { environment, printed } = environmentOf(net, {
      appendSummary: (text) => {
        written.push(text);
        return Promise.resolve();
      },
    });
    await run(environment);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^## Real bugs\n\n```\nReal bugs: the shape/);
    expect(written[0]).toContain(printed[0] ?? "never");
    expect(written[0]?.endsWith("\n```\n")).toBe(true);
  });

  it("gives the token to GitHub's API and to nothing else", async () => {
    const { net, calls } = fakeNet(rows);
    const { environment } = environmentOf(net, { token: "ghs_example_token" });
    await run(environment);
    for (const call of calls) {
      const sent = call.headers["authorization"];
      if (call.url.startsWith("https://api.github.com/"))
        expect(sent).toBe("Bearer ghs_example_token");
      else expect(sent).toBeUndefined();
    }
    expect(calls.some((call) => call.url.startsWith("https://api.github.com/"))).toBe(true);
  });

  it("does not print the token, even when everything fails", async () => {
    const { net } = fakeNet(rows, () => new Response("no", { status: 403 }));
    const { environment, printed } = environmentOf(net, { token: "ghs_example_token" });
    await run(environment);
    expect(printed.join("\n")).not.toContain("ghs_example_token");
  });

  it("asks GitHub only about the repositories of the scope", async () => {
    const { net, calls } = fakeNet(rows);
    await run(environmentOf(net).environment);
    const asked = calls.filter((call) => call.url.startsWith("https://api.github.com/"));
    expect(asked.map((call) => call.url)).toEqual(["https://api.github.com/repos/o/a/license"]);
  });

  it("goes on, with the licences unknown, when the licences cannot be read", async () => {
    const { net } = fakeNet(rows, (url) =>
      url.startsWith("https://huggingface.co/api/") || url.startsWith("https://api.github.com/")
        ? new Response("down", { status: 500 })
        : undefined,
    );
    const { environment, printed } = environmentOf(net);
    expect(await run(environment)).toBe(0);
    expect(printed[0]).toContain("licence unknown)");
    expect(printed[0]).toContain("  o/a: 2 rows, licence unknown");
  });

  it("counts a row that is not usable and never prints it, a poisoned one included", async () => {
    const hostile = [
      ...rows,
      rowOf({ repo: "::error::x/y", instance_id: "poison-1" }),
      rowOf({ repo: "o/a\n::error::boom", instance_id: "poison-2" }),
      { not: "a row" },
    ];
    const { net } = fakeNet(hostile);
    const { environment, printed } = environmentOf(net);
    expect(await run(environment)).toBe(0);
    const all = printed.join("\n");
    expect(all).toContain("read 6 rows: 3 usable, 3 not");
    expect(all).toContain("fields that made rows unusable:");
    expect(all).not.toContain("poison");
    expect(all).not.toContain("::error::");
    expect(printed.filter((line) => line.startsWith("::"))).toHaveLength(1);
  });

  it("fails, with the code and the status, when the dataset cannot be read", async () => {
    const { net } = fakeNet(rows, (url) =>
      url.includes("/splits?") ? new Response("gone", { status: 404 }) : undefined,
    );
    const { environment, printed } = environmentOf(net);
    expect(await run(environment)).toBe(1);
    expect(printed).toEqual([
      "The dataset could not be read: http_error (status 404)",
      "::error title=Real bugs::The dataset could not be read: http_error (status 404)",
    ]);
  });

  it("fails with a code and no status when the network fails, and does not repeat what the failure said", async () => {
    const net: Net = {
      fetch: () => Promise.reject(new Error("connect ECONNRESET 10.1.2.3:443")),
      sleep: () => Promise.resolve(),
    };
    const { environment, printed } = environmentOf(net);
    expect(await run(environment)).toBe(1);
    expect(printed[0]).toBe("The dataset could not be read: network");
    expect(printed.join("\n")).not.toContain("10.1.2.3");
  });

  it("fails when what it reads is not what it expects", async () => {
    const { net } = fakeNet(rows, (url) =>
      url.includes("/splits?") ? json({ splits: 5 }) : undefined,
    );
    const { environment, printed } = environmentOf(net);
    expect(await run(environment)).toBe(1);
    expect(printed[0]).toBe("The dataset could not be read: bad_shape");
  });

  it("does not hide a mistake that is not the source's: it is thrown", async () => {
    const { net } = fakeNet(rows);
    const { environment } = environmentOf(net, {
      appendSummary: () => Promise.reject(new Error("the disk is full")),
    });
    await expect(run(environment)).rejects.toThrow("the disk is full");
  });
});

describe("what a run asks for and reports", () => {
  it("reads SWE-bench Multilingual, its rows and its card, and nothing else", async () => {
    const { net, calls } = fakeNet(rows);
    await run(environmentOf(net).environment);
    const hub = calls.filter((call) => !call.url.startsWith("https://api.github.com/"));
    expect(hub.map((call) => call.url)).toEqual([
      "https://datasets-server.huggingface.co/splits?dataset=SWE-bench%2FSWE-bench_Multilingual",
      "https://datasets-server.huggingface.co/rows?dataset=SWE-bench%2FSWE-bench_Multilingual&config=default&split=test&offset=0&length=100",
      "https://huggingface.co/api/datasets/SWE-bench/SWE-bench_Multilingual",
    ]);
  });

  const cutShort = (field: string) =>
    fakeNet(rows, (url) =>
      url.includes("/rows?")
        ? json({
            rows: rows.map((row, index) => ({
              row,
              truncated_cells: index === 0 ? [field] : [],
            })),
            num_rows_total: rows.length,
          })
        : undefined,
    ).net;

  it("says how many rows have a field cut short that is not measured, and goes on with them", async () => {
    const { environment, printed } = environmentOf(cutShort("problem_statement"));
    await run(environment);
    expect(printed[0]).toContain(
      "read 3 rows: 3 usable, 0 not, 1 with a field that the source cut short",
    );
  });

  it("does not count a row whose fix was cut short, and says which field it was", async () => {
    const { environment, printed } = environmentOf(cutShort("patch"));
    await run(environment);
    expect(printed[0]).toContain(
      "read 3 rows: 2 usable, 1 not, 0 with a field that the source cut short",
    );
    expect(printed[0]).toContain("fields that made rows unusable: patch 1");
  });
});
