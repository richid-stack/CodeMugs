import { describe, expect, it } from "vitest";
import {
  fetchDatasetLicence,
  fetchRows,
  getJson,
  SOURCE,
  SOURCE_LIMITS,
  SourceError,
  type Net,
} from "./source.js";
import { fakeNet, json, rowOf } from "./test-fixtures.js";

const rowsOf = (count: number) =>
  Array.from({ length: count }, (_, index) => rowOf({ instance_id: `row-${index}` }));

async function failureOf(promise: Promise<unknown>): Promise<SourceError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SourceError) return error;
    throw error;
  }
  throw new Error("it did not fail");
}

describe("reading the rows", () => {
  it("reads every row, a page at a time, from the test split", async () => {
    const { net, calls } = fakeNet(rowsOf(250));
    const { rows, total } = await fetchRows(net);
    expect(total).toBe(250);
    expect(rows).toHaveLength(250);
    expect(rows[249]?.row["instance_id"]).toBe("row-249");
    const name = "SWE-bench%2FSWE-bench_Multilingual";
    expect(calls.map((call) => call.url)).toEqual([
      `https://datasets-server.huggingface.co/splits?dataset=${name}`,
      `https://datasets-server.huggingface.co/rows?dataset=${name}&config=default&split=test&offset=0&length=100`,
      `https://datasets-server.huggingface.co/rows?dataset=${name}&config=default&split=test&offset=100&length=100`,
      `https://datasets-server.huggingface.co/rows?dataset=${name}&config=default&split=test&offset=200&length=100`,
    ]);
  });

  it("asks one host, whatever the rows say", async () => {
    const hostile = rowsOf(3).map((row) => ({ ...row, patch: "https://evil.example/x" }));
    const { net, calls } = fakeNet(hostile);
    await fetchRows(net);
    for (const call of calls) expect(call.url.startsWith(SOURCE.datasetsServer)).toBe(true);
  });

  it("asks with a time limit, and sends nothing that identifies the run", async () => {
    const { net, calls } = fakeNet(rowsOf(1));
    await fetchRows(net);
    for (const call of calls) {
      expect(call.signal).toBeInstanceOf(AbortSignal);
      expect(call.headers).toEqual({});
    }
  });

  it("uses the configuration of the test split, not the first one", async () => {
    const { net, calls } = fakeNet(rowsOf(2), (url) =>
      url.includes("/splits?")
        ? json({
            splits: [
              { config: "other", split: "train" },
              { config: "plain text", split: "test" },
            ],
          })
        : undefined,
    );
    await fetchRows(net);
    expect(calls[1]?.url).toContain("config=plain%20text&split=test");
  });

  it("keeps the cells that the source cut short, and none when it says none", async () => {
    const { net } = fakeNet(rowsOf(2), (url) =>
      url.includes("/rows?")
        ? json({
            rows: [{ row: { a: 1 }, truncated_cells: ["patch"] }, { row: { a: 2 } }],
            num_rows_total: 2,
          })
        : undefined,
    );
    const { rows } = await fetchRows(net);
    expect(rows.map((row) => row.truncated)).toEqual([["patch"], []]);
  });

  it("is an empty dataset when it says that it has no rows", async () => {
    const { net, calls } = fakeNet([]);
    expect(await fetchRows(net)).toEqual({ rows: [], total: 0 });
    expect(calls).toHaveLength(2);
  });

  it("stops at the total, even if a page gives more", async () => {
    const { net } = fakeNet(rowsOf(5), (url) =>
      url.includes("/rows?")
        ? json({ rows: rowsOf(8).map((row) => ({ row })), num_rows_total: 5 })
        : undefined,
    );
    expect((await fetchRows(net)).rows).toHaveLength(5);
  });

  it("refuses a dataset with no test split", async () => {
    const { net } = fakeNet(rowsOf(1), (url) =>
      url.includes("/splits?")
        ? json({ splits: [{ config: "default", split: "train" }] })
        : undefined,
    );
    expect((await failureOf(fetchRows(net))).code).toBe("no_test_split");
  });

  it("refuses a dataset with more rows than it will read, before it reads them", async () => {
    const { net, calls } = fakeNet(rowsOf(1), (url) =>
      url.includes("/rows?")
        ? json({ rows: [{ row: {} }], num_rows_total: SOURCE_LIMITS.maxRows + 1 })
        : undefined,
    );
    expect((await failureOf(fetchRows(net))).code).toBe("too_many_rows");
    expect(calls).toHaveLength(2);
  });

  it("refuses a source that runs out of rows before its total", async () => {
    const { net } = fakeNet(rowsOf(100), (url) => {
      if (!url.includes("/rows?")) return undefined;
      const offset = Number(new URL(url).searchParams.get("offset"));
      return json({
        rows: offset === 0 ? rowsOf(100).map((row) => ({ row })) : [],
        num_rows_total: 150,
      });
    });
    expect((await failureOf(fetchRows(net))).code).toBe("short_page");
  });

  it.each([
    [
      "a list of splits that is missing",
      (url: string) => (url.includes("/splits?") ? json({}) : undefined),
    ],
    [
      "a row that is not an object",
      (url: string) =>
        url.includes("/rows?") ? json({ rows: [{ row: "text" }], num_rows_total: 1 }) : undefined,
    ],
    [
      "a total that is not a number",
      (url: string) =>
        url.includes("/rows?") ? json({ rows: [], num_rows_total: "many" }) : undefined,
    ],
    [
      "a total that is negative",
      (url: string) =>
        url.includes("/rows?") ? json({ rows: [], num_rows_total: -1 }) : undefined,
    ],
  ])("refuses %s", async (_name, override) => {
    const { net } = fakeNet(rowsOf(1), override);
    expect((await failureOf(fetchRows(net))).code).toBe("bad_shape");
  });

  it.each(["a/b/c", "../x", "a b/c", "owner", "", "a/b\n"])(
    "refuses the dataset name %j before it asks anything",
    async (name) => {
      const { net, calls } = fakeNet(rowsOf(1));
      await expect(fetchRows(net, name)).rejects.toThrow(RangeError);
      await expect(fetchDatasetLicence(net, name)).rejects.toThrow(RangeError);
      expect(calls).toEqual([]);
    },
  );
});

describe("reading a document", () => {
  it("is final for an answer that is not 200, and does not try again", async () => {
    const { net, calls } = fakeNet([], () => new Response("nothing", { status: 404 }));
    const error = await failureOf(getJson(net, "https://example.test/x"));
    expect(error).toMatchObject({ code: "http_error", status: 404 });
    expect(calls).toHaveLength(1);
  });

  it.each([429, 500, 502, 503])(
    "tries again after a %i, and goes on when it works",
    async (status) => {
      const { net, calls, sleeps } = fakeNet([], (_url, call) =>
        call < 3 ? new Response("busy", { status }) : json({ ok: true }),
      );
      expect(await getJson(net, "https://example.test/x")).toEqual({ ok: true });
      expect(calls).toHaveLength(3);
      expect(sleeps).toEqual([1_000, 2_000]);
    },
  );

  it("gives up after three attempts and says what the last answer was", async () => {
    const { net, calls, sleeps } = fakeNet([], () => new Response("busy", { status: 503 }));
    const error = await failureOf(getJson(net, "https://example.test/x"));
    expect(error).toMatchObject({ code: "http_error", status: 503 });
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([1_000, 2_000]);
  });

  it("calls a failure of the network that, and keeps what the failure said out of the error", async () => {
    const net: Net = {
      fetch: () => Promise.reject(new Error("connect ECONNRESET 10.0.0.1:443 with a token abc123")),
      sleep: () => Promise.resolve(),
    };
    const error = await failureOf(getJson(net, "https://example.test/x"));
    expect(error.code).toBe("network");
    expect(error.status).toBeNull();
    expect(error.message).toBe("network");
    expect(JSON.stringify(error)).not.toContain("abc123");
  });

  it("calls a body that cannot be read a failure of the network, and tries again", async () => {
    let attempts = 0;
    const net: Net = {
      fetch: () => {
        attempts += 1;
        const unreadable = new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("the connection broke"));
            },
          }),
        );
        return Promise.resolve(unreadable);
      },
      sleep: () => Promise.resolve(),
    };
    expect((await failureOf(getJson(net, "https://example.test/x"))).code).toBe("network");
    expect(attempts).toBe(3);
  });

  it("refuses what is not JSON, and does not try again", async () => {
    const { net, calls } = fakeNet([], () => new Response("<html>", { status: 200 }));
    expect((await failureOf(getJson(net, "https://example.test/x"))).code).toBe("bad_json");
    expect(calls).toHaveLength(1);
  });

  it("refuses an answer that says that it is too large, without reading it", async () => {
    let read = false;
    const big = {
      ok: true,
      status: 200,
      headers: new Headers({ "content-length": String(SOURCE_LIMITS.maxBytes + 1) }),
      body: null,
      text: () => {
        read = true;
        return Promise.resolve("{}");
      },
    } as unknown as Response;
    const { net } = fakeNet([], () => big);
    expect((await failureOf(getJson(net, "https://example.test/x"))).code).toBe("too_large");
    expect(read).toBe(false);
  });

  it("refuses an answer that is too large whatever it said about itself", async () => {
    const { net } = fakeNet(
      [],
      () => new Response(`"${"x".repeat(SOURCE_LIMITS.maxBytes)}"`, { status: 200 }),
    );
    expect((await failureOf(getJson(net, "https://example.test/x"))).code).toBe("too_large");
  });

  it("sends the headers it is given", async () => {
    const { net, calls } = fakeNet([], () => json({}));
    await getJson(net, "https://example.test/x", { accept: "application/json" });
    expect(calls[0]?.headers).toEqual({ accept: "application/json" });
  });
});

describe("the licence that the dataset says it has", () => {
  const card = (body: unknown) => fakeNet([], () => json(body)).net;

  it("is read from the card", async () => {
    expect(await fetchDatasetLicence(card({ cardData: { license: "mit" } }))).toBe("mit");
    expect(await fetchDatasetLicence(card({ cardData: { license: ["apache-2.0", "mit"] } }))).toBe(
      "apache-2.0",
    );
  });

  it.each([
    ["no card", {}],
    ["no licence", { cardData: {} }],
    ["an empty list", { cardData: { license: [] } }],
    ["a licence that is not a name", { cardData: { license: "mit\n::error::boom" } }],
    ["a licence that is too long", { cardData: { license: "a".repeat(41) } }],
    ["a card of the wrong shape", { cardData: 5 }],
  ])("is unknown for %s", async (_name, body) => {
    expect(await fetchDatasetLicence(card(body))).toBe("unknown");
  });

  it("is unknown when the card cannot be read, and that is not a failure of the run", async () => {
    const { net } = fakeNet([], () => new Response("down", { status: 503 }));
    expect(await fetchDatasetLicence(net)).toBe("unknown");
  });
});
