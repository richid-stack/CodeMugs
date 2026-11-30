import { randomUUID } from "node:crypto";
import type { ApiKeyScope, Principal } from "@codemugs/auth";
import { loadApiConfig } from "@codemugs/configuration";
import type { ModelUsage } from "@codemugs/model-budget";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "./app.js";
import type { Authenticator } from "./authentication.js";
import type { UsageService } from "./usage.js";

const opened: BuiltApp[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map(({ app }) => app.close()));
});

const base = { organisationId: randomUUID(), projectId: randomUUID(), apiKeyId: randomUUID() };
const KEYS: Readonly<Record<string, readonly ApiKeyScope[]>> = {
  spending: ["usage:read"],
  everything_else: ["events:write", "analysis:read", "analysis:write"],
  nothing: [],
};
const authenticator: Authenticator = (token) => {
  const scopes = KEYS[token];
  return Promise.resolve(scopes === undefined ? undefined : { ...base, scopes: [...scopes] });
};
const as = (token: string) => ({ authorization: `Bearer ${token}` });

const USAGE: ModelUsage = {
  period: "2026-11-01",
  limits: { monthlyMicros: 20_000_000, taskMicros: null },
  spentMicros: 1_250_000,
  heldMicros: 250_000,
  remainingMicros: 18_750_000,
  models: [
    {
      provider: "groq",
      model: "openai/gpt-oss-20b",
      attempts: 4,
      failed: 1,
      inputTokens: 900,
      outputTokens: 120,
      chargedMicros: 1_000_000,
    },
  ],
};

function fake(result: Promise<ModelUsage> = Promise.resolve(USAGE)) {
  const calls: Principal[] = [];
  const service: UsageService = {
    read: (principal) => {
      calls.push(principal);
      return result;
    },
  };
  return { service, calls };
}

async function start(options: { usage?: UsageService; lines?: string[] } = {}): Promise<BuiltApp> {
  const built = await buildApp({
    config: loadApiConfig({
      NODE_ENV: "test",
      LOG_LEVEL: options.lines === undefined ? "silent" : "debug",
    }),
    authenticator,
    ...(options.usage === undefined ? {} : { usage: options.usage }),
    ...(options.lines === undefined
      ? {}
      : { logStream: { write: (line: string) => options.lines?.push(line) } }),
  });
  opened.push(built);
  return built;
}

interface ErrorBody {
  error: { code: string; message: string; requestId: string };
}

describe("GET /v1/model-usage", () => {
  it("answers 401 with no key, and reads nothing", async () => {
    const { service, calls } = fake();
    const { app } = await start({ usage: service });
    const response = await app.inject({ method: "GET", url: "/v1/model-usage" });
    expect(response.statusCode).toBe(401);
    expect(calls).toEqual([]);
  });

  it("is refused with 403 to a key without usage:read, whatever else it may do, and reads nothing", async () => {
    for (const token of ["everything_else", "nothing"]) {
      const { service, calls } = fake();
      const { app } = await start({ usage: service });
      const response = await app.inject({
        method: "GET",
        url: "/v1/model-usage",
        headers: as(token),
      });
      expect(response.statusCode, token).toBe(403);
      expect(response.json<ErrorBody>().error.message).toContain("usage:read");
      expect(calls, token).toEqual([]);
    }
  });

  it("answers 503 when reading usage is not available", async () => {
    const { app } = await start();
    const response = await app.inject({
      method: "GET",
      url: "/v1/model-usage",
      headers: as("spending"),
    });
    expect(response.statusCode).toBe(503);
    expect(response.json<ErrorBody>().error.code).toBe("usage_unavailable");
  });

  it("gives the month's usage, for the credential's organisation, and is never stored by a cache", async () => {
    const { service, calls } = fake();
    const { app } = await start({ usage: service });
    const response = await app.inject({
      method: "GET",
      url: "/v1/model-usage",
      headers: as("spending"),
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({ usage: USAGE });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ organisationId: base.organisationId });
  });

  it("gives what it has for an organisation with no limits, which is none", async () => {
    const none: ModelUsage = {
      period: "2026-11-01",
      limits: null,
      spentMicros: 0,
      heldMicros: 0,
      remainingMicros: null,
      models: [],
    };
    const { app } = await start({ usage: fake(Promise.resolve(none)).service });
    const response = await app.inject({
      method: "GET",
      url: "/v1/model-usage",
      headers: as("spending"),
    });
    expect(response.json()).toEqual({ usage: none });
  });

  it.each([
    "?organisationId=" + randomUUID(),
    "?organisation_id=" + randomUUID(),
    "?month=2026-10",
    "?x=1",
    "?x",
    "?limit=1&limit=2",
  ])("refuses a parameter, rather than ignore it: %s", async (query) => {
    const { service, calls } = fake();
    const { app } = await start({ usage: service });
    const response = await app.inject({
      method: "GET",
      url: `/v1/model-usage${query}`,
      headers: as("spending"),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<ErrorBody>().error.code).toBe("invalid_input");
    expect(calls).toEqual([]);
  });

  it("takes no other method", async () => {
    const { service, calls } = fake();
    const { app } = await start({ usage: service });
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const response = await app.inject({
        method,
        url: "/v1/model-usage",
        headers: as("spending"),
        payload: { organisationId: randomUUID() },
      });
      expect(response.statusCode, method).toBe(404);
    }
    expect(calls).toEqual([]);
  });

  it("answers a failure to read as a plain 500, with nothing that the database said", async () => {
    const lines: string[] = [];
    const secret = "relation model_ledger_entries is not what it should be";
    const { service } = fake(Promise.reject(new Error(secret)));
    const { app } = await start({ usage: service, lines });
    const response = await app.inject({
      method: "GET",
      url: "/v1/model-usage",
      headers: as("spending"),
    });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("model_ledger");
    expect(response.json<ErrorBody>().error.code).toBe("internal_error");
  });
});
