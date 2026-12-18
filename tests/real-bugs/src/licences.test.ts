import { describe, expect, it } from "vitest";
import { fetchRepoLicences, MAX_REPOSITORIES } from "./licences.js";
import { fakeNet, json } from "./test-fixtures.js";
import type { Net } from "./source.js";

describe("the licence of each repository", () => {
  it("is what GitHub reports, asked of GitHub's API and of nothing else", async () => {
    const { net, calls } = fakeNet([], (url) =>
      url.endsWith("/a/one/license")
        ? json({ license: { spdx_id: "MIT" } })
        : json({ license: { spdx_id: "Apache-2.0" } }),
    );
    expect(await fetchRepoLicences(net, ["a/one", "b/two"])).toEqual({
      "a/one": "MIT",
      "b/two": "Apache-2.0",
    });
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.github.com/repos/a/one/license",
      "https://api.github.com/repos/b/two/license",
    ]);
  });

  it("sends the token of the run when there is one, and no header for it when there is not", async () => {
    const withToken = fakeNet([]);
    await fetchRepoLicences(withToken.net, ["a/one"], "ghs_example");
    expect(withToken.calls[0]?.headers).toEqual({
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      authorization: "Bearer ghs_example",
    });
    for (const token of [undefined, ""]) {
      const without = fakeNet([]);
      await fetchRepoLicences(without.net, ["a/one"], token);
      expect(Object.keys(without.calls[0]?.headers ?? {})).toEqual([
        "accept",
        "x-github-api-version",
      ]);
    }
  });

  it("is none for a repository that is there and that GitHub finds no licence for", async () => {
    const { net, calls } = fakeNet([], (url) =>
      url.endsWith("/license") ? new Response("not found", { status: 404 }) : json({ id: 1 }),
    );
    expect(await fetchRepoLicences(net, ["a/one"], "ghs_example")).toEqual({ "a/one": "none" });
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.github.com/repos/a/one/license",
      "https://api.github.com/repos/a/one",
    ]);
    expect(calls[1]?.headers["authorization"]).toBe("Bearer ghs_example");
  });

  it.each([
    ["is gone or private", () => new Response("not found", { status: 404 })],
    ["cannot be read just now", () => new Response("no", { status: 403 })],
  ])("is unknown, and not none, when the repository %s", async (_name, answer) => {
    const { net, calls } = fakeNet([], (url) =>
      url.endsWith("/license") ? new Response("not found", { status: 404 }) : answer(),
    );
    expect(await fetchRepoLicences(net, ["a/one"])).toEqual({ "a/one": "unknown" });
    expect(calls).toHaveLength(2);
  });

  it("does not hide a mistake that is not the source's, when it asks whether the repository is there", async () => {
    const net: Net = {
      fetch: (input) =>
        (typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url
        ).endsWith("/license")
          ? Promise.resolve(new Response("not found", { status: 404 }))
          : Promise.reject(new Error("down")),
      sleep: () => Promise.reject(new Error("the clock broke")),
    };
    await expect(fetchRepoLicences(net, ["a/one"])).rejects.toThrow("the clock broke");
  });

  it("asks nothing more about a repository when the answer is not a 404", async () => {
    const { net, calls } = fakeNet([], () => new Response("no", { status: 403 }));
    await fetchRepoLicences(net, ["a/one"]);
    expect(calls).toHaveLength(1);
  });

  it("is other for a licence that GitHub cannot name", async () => {
    const { net } = fakeNet([], () => json({ license: { spdx_id: "NOASSERTION" } }));
    expect(await fetchRepoLicences(net, ["a/one"])).toEqual({ "a/one": "other" });
  });

  it.each([
    ["a server error", () => new Response("down", { status: 500 })],
    ["a refusal", () => new Response("no", { status: 403 })],
    ["no licence in the answer", () => json({})],
    ["a licence that is null", () => json({ license: null })],
    ["an id that is null", () => json({ license: { spdx_id: null } })],
    ["an id that is not a name", () => json({ license: { spdx_id: "MIT\n::error::boom" } })],
    ["an answer of the wrong shape", () => json({ license: 5 })],
  ])("is unknown for %s, and the run goes on", async (_name, answer) => {
    const { net } = fakeNet([], answer);
    expect(await fetchRepoLicences(net, ["a/one", "b/two"])).toEqual({
      "a/one": "unknown",
      "b/two": "unknown",
    });
  });

  it.each(["a b/c", "::error::/x", "a/b/c", "a", ""])(
    "refuses the repository %j, and asks nothing",
    async (repo) => {
      const { net, calls } = fakeNet([]);
      await expect(fetchRepoLicences(net, ["a/one", repo])).rejects.toThrow(RangeError);
      expect(calls).toHaveLength(1);
    },
  );

  it("refuses to ask about more repositories than the limit, and asks nothing", async () => {
    const { net, calls } = fakeNet([]);
    const many = Array.from({ length: MAX_REPOSITORIES + 1 }, (_, index) => `o/r${index}`);
    await expect(fetchRepoLicences(net, many)).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
    await expect(fetchRepoLicences(net, many.slice(0, MAX_REPOSITORIES))).resolves.toBeDefined();
  });

  it("asks about no repositories when there are none", async () => {
    const { net, calls } = fakeNet([]);
    expect(await fetchRepoLicences(net, [])).toEqual({});
    expect(calls).toEqual([]);
  });
});

describe("the limits and mistakes of asking about licences", () => {
  it("asks about a hundred repositories and no more", async () => {
    expect(MAX_REPOSITORIES).toBe(100);
    const { net, calls } = fakeNet([]);
    const many = Array.from({ length: 101 }, (_, index) => `o/r${index}`);
    await expect(fetchRepoLicences(net, many)).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
    expect(Object.keys(await fetchRepoLicences(net, many.slice(0, 100)))).toHaveLength(100);
  });

  it("does not hide a mistake that is not the source's", async () => {
    const net: Net = {
      fetch: () => Promise.reject(new Error("down")),
      sleep: () => Promise.reject(new Error("the clock broke")),
    };
    await expect(fetchRepoLicences(net, ["a/one"])).rejects.toThrow("the clock broke");
  });
});
