import { describe, expect, it, vi } from "vitest";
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
    const { net, calls } = fakeNet(rowsOf(100), (url) => {
      if (!url.includes("/rows?")) return undefined;
      const offset = Number(new URL(url).searchParams.get("offset"));
      return json({
        rows: offset === 0 ? rowsOf(100).map((row) => ({ row })) : [],
        num_rows_total: 150,
      });
    });
    expect((await failureOf(fetchRows(net))).code).toBe("short_page");
    // it stops at the first empty page, and does not ask again for pages that will be empty
    expect(calls).toHaveLength(3);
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

describe("reading with the limits that are promised", () => {
  const pagesOf = (rows: readonly Record<string, unknown>[], size: number) => (url: string) => {
    if (!url.includes("/rows?")) return undefined;
    const offset = Number(new URL(url).searchParams.get("offset"));
    return json({
      rows: rows.slice(offset, offset + size).map((row) => ({ row })),
      num_rows_total: rows.length,
    });
  };

  it("reads a dataset of exactly the most rows it will read", async () => {
    const { net } = fakeNet(rowsOf(SOURCE_LIMITS.maxRows));
    expect((await fetchRows(net)).rows).toHaveLength(1_000);
  });

  it("goes on past a page that is shorter than it asked for, as far as the pages that it allows", async () => {
    const all = rowsOf(1_000);
    const { net } = fakeNet(all, pagesOf(all, 91));
    expect((await fetchRows(net)).rows).toHaveLength(1_000);
  });

  it("refuses a source that gives short pages for longer than it will wait, and does not return part of the data as if it were all", async () => {
    const all = rowsOf(1_000);
    const { net } = fakeNet(all, pagesOf(all, 50));
    expect((await failureOf(fetchRows(net))).code).toBe("short_page");
  });

  it("gives each request thirty seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const { net } = fakeNet(rowsOf(1));
      await fetchRows(net);
      expect(timeout).toHaveBeenCalled();
      for (const call of timeout.mock.calls) expect(call).toEqual([30_000]);
    } finally {
      timeout.mockRestore();
    }
  });

  it("tries again when only the first reading of the body fails", async () => {
    let attempts = 0;
    const net: Net = {
      fetch: () => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.resolve(
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new Error("the connection broke"));
                },
              }),
            ),
          );
        }
        return Promise.resolve(json({ fine: true }));
      },
      sleep: () => Promise.resolve(),
    };
    expect(await getJson(net, "https://example.test/x")).toEqual({ fine: true });
    expect(attempts).toBe(2);
  });

  it.each([
    ["an answer that is final", () => new Response("no", { status: 404 })],
    ["an answer to try again", () => new Response("down", { status: 503 })],
    [
      "an answer that says it is too large",
      () =>
        new Response("{}", { headers: { "content-length": String(SOURCE_LIMITS.maxBytes + 1) } }),
    ],
  ])("lets go of the body of %s, which would hold the connection", async (_name, make) => {
    const response = make();
    const cancel = vi.spyOn(response.body as ReadableStream, "cancel");
    const { net } = fakeNet([], () => response);
    await getJson({ ...net, sleep: () => Promise.resolve() }, "https://example.test/x").catch(
      () => undefined,
    );
    expect(cancel).toHaveBeenCalled();
  });

  it("does not hide a mistake that is not the source's, when it fails to get the licence of the dataset", async () => {
    const net: Net = {
      fetch: () => Promise.reject(new Error("down")),
      sleep: () => Promise.reject(new Error("the clock broke")),
    };
    await expect(fetchDatasetLicence(net)).rejects.toThrow("the clock broke");
  });
});

describe("the size of an answer is limited as it is read", () => {
  const streamOf = (pieces: Uint8Array[], seen: { pulled: number; cancelled: boolean }) => {
    let next = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        seen.pulled += 1;
        const piece = pieces[next];
        next += 1;
        if (piece === undefined) controller.close();
        else controller.enqueue(piece);
      },
      cancel() {
        seen.cancelled = true;
      },
    });
  };

  it("stops reading, and lets the body go, as soon as it is too large, when the headers do not say how large it is", async () => {
    const seen = { pulled: 0, cancelled: false };
    const piece = new Uint8Array(10_000_000).fill(97);
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        seen.pulled += 1;
        controller.enqueue(piece);
      },
      cancel() {
        seen.cancelled = true;
      },
    });
    const net: Net = {
      fetch: () => Promise.resolve(new Response(endless)),
      sleep: () => Promise.resolve(),
    };
    expect((await failureOf(getJson(net, "https://example.test/x"))).code).toBe("too_large");
    expect(seen.cancelled).toBe(true);
    expect(seen.pulled).toBeLessThanOrEqual(4);
  });

  it("does not try again an answer that is too large", async () => {
    let asked = 0;
    const piece = new Uint8Array(SOURCE_LIMITS.maxBytes + 1).fill(97);
    const net: Net = {
      fetch: () => {
        asked += 1;
        return Promise.resolve(new Response(piece));
      },
      sleep: () => Promise.resolve(),
    };
    expect((await failureOf(getJson(net, "https://example.test/x"))).code).toBe("too_large");
    expect(asked).toBe(1);
  });

  it("takes an answer of exactly the limit", async () => {
    const whole = new Uint8Array(SOURCE_LIMITS.maxBytes).fill(97);
    whole[0] = 34;
    whole[whole.length - 1] = 34;
    const seen = { pulled: 0, cancelled: false };
    const pieces = Array.from({ length: 5 }, (_, index) =>
      whole.subarray(index * 5_000_000, (index + 1) * 5_000_000),
    );
    const net: Net = {
      fetch: () => Promise.resolve(new Response(streamOf(pieces, seen))),
      sleep: () => Promise.resolve(),
    };
    const text = await getJson(net, "https://example.test/x");
    expect(typeof text === "string" && text.length).toBe(SOURCE_LIMITS.maxBytes - 2);
    expect(seen.cancelled).toBe(false);
  });

  it("reads an answer that has no body at all, as a document that is not JSON", async () => {
    const net: Net = {
      fetch: () => Promise.resolve(new Response(null, { status: 204 })),
      sleep: () => Promise.resolve(),
    };
    expect((await failureOf(getJson(net, "https://example.test/x"))).code).toBe("bad_json");
  });

  it("puts together a character that arrives in two pieces", async () => {
    const bytes = new TextEncoder().encode('{"name":"café"}');
    const cut = bytes.indexOf(0xc3) + 1; // between the two bytes of é
    const seen = { pulled: 0, cancelled: false };
    const net: Net = {
      fetch: () =>
        Promise.resolve(new Response(streamOf([bytes.slice(0, cut), bytes.slice(cut)], seen))),
      sleep: () => Promise.resolve(),
    };
    expect(await getJson(net, "https://example.test/x")).toEqual({ name: "café" });
  });
});
