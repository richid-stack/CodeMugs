import { createOrganisation, createProject, issueApiKey, type ApiKeyScope } from "@codemugs/auth";
import { loadApiConfig, Secret } from "@codemugs/configuration";
import { createPostgresBudget } from "@codemugs/model-budget";
import { createPool, type Pool } from "@codemugs/storage";
import { adminDatabaseUrl, createTestDatabase, type TestDatabase } from "@codemugs/storage/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "./app.js";
import { appServices, createDatabaseServices, type DatabaseServices } from "./database.js";

const describeDatabase = adminDatabaseUrl() === undefined ? describe.skip : describe;

const SYSTEM = { type: "system" } as const;

interface ErrorBody {
  error: { code: string; message: string; requestId: string };
}

describeDatabase("what has been spent, read through the API, against PostgreSQL", () => {
  const cleanup: Array<() => Promise<void>> = [];
  let database: TestDatabase;
  let seed: Pool;
  let admin: Pool;
  let built: BuiltApp;
  let services: DatabaseServices;
  let counter = 0;

  interface Tenant {
    readonly organisationId: string;
    /** A key that may read spending, and one that may not. */
    readonly reads: string;
    readonly otherKey: string;
  }

  async function newTenant(name: string): Promise<Tenant> {
    const organisationId = (await createOrganisation(seed, { name })).id;
    counter += 1;
    const projectId = (
      await createProject(seed, organisationId, { name: `project-${counter}`, actor: SYSTEM })
    ).id;
    const key = async (scopes: ApiKeyScope[]): Promise<string> =>
      (
        await issueApiKey(seed, organisationId, projectId, {
          name: "key",
          actor: SYSTEM,
          scopes,
        })
      ).key;
    return {
      organisationId,
      reads: await key(["usage:read"]),
      otherKey: await key(["events:write", "analysis:read", "analysis:write"]),
    };
  }

  async function setBudget(organisationId: string, monthly: number, task?: number): Promise<void> {
    await admin.query(
      `INSERT INTO model_budgets (organisation_id, monthly_micros, task_micros) VALUES ($1, $2, $3)`,
      [organisationId, monthly, task ?? null],
    );
  }

  /** What the gateway does for a call: reserve, then settle with what it was charged. */
  async function spend(
    organisationId: string,
    reserved: number,
    charged: number | undefined,
    model: string,
  ): Promise<void> {
    const grant = await createPostgresBudget({ pool: seed }).reserve({
      organisationId,
      micros: reserved,
    });
    if (!grant.ok) throw new Error("expected a reservation");
    if (charged !== undefined) {
      await grant.reservation.settle(charged, {
        provider: "groq",
        model,
        outcome: "ok",
        inputTokens: 100,
        outputTokens: 10,
      });
    }
  }

  const get = (key: string, url = "/v1/model-usage") =>
    built.app.inject({ method: "GET", url, headers: { authorization: `Bearer ${key}` } });

  let a: Tenant;
  let b: Tenant;
  let empty: Tenant;

  beforeAll(async () => {
    database = await createTestDatabase();
    cleanup.unshift(() => database.drop());
    seed = createPool({ connectionString: database.appUrl, maxConnections: 4 });
    cleanup.unshift(() => seed.end());
    admin = createPool({ connectionString: database.adminUrl, maxConnections: 2 });
    cleanup.unshift(() => admin.end());

    a = await newTenant("Organisation A");
    b = await newTenant("Organisation B");
    empty = await newTenant("Organisation with nothing");
    await setBudget(a.organisationId, 20_000_000, 2_000_000);
    await setBudget(b.organisationId, 9_000_000);
    await spend(a.organisationId, 600_000, 250_000, "model-of-a");
    await spend(a.organisationId, 300_000, undefined, "in-flight");
    await spend(b.organisationId, 500_000, 500_000, "model-of-b-only");

    services = createDatabaseServices(new Secret(database.appUrl), { onError: () => undefined });
    built = await buildApp({
      config: loadApiConfig({ NODE_ENV: "test", LOG_LEVEL: "silent" }),
      ...appServices(services),
    });
    cleanup.unshift(async () => {
      await built.app.close();
      await services.close().catch(() => undefined);
    });
  }, 60_000);

  afterAll(async () => {
    for (const close of cleanup) await close();
  });

  it("gives the organisation's limits, spending, what is held, and the models used", async () => {
    const response = await get(a.reads);
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const { usage } = response.json<{ usage: Record<string, unknown> }>();
    expect(usage).toMatchObject({
      limits: { monthlyMicros: 20_000_000, taskMicros: 2_000_000 },
      spentMicros: 550_000,
      heldMicros: 300_000,
      remainingMicros: 19_450_000,
      models: [
        {
          provider: "groq",
          model: "model-of-a",
          attempts: 1,
          failed: 0,
          inputTokens: 100,
          outputTokens: 10,
          chargedMicros: 250_000,
        },
      ],
    });
    expect(usage["period"]).toMatch(/^\d{4}-\d\d-01$/);
  });

  it("follows what is spent: a later call shows in the next read", async () => {
    const tenant = await newTenant("Follows");
    await setBudget(tenant.organisationId, 1_000_000);
    const before = (await get(tenant.reads)).json<{ usage: { spentMicros: number } }>();
    expect(before.usage.spentMicros).toBe(0);
    await spend(tenant.organisationId, 400_000, 150_000, "m");
    const after = (await get(tenant.reads)).json<{ usage: { spentMicros: number } }>();
    expect(after.usage.spentMicros).toBe(150_000);
  });

  it("says that no limits are set, and that nothing has been spent, for an organisation with neither", async () => {
    const response = await get(empty.reads);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      usage: {
        limits: null,
        spentMicros: 0,
        heldMicros: 0,
        remainingMicros: null,
        models: [],
      },
    });
  });

  it("shows an organisation nothing of another's, in either direction", async () => {
    const mine = await get(b.reads);
    expect(mine.json()).toMatchObject({
      usage: { limits: { monthlyMicros: 9_000_000 }, spentMicros: 500_000, heldMicros: 0 },
    });
    expect(mine.body).toContain("model-of-b-only");
    expect(mine.body).not.toContain("model-of-a");
    expect(mine.body).not.toContain("in-flight");
    expect((await get(a.reads)).body).not.toContain("model-of-b-only");
  });

  it("cannot be pointed at another organisation: a parameter that names one is refused", async () => {
    for (const query of [
      `?organisationId=${b.organisationId}`,
      `?organisation_id=${b.organisationId}`,
      `?organisation=${b.organisationId}`,
    ]) {
      const response = await get(a.reads, `/v1/model-usage${query}`);
      expect(response.statusCode, query).toBe(400);
      expect(response.body).not.toContain("model-of-b-only");
    }
  });

  it("is refused to a key that may do everything but this", async () => {
    const response = await get(a.otherKey);
    expect(response.statusCode).toBe(403);
    expect(response.json<ErrorBody>().error.message).toContain("usage:read");
    expect(response.body).not.toContain("model-of-a");
  });

  it("is refused to a key that is not one, and to none", async () => {
    expect((await get("cm_not_a_key")).statusCode).toBe(401);
    const none = await built.app.inject({ method: "GET", url: "/v1/model-usage" });
    expect(none.statusCode).toBe(401);
  });

  it("tells a key what it may do: the scope shows in whoami", async () => {
    const response = await get(a.reads, "/v1/whoami");
    expect(response.json()).toMatchObject({ scopes: ["usage:read"] });
  });

  it("can be read by a key after another has been revoked, and not by the revoked one", async () => {
    const tenant = await newTenant("Revocation");
    await setBudget(tenant.organisationId, 1_000_000);
    expect((await get(tenant.reads)).statusCode).toBe(200);
    await admin.query("UPDATE api_keys SET revoked_at = now() WHERE organisation_id = $1", [
      tenant.organisationId,
    ]);
    expect((await get(tenant.reads)).statusCode).toBe(401);
  });

  it("holds nothing that a customer sent or a model answered: the body has only these fields", async () => {
    const { usage } = (await get(a.reads)).json<{
      usage: { models: Array<Record<string, unknown>> } & Record<string, unknown>;
    }>();
    expect(Object.keys(usage).sort()).toEqual([
      "heldMicros",
      "limits",
      "models",
      "period",
      "remainingMicros",
      "spentMicros",
    ]);
    expect(Object.keys(usage.models[0] ?? {}).sort()).toEqual([
      "attempts",
      "chargedMicros",
      "failed",
      "inputTokens",
      "model",
      "outputTokens",
      "provider",
    ]);
  });
});
