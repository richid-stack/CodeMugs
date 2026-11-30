import { randomUUID } from "node:crypto";
import type { BudgetReservation } from "@codemugs/model-gateway";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPostgresBudget } from "./postgres-budget.js";
import { readModelUsage } from "./usage.js";
import { describeDatabase, startHarness, type Harness } from "./test-harness.js";

describeDatabase("reading what an organisation has spent this month", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  }, 60_000);
  afterAll(async () => {
    await h.close();
  });

  const budget = () => createPostgresBudget({ pool: h.app });

  async function thisMonth(): Promise<string> {
    const result = await h.admin.query<{ period: string }>(
      "SELECT date_trunc('month', now() AT TIME ZONE 'UTC')::date::text AS period",
    );
    return result.rows[0]?.period ?? "";
  }

  async function reserve(
    organisationId: string,
    micros: number,
    taskId?: string,
  ): Promise<BudgetReservation> {
    const grant = await budget().reserve({
      organisationId,
      micros,
      ...(taskId === undefined ? {} : { taskId }),
    });
    if (!grant.ok) throw new Error("expected a reservation");
    return grant.reservation;
  }

  const record = (provider: string, model: string, outcome = "ok", input = 100, output = 20) => ({
    provider,
    model,
    outcome,
    inputTokens: input,
    outputTokens: output,
  });

  it("says nothing was spent and nothing is set, for an organisation that has neither", async () => {
    const org = await h.createOrganisation("Nothing");
    expect(await readModelUsage(h.app, org)).toEqual({
      period: await thisMonth(),
      limits: null,
      spentMicros: 0,
      heldMicros: 0,
      remainingMicros: null,
      models: [],
    });
  });

  it("shows the limits, and all of the monthly one as left when nothing has been spent", async () => {
    const org = await h.createOrganisation("Limits");
    await h.setBudget(org, 20_000_000, 2_000_000);
    expect(await readModelUsage(h.app, org)).toMatchObject({
      limits: { monthlyMicros: 20_000_000, taskMicros: 2_000_000 },
      spentMicros: 0,
      remainingMicros: 20_000_000,
    });
    const noTask = await h.createOrganisation("No task limit");
    await h.setBudget(noTask, 5_000_000);
    expect(await readModelUsage(h.app, noTask)).toMatchObject({
      limits: { monthlyMicros: 5_000_000, taskMicros: null },
    });
  });

  it("counts what an attempt has reserved as held, and spent, until it is closed", async () => {
    const org = await h.createOrganisation("Held");
    await h.setBudget(org, 10_000_000);
    await reserve(org, 600_000);
    expect(await readModelUsage(h.app, org)).toMatchObject({
      spentMicros: 600_000,
      heldMicros: 600_000,
      remainingMicros: 9_400_000,
      models: [],
    });
  });

  it("shows what a finished attempt was charged, and no longer holds what it had reserved", async () => {
    const org = await h.createOrganisation("Settled");
    await h.setBudget(org, 10_000_000);
    const reservation = await reserve(org, 600_000);
    await reservation.settle(250_000, record("groq", "model-a"));
    expect(await readModelUsage(h.app, org)).toEqual({
      period: await thisMonth(),
      limits: { monthlyMicros: 10_000_000, taskMicros: null },
      spentMicros: 250_000,
      heldMicros: 0,
      remainingMicros: 9_750_000,
      models: [
        {
          provider: "groq",
          model: "model-a",
          attempts: 1,
          failed: 0,
          inputTokens: 100,
          outputTokens: 20,
          chargedMicros: 250_000,
        },
      ],
    });
  });

  it("charges what an attempt was charged even when it is more than it reserved", async () => {
    const org = await h.createOrganisation("Over");
    await h.setBudget(org, 10_000_000);
    const reservation = await reserve(org, 100_000);
    await reservation.settle(180_000, record("anthropic", "model-b"));
    expect(await readModelUsage(h.app, org)).toMatchObject({
      spentMicros: 180_000,
      heldMicros: 0,
      models: [{ chargedMicros: 180_000 }],
    });
  });

  it("gives back what a released reservation held, and counts no attempt", async () => {
    const org = await h.createOrganisation("Released");
    await h.setBudget(org, 10_000_000);
    const reservation = await reserve(org, 700_000);
    await reservation.release();
    expect(await readModelUsage(h.app, org)).toMatchObject({
      spentMicros: 0,
      heldMicros: 0,
      remainingMicros: 10_000_000,
      models: [],
    });
  });

  it("adds attempts by provider and model, the most charged first, and counts the failures", async () => {
    const org = await h.createOrganisation("Models");
    await h.setBudget(org, 100_000_000);
    const settle = async (
      reserved: number,
      charged: number,
      provider: string,
      model: string,
      outcome = "ok",
    ) => (await reserve(org, reserved)).settle(charged, record(provider, model, outcome, 10, 5));
    await settle(500_000, 100_000, "groq", "small");
    await settle(500_000, 100_000, "groq", "small", "timeout");
    await settle(500_000, 400_000, "anthropic", "large");
    await settle(500_000, 0, "gemini", "flash", "provider_unavailable");
    await settle(500_000, 0, "aaa", "flash");
    const usage = await readModelUsage(h.app, org);
    expect(usage.spentMicros).toBe(600_000);
    expect(usage.models.map((line) => [line.provider, line.model])).toEqual([
      ["anthropic", "large"],
      ["groq", "small"],
      // Nothing charged: by name.
      ["aaa", "flash"],
      ["gemini", "flash"],
    ]);
    expect(usage.models.find((line) => line.provider === "groq")).toEqual({
      provider: "groq",
      model: "small",
      attempts: 2,
      failed: 1,
      inputTokens: 20,
      outputTokens: 10,
      chargedMicros: 200_000,
    });
    expect(usage.models.find((line) => line.provider === "gemini")).toMatchObject({
      attempts: 1,
      failed: 1,
    });
  });

  it("counts an attempt that did not say what it used as using none, and names an unnamed one", async () => {
    const org = await h.createOrganisation("Unsaid");
    await h.setBudget(org, 10_000_000);
    await (await reserve(org, 300_000)).settle(50_000);
    await (
      await reserve(org, 300_000)
    ).settle(60_000, { provider: "groq", model: "m", outcome: "ok" });
    const usage = await readModelUsage(h.app, org);
    expect(usage.models).toEqual([
      {
        provider: "groq",
        model: "m",
        attempts: 1,
        failed: 0,
        inputTokens: 0,
        outputTokens: 0,
        chargedMicros: 60_000,
      },
      {
        provider: "unknown",
        model: "unknown",
        attempts: 1,
        // An attempt that said nothing of how it ended is not counted as one that ended well.
        failed: 1,
        inputTokens: 0,
        outputTokens: 0,
        chargedMicros: 50_000,
      },
    ]);
  });

  it("leaves out an earlier month, and counts nothing of it as spent or held", async () => {
    const org = await h.createOrganisation("Earlier");
    await h.setBudget(org, 10_000_000);
    const old = randomUUID();
    await h.admin.query(
      `INSERT INTO model_ledger_entries
         (organisation_id, id, reservation_id, kind, period, micros)
       VALUES ($1, $2, $3, 'reserve', date_trunc('month', now() AT TIME ZONE 'UTC')::date - interval '1 month', 9000000)`,
      [org, randomUUID(), old],
    );
    expect(await readModelUsage(h.app, org)).toMatchObject({
      spentMicros: 0,
      heldMicros: 0,
      remainingMicros: 10_000_000,
      models: [],
    });
  });

  it("leaves out an attempt that was finished in an earlier month", async () => {
    const org = await h.createOrganisation("Earlier attempt");
    await h.setBudget(org, 10_000_000);
    const old = randomUUID();
    const month = "date_trunc('month', now() AT TIME ZONE 'UTC')::date - interval '1 month'";
    await h.admin.query(
      `INSERT INTO model_ledger_entries
         (organisation_id, id, reservation_id, kind, period, micros)
       VALUES ($1, $2, $3, 'reserve', ${month}, 400000)`,
      [org, randomUUID(), old],
    );
    await h.admin.query(
      `INSERT INTO model_ledger_entries
         (organisation_id, id, reservation_id, kind, period, micros, provider, model, outcome,
          input_tokens, output_tokens)
       VALUES ($1, $2, $3, 'settle', ${month}, -100000, 'groq', 'old-model', 'ok', 10, 5)`,
      [org, randomUUID(), old],
    );
    expect(await readModelUsage(h.app, org)).toMatchObject({ spentMicros: 0, models: [] });
  });

  it("lists models that were charged the same by provider and then by model", async () => {
    const org = await h.createOrganisation("Ties");
    await h.setBudget(org, 10_000_000);
    // Finished in an order that is not the one that is expected back.
    for (const [provider, model] of [
      ["groq", "b-model"],
      ["groq", "a-model"],
      ["gemini", "z-model"],
    ] as const) {
      await (await reserve(org, 100_000)).settle(100_000, record(provider, model));
    }
    const usage = await readModelUsage(h.app, org);
    expect(usage.models.map((line) => `${line.provider}/${line.model}`)).toEqual([
      "gemini/z-model",
      "groq/a-model",
      "groq/b-model",
    ]);
  });

  it("shows nothing as left, and not a negative number, when more is spent than the limit", async () => {
    const org = await h.createOrganisation("Over the limit");
    await h.setBudget(org, 1_000_000);
    await (await reserve(org, 900_000)).settle(900_000, record("groq", "m"));
    // The limit is lowered after the money was spent.
    await h.setBudget(org, 500_000);
    expect(await readModelUsage(h.app, org)).toMatchObject({
      limits: { monthlyMicros: 500_000 },
      spentMicros: 900_000,
      remainingMicros: 0,
    });
  });

  it("refuses an amount that a number cannot hold exactly, and shows no rounded one", async () => {
    const org = await h.createOrganisation("Too big");
    await h.setBudget(org, 10_000_000);
    await h.admin.query(
      `INSERT INTO model_ledger_entries
         (organisation_id, id, reservation_id, kind, period, micros)
       VALUES ($1, $2, $3, 'reserve', date_trunc('month', now() AT TIME ZONE 'UTC')::date,
               9007199254740993::bigint)`,
      [org, randomUUID(), randomUUID()],
    );
    await expect(readModelUsage(h.app, org)).rejects.toThrow(RangeError);
  });

  it("shows nothing of another organisation, whichever is read", async () => {
    const mine = await h.createOrganisation("Mine");
    const theirs = await h.createOrganisation("Theirs");
    await h.setBudget(mine, 1_000_000);
    await h.setBudget(theirs, 9_000_000);
    await (await reserve(theirs, 400_000)).settle(300_000, record("groq", "theirs-model"));
    await reserve(theirs, 200_000);
    expect(await readModelUsage(h.app, mine)).toMatchObject({
      limits: { monthlyMicros: 1_000_000 },
      spentMicros: 0,
      heldMicros: 0,
      models: [],
    });
    expect(await readModelUsage(h.app, theirs)).toMatchObject({
      spentMicros: 500_000,
      heldMicros: 200_000,
      models: [{ model: "theirs-model" }],
    });
  });

  it("agrees with what the budget itself counts as spent", async () => {
    const org = await h.createOrganisation("Agrees");
    await h.setBudget(org, 10_000_000);
    await (await reserve(org, 400_000)).settle(150_000, record("groq", "m"));
    await reserve(org, 250_000);
    const usage = await readModelUsage(h.app, org);
    expect(usage.spentMicros).toBe(await budget().usedMicros(org));
    // What it says is left is what a claim is checked against.
    const fits = await budget().reserve({
      organisationId: org,
      micros: usage.remainingMicros ?? 0,
    });
    expect(fits.ok).toBe(true);
    const over = await budget().reserve({ organisationId: org, micros: 1 });
    expect(over.ok).toBe(false);
    expect((await readModelUsage(h.app, org)).remainingMicros).toBe(0);
  });

  it("does not show a credit: a total below nothing is an error, not a number", async () => {
    const org = await h.createOrganisation("Corrupt");
    await h.setBudget(org, 10_000_000);
    // What the ledger's own rules do not allow and an operator with a superuser could still write:
    // a release with nothing reserved.
    await h.admin.query(
      `INSERT INTO model_ledger_entries
         (organisation_id, id, reservation_id, kind, period, micros)
       VALUES ($1, $2, $3, 'release', date_trunc('month', now() AT TIME ZONE 'UTC')::date, -500000)`,
      [org, randomUUID(), randomUUID()],
    );
    await expect(readModelUsage(h.app, org)).rejects.toThrow(RangeError);
  });

  it("refuses an organisation id that is not one, without saying what it was", async () => {
    await expect(readModelUsage(h.app, "not-an-id")).rejects.toThrow(
      "organisationId must be a UUID",
    );
  });
});
