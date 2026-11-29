import { randomUUID } from "node:crypto";
import { createPostgresBudget } from "@codemugs/model-budget";
import { createPool, postgresErrorCode, withTenant, type Pool } from "@codemugs/storage";
import { adminDatabaseUrl, createTestDatabase, type TestDatabase } from "@codemugs/storage/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normaliseUuid, setLimits, showLimits } from "./limits.js";

const describeDatabase = adminDatabaseUrl() === undefined ? describe.skip : describe;

interface AuditRow {
  actor_type: string;
  actor_id: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata: Record<string, number | null>;
}

describe("normaliseUuid", () => {
  const id = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

  it("writes an id in lower case, and takes it in capitals", () => {
    expect(normaliseUuid(id)).toBe(id);
    expect(normaliseUuid(id.toUpperCase())).toBe(id);
  });

  it.each([
    ["nothing", ""],
    ["a prefix", `x${id}`],
    ["a suffix", `${id}x`],
    ["a newline after", `${id}\n`],
    ["a space around", ` ${id} `],
    ["braces", `{${id}}`],
    ["no dashes", id.replaceAll("-", "")],
    ["a letter that is not hex", id.replace("a", "g")],
    ["a group too short", id.slice(1)],
    ["a group too long", `${id}0`],
  ])("refuses %s", (_name, text) => {
    expect(normaliseUuid(text)).toBeUndefined();
  });
});

describeDatabase("setting and showing limits, as the operator role", () => {
  const cleanup: Array<() => Promise<void>> = [];
  let database: TestDatabase;
  let operator: Pool;
  let admin: Pool;
  let app: Pool;
  const me = randomUUID();

  beforeAll(async () => {
    database = await createTestDatabase();
    cleanup.unshift(() => database.drop());
    operator = createPool({ connectionString: database.operatorUrl, maxConnections: 4 });
    cleanup.unshift(() => operator.end());
    admin = createPool({ connectionString: database.adminUrl, maxConnections: 2 });
    cleanup.unshift(() => admin.end());
    app = createPool({ connectionString: database.appUrl, maxConnections: 4 });
    cleanup.unshift(() => app.end());
  }, 60_000);

  afterAll(async () => {
    for (const close of cleanup) await close();
  });

  async function organisation(): Promise<string> {
    const id = randomUUID();
    await admin.query("INSERT INTO organisations (id, name) VALUES ($1, 'Org')", [id]);
    return id;
  }

  async function audit(organisationId: string): Promise<AuditRow[]> {
    const result = await admin.query<AuditRow>(
      `SELECT actor_type, actor_id::text, action, target_type, target_id::text, metadata
         FROM audit_log WHERE organisation_id = $1 ORDER BY occurred_at, id`,
      [organisationId],
    );
    return result.rows;
  }

  async function stored(organisationId: string) {
    const result = await admin.query<{ monthly: string; task: string | null; updated: Date }>(
      `SELECT monthly_micros::text AS monthly, task_micros::text AS task, updated_at AS updated
         FROM model_budgets WHERE organisation_id = $1`,
      [organisationId],
    );
    return result.rows[0];
  }

  const set = (organisationId: string, monthlyMicros: number, taskMicros: number | null) =>
    setLimits(operator, { organisationId, monthlyMicros, taskMicros, operatorId: me });

  describe("setLimits", () => {
    it("gives an organisation its first limits, and records who did it and what they were", async () => {
      const org = await organisation();
      expect(await set(org, 20_000_000, 2_000_000)).toEqual({
        ok: true,
        changed: true,
        previous: null,
        current: { monthlyMicros: 20_000_000, taskMicros: 2_000_000 },
      });
      expect(await stored(org)).toMatchObject({ monthly: "20000000", task: "2000000" });
      expect(await audit(org)).toEqual([
        {
          actor_type: "operator",
          actor_id: me,
          action: "model_budget.set",
          target_type: "model_budget",
          target_id: org,
          metadata: {
            monthly_micros: 20_000_000,
            task_micros: 2_000_000,
            previous_monthly_micros: null,
            previous_task_micros: null,
          },
        },
      ]);
    });

    it("changes limits, and the record says what they were before", async () => {
      const org = await organisation();
      await set(org, 20_000_000, 2_000_000);
      const first = await stored(org);
      const result = await set(org, 5_000_000, null);
      expect(result).toEqual({
        ok: true,
        changed: true,
        previous: { monthlyMicros: 20_000_000, taskMicros: 2_000_000 },
        current: { monthlyMicros: 5_000_000, taskMicros: null },
      });
      const now = await stored(org);
      expect(now).toMatchObject({ monthly: "5000000", task: null });
      expect(now?.updated.getTime()).toBeGreaterThan(first?.updated.getTime() ?? Infinity);
      const entries = await audit(org);
      expect(entries).toHaveLength(2);
      expect(entries[1]?.metadata).toEqual({
        monthly_micros: 5_000_000,
        task_micros: null,
        previous_monthly_micros: 20_000_000,
        previous_task_micros: 2_000_000,
      });
    });

    it("counts a change of the task limit alone as a change, in either direction", async () => {
      const org = await organisation();
      await set(org, 10_000_000, null);
      expect(await set(org, 10_000_000, 1_000_000)).toMatchObject({ ok: true, changed: true });
      expect(await set(org, 10_000_000, null)).toMatchObject({ ok: true, changed: true });
      expect(await audit(org)).toHaveLength(3);
    });

    it("writes nothing when the limits are already these", async () => {
      const org = await organisation();
      await set(org, 20_000_000, 2_000_000);
      const before = await stored(org);
      expect(await set(org, 20_000_000, 2_000_000)).toEqual({
        ok: true,
        changed: false,
        previous: { monthlyMicros: 20_000_000, taskMicros: 2_000_000 },
        current: { monthlyMicros: 20_000_000, taskMicros: 2_000_000 },
      });
      expect(await stored(org)).toEqual(before);
      expect(await audit(org)).toHaveLength(1);
    });

    it("can set a limit of nothing, which refuses every call", async () => {
      const org = await organisation();
      expect(await set(org, 0, null)).toMatchObject({ ok: true, changed: true });
      expect(await stored(org)).toMatchObject({ monthly: "0" });
    });

    it("keeps the amounts whole, up to the largest", async () => {
      const org = await organisation();
      const largest = 1_000_000_000 * 1_000_000;
      expect(await set(org, largest, largest)).toMatchObject({ ok: true });
      expect(await stored(org)).toMatchObject({ monthly: String(largest) });
    });

    it("refuses an organisation that does not exist, and leaves nothing behind", async () => {
      const missing = randomUUID();
      const result = await set(missing, 1_000_000, null);
      expect(result).toEqual({
        ok: false,
        code: "organisation_not_found",
        message: "there is no such organisation, and nothing was changed",
      });
      expect(await stored(missing)).toBeUndefined();
      expect(await audit(missing)).toEqual([]);
      // Nothing the database or the caller said is in the failure.
      expect(JSON.stringify(result)).not.toContain(missing);
    });

    it("takes either spelling of an id as the same organisation", async () => {
      const org = await organisation();
      await setLimits(operator, {
        organisationId: org.toUpperCase(),
        monthlyMicros: 1_000_000,
        taskMicros: null,
        operatorId: me.toUpperCase(),
      });
      expect(await stored(org)).toMatchObject({ monthly: "1000000" });
      expect((await audit(org))[0]?.actor_id).toBe(me);
    });

    it("says that the login may not, when it may not, and changes nothing", async () => {
      const org = await organisation();
      // The application role may read limits and may not write them (ADR 0042).
      expect(
        await setLimits(app, {
          organisationId: org,
          monthlyMicros: 1_000_000,
          taskMicros: null,
          operatorId: me,
        }),
      ).toEqual({
        ok: false,
        code: "not_permitted",
        message: "the database refused it: this login may not do that",
      });
      expect(await stored(org)).toBeUndefined();
      expect(await audit(org)).toEqual([]);
    });

    describe("refuses what is not valid before it asks the database anything", () => {
      // A pool that cannot connect: if the database were asked, this would be a database error.
      const nowhere = createPool({
        connectionString: "postgres://nobody:nothing@127.0.0.1:1/none",
        maxConnections: 1,
        connectionTimeoutMs: 500,
        onError: () => undefined,
      });
      afterAll(() => nowhere.end());
      const org = randomUUID();
      const valid = {
        organisationId: org,
        monthlyMicros: 1_000_000,
        taskMicros: null,
        operatorId: me,
      };

      it.each([
        ["an organisation that is not an id", { organisationId: "nope" }],
        ["an operator that is not an id", { operatorId: "nope" }],
        ["a negative monthly limit", { monthlyMicros: -1 }],
        ["a monthly limit that is not whole", { monthlyMicros: 1.5 }],
        ["a monthly limit that is not a number", { monthlyMicros: Number.NaN }],
        ["a monthly limit above the largest", { monthlyMicros: 1_000_000_000_000_001 }],
        ["a monthly limit that cannot be held exactly", { monthlyMicros: 2 ** 53 }],
        ["a negative task limit", { taskMicros: -1 }],
        ["a task limit that is not whole", { taskMicros: 0.5 }],
        ["a task limit above the monthly one", { taskMicros: 1_000_001 }],
      ])("%s", async (_name, change) => {
        const result = await setLimits(nowhere, { ...valid, ...change });
        expect(result).toMatchObject({ ok: false, code: "invalid_input" });
      });

      it("and is a database error, not a crash, when the database cannot be reached", async () => {
        expect(await setLimits(nowhere, valid)).toMatchObject({
          ok: false,
          code: "database_error",
        });
      });
    });

    it("changes nothing when the record cannot be written, so that no change goes unrecorded", async () => {
      const org = await organisation();
      await set(org, 20_000_000, null);
      await admin.query(`
        CREATE FUNCTION refuse_audit() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'the audit log is not taking entries'; END $$;
        CREATE TRIGGER refuse_audit BEFORE INSERT ON audit_log
          FOR EACH ROW EXECUTE FUNCTION refuse_audit();
      `);
      try {
        const result = await set(org, 1_000_000, null);
        expect(result).toMatchObject({ ok: false, code: "database_error" });
        expect(JSON.stringify(result)).not.toContain("taking entries");
        expect(await stored(org)).toMatchObject({ monthly: "20000000" });
      } finally {
        await admin.query("DROP TRIGGER refuse_audit ON audit_log; DROP FUNCTION refuse_audit()");
      }
      // The pool's connection is usable afterwards: the failed transaction was rolled back.
      expect(await set(org, 2_000_000, null)).toMatchObject({ ok: true, changed: true });
    });

    it("keeps two operators who change the same organisation together in a line", async () => {
      const org = await organisation();
      const [a, b] = await Promise.all([
        setLimits(operator, {
          organisationId: org,
          monthlyMicros: 1_000_000,
          taskMicros: null,
          operatorId: randomUUID(),
        }),
        setLimits(operator, {
          organisationId: org,
          monthlyMicros: 2_000_000,
          taskMicros: null,
          operatorId: randomUUID(),
        }),
      ]);
      expect(a).toMatchObject({ ok: true, changed: true });
      expect(b).toMatchObject({ ok: true, changed: true });
      const [first, second] = await audit(org);
      // Whichever came second names the first as what it replaced, and the row is the second's.
      expect(first?.metadata["previous_monthly_micros"]).toBeNull();
      expect(second?.metadata["previous_monthly_micros"]).toBe(first?.metadata["monthly_micros"]);
      expect(await stored(org)).toMatchObject({
        monthly: String(second?.metadata["monthly_micros"]),
      });
    });
  });

  describe("when two operators meet", () => {
    const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    const databaseName = (): string => new URL(database.operatorUrl).pathname.slice(1);

    /** Waits until a session of the operator role is waiting for a lock in this database. */
    async function untilWaitingForLock(): Promise<void> {
      for (let i = 0; i < 250; i += 1) {
        const waiting = await admin.query(
          `SELECT 1 FROM pg_stat_activity
            WHERE datname = $1 AND usename = 'codemugs_operator' AND wait_event_type = 'Lock'`,
          [databaseName()],
        );
        if (waiting.rowCount === 1) return;
        await sleep(20);
      }
      throw new Error("no change is waiting for the lock");
    }

    it("makes the second wait for the first on one organisation, and no one waits for another's", async () => {
      const org = await organisation();
      const other = await organisation();
      const holder = await admin.connect();
      try {
        // Stands in for an operator who is part-way through a change to this organisation: it holds
        // the lock that a change takes, which is named by the organisation.
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          `codemugs:model_budget:${org}`,
        ]);
        const waiting = set(org, 1_000_000, null);
        await untilWaitingForLock();
        // Another organisation is not held up by it.
        expect(await set(other, 1_000_000, null)).toMatchObject({ ok: true, changed: true });
        expect(await stored(org)).toBeUndefined();
        await holder.query("ROLLBACK");
        expect(await waiting).toMatchObject({ ok: true, changed: true });
        expect(await stored(org)).toMatchObject({ monthly: "1000000" });
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
      }
    });

    it("leaves no transaction open when it finds nothing to change, so the next change is not held up", async () => {
      const org = await organisation();
      await set(org, 1_000_000, null);
      expect(await set(org, 1_000_000, null)).toMatchObject({ ok: true, changed: false });
      const open = await admin.query(
        `SELECT 1 FROM pg_stat_activity
          WHERE datname = $1 AND usename = 'codemugs_operator' AND state LIKE 'idle in transaction%'`,
        [databaseName()],
      );
      expect(open.rowCount).toBe(0);
    });
  });

  describe("showLimits", () => {
    it("says nothing for an organisation that has none, and lists those that have", async () => {
      const a = await organisation();
      const b = await organisation();
      const none = await organisation();
      await set(a, 1_000_000, null);
      await set(b, 3_000_000, 500_000);
      expect(await showLimits(operator, none)).toEqual({ ok: true, limits: [] });
      const one = await showLimits(operator, b);
      expect(one).toMatchObject({
        ok: true,
        limits: [{ organisationId: b, monthlyMicros: 3_000_000, taskMicros: 500_000 }],
      });
      const all = await showLimits(operator);
      if (!all.ok) throw new Error("expected a list");
      const ids = all.limits.map((row) => row.organisationId);
      expect(ids).toEqual(expect.arrayContaining([a, b]));
      expect(ids).not.toContain(none);
      expect(ids).toEqual([...ids].sort());
      expect(all.limits.find((row) => row.organisationId === a)).toMatchObject({
        monthlyMicros: 1_000_000,
        taskMicros: null,
      });
      expect(all.limits[0]?.updatedAt).toBeInstanceOf(Date);
    });

    it("takes capitals in an id, and refuses what is not one", async () => {
      const org = await organisation();
      await set(org, 1_000_000, null);
      expect(await showLimits(operator, org.toUpperCase())).toMatchObject({
        ok: true,
        limits: [{ organisationId: org }],
      });
      expect(await showLimits(operator, "nope")).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    });

    it("says that the login may not, when it may not", async () => {
      const dispatcher = createPool({
        connectionString: database.dispatcherUrl,
        maxConnections: 1,
      });
      try {
        expect(await showLimits(dispatcher)).toEqual({
          ok: false,
          code: "not_permitted",
          message: "the database refused it: this login may not do that",
        });
      } finally {
        await dispatcher.end();
      }
    });

    it("is a failure, not a crash, when the database cannot answer", async () => {
      const closed = createPool({ connectionString: database.operatorUrl, maxConnections: 1 });
      await closed.end();
      expect(await showLimits(closed)).toMatchObject({ ok: false, code: "database_error" });
    });
  });

  describe("what the operator role cannot do", () => {
    async function refusedWith(sql: string, values: unknown[] = []): Promise<string | undefined> {
      try {
        await operator.query(sql, values);
      } catch (error) {
        return postgresErrorCode(error);
      }
      return undefined;
    }

    it("cannot delete a limit, change which organisation it belongs to, or empty the table", async () => {
      const org = await organisation();
      await set(org, 1_000_000, null);
      expect(await refusedWith("DELETE FROM model_budgets WHERE organisation_id = $1", [org])).toBe(
        "42501",
      );
      expect(
        await refusedWith(
          "UPDATE model_budgets SET organisation_id = $2 WHERE organisation_id = $1",
          [org, randomUUID()],
        ),
      ).toBe("42501");
      expect(
        await refusedWith(
          "UPDATE model_budgets SET created_at = now() WHERE organisation_id = $1",
          [org],
        ),
      ).toBe("42501");
      expect(await refusedWith("TRUNCATE model_budgets")).toBe("42501");
      expect(await stored(org)).toMatchObject({ monthly: "1000000" });
    });

    it("cannot read, change or remove the audit log, and cannot write an entry as anyone but an operator", async () => {
      const org = await organisation();
      await set(org, 1_000_000, null);
      expect(await refusedWith("SELECT * FROM audit_log")).toBe("42501");
      expect(await refusedWith("UPDATE audit_log SET action = 'a.b'")).toBe("42501");
      expect(await refusedWith("DELETE FROM audit_log")).toBe("42501");
      expect(await refusedWith("TRUNCATE audit_log")).toBe("42501");
      for (const actor of ["system", "user", "api_key"]) {
        expect(
          await refusedWith(
            "INSERT INTO audit_log (organisation_id, actor_type, actor_id, action) VALUES ($1, $2, $3, 'a.b')",
            [org, actor, actor === "system" ? null : randomUUID()],
          ),
        ).toBe("42501");
      }
      expect(await audit(org)).toHaveLength(1);
    });

    it("cannot touch anything else", async () => {
      for (const table of [
        "organisations",
        "projects",
        "api_keys",
        "events",
        "jobs",
        "model_ledger_entries",
        "github_installations",
      ]) {
        expect(await refusedWith(`SELECT 1 FROM ${table}`)).toBe("42501");
      }
      expect(await refusedWith("INSERT INTO organisations (name) VALUES ('x')")).toBe("42501");
    });
  });

  describe("what the application sees of it", () => {
    it("lets an organisation read its own limits and no one else's", async () => {
      const mine = await organisation();
      const theirs = await organisation();
      await set(mine, 7_000_000, 700_000);
      await set(theirs, 9_000_000, null);
      const seen = await withTenant(app, mine, (client) =>
        client.query<{ organisation_id: string; monthly: string }>(
          "SELECT organisation_id::text, monthly_micros::text AS monthly FROM model_budgets",
        ),
      );
      expect(seen.rows).toEqual([{ organisation_id: mine, monthly: "7000000" }]);
    });

    it("is the limit that the gateway's budget enforces, and a change takes effect at once", async () => {
      const org = await organisation();
      const budget = createPostgresBudget({ pool: app });
      expect(await budget.reserve({ organisationId: org, micros: 1 })).toEqual({
        ok: false,
        limit: "organisation",
      });

      await set(org, 1_000_000, 300_000);
      const first = await budget.reserve({ organisationId: org, micros: 600_000 });
      expect(first.ok).toBe(true);
      expect(await budget.reserve({ organisationId: org, micros: 600_000 })).toEqual({
        ok: false,
        limit: "organisation",
      });
      expect(await budget.reserve({ organisationId: org, taskId: "t1", micros: 400_000 })).toEqual({
        ok: false,
        limit: "task",
      });

      await set(org, 2_000_000, null);
      expect((await budget.reserve({ organisationId: org, micros: 600_000 })).ok).toBe(true);
    });
  });
});
