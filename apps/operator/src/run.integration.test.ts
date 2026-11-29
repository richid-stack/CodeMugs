import { randomUUID } from "node:crypto";
import { createPool, type Pool } from "@codemugs/storage";
import {
  adminDatabaseUrl,
  createTestDatabase,
  withSetupLock,
  type TestDatabase,
} from "@codemugs/storage/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseArgs, type Command } from "./args.js";
import { checkLogin, run } from "./run.js";

const describeDatabase = adminDatabaseUrl() === undefined ? describe.skip : describe;

function command(...argv: string[]): Command {
  const parsed = parseArgs(argv);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.command;
}

describeDatabase("the operator command, as it runs", () => {
  const cleanup: Array<() => Promise<void>> = [];
  let database: TestDatabase;
  let pools: Record<"operator" | "admin" | "app" | "dispatcher", Pool>;
  const me = randomUUID();

  beforeAll(async () => {
    database = await createTestDatabase();
    cleanup.unshift(() => database.drop());
    const open = (connectionString: string): Pool => {
      const pool = createPool({ connectionString, maxConnections: 2 });
      cleanup.unshift(() => pool.end());
      return pool;
    };
    pools = {
      operator: open(database.operatorUrl),
      admin: open(database.adminUrl),
      app: open(database.appUrl),
      dispatcher: open(database.dispatcherUrl),
    };
  }, 60_000);

  afterAll(async () => {
    for (const close of cleanup) await close();
  });

  async function organisation(): Promise<string> {
    const id = randomUUID();
    await pools.admin.query("INSERT INTO organisations (id, name) VALUES ($1, 'Org')", [id]);
    return id;
  }

  describe("the login", () => {
    it("is accepted when it is the operator role", async () => {
      expect(await checkLogin(pools.operator)).toBeUndefined();
    });

    it.each(["admin", "app", "dispatcher"] as const)(
      "is refused when it is the %s role, whatever that role could do",
      async (which) => {
        expect(await checkLogin(pools[which])).toEqual({
          ok: false,
          code: "wrong_role",
          message:
            "OPERATOR_DATABASE_URL: must connect as the role codemugs_operator, with no more power than that",
        });
      },
    );

    describe("is refused when the role has the right name and too much power", () => {
      // The operator role is shared by every test file, so it is not changed here. A role of
      // another name stands in for it: the check is of the role's attributes, whatever its name.
      const created: string[] = [];
      const opened: Pool[] = [];

      async function login(attributes: string): Promise<{ pool: Pool; name: string }> {
        const name = `cm_op_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        await withSetupLock(async () => {
          await pools.admin.query(`CREATE ROLE ${name} LOGIN PASSWORD 'throwaway' ${attributes}`);
        });
        created.push(name);
        const url = new URL(database.adminUrl);
        url.username = name;
        url.password = "throwaway";
        const pool = createPool({ connectionString: url.toString(), maxConnections: 1 });
        opened.push(pool);
        return { pool, name };
      }

      afterAll(async () => {
        for (const pool of opened) await pool.end();
        await withSetupLock(async () => {
          for (const name of created) await pools.admin.query(`DROP ROLE IF EXISTS ${name}`);
        });
      });

      it("accepts a role with the right name and no power", async () => {
        const plain = await login("NOSUPERUSER NOBYPASSRLS");
        expect(await checkLogin(plain.pool, plain.name)).toBeUndefined();
      });

      it("refuses it for the name alone", async () => {
        const plain = await login("NOSUPERUSER NOBYPASSRLS");
        expect(await checkLogin(plain.pool, "codemugs_operator")).toMatchObject({
          ok: false,
          code: "wrong_role",
        });
      });

      it.each(["SUPERUSER", "BYPASSRLS"])("%s", async (attributes) => {
        const powerful = await login(attributes);
        expect(await checkLogin(powerful.pool, powerful.name)).toMatchObject({
          ok: false,
          code: "wrong_role",
        });
      });
    });

    it("does nothing at all with a login that is refused", async () => {
      const org = await organisation();
      const result = await run(
        pools.admin,
        command("budget", "set", "--organisation", org, "--monthly", "5", "--no-task", "--as", me),
      );
      expect(result).toMatchObject({ ok: false, code: "wrong_role" });
      const rows = await pools.admin.query(
        "SELECT 1 FROM model_budgets WHERE organisation_id = $1",
        [org],
      );
      expect(rows.rowCount).toBe(0);
    });

    it("says that it could not connect, without saying why", async () => {
      const closed = createPool({ connectionString: database.operatorUrl, maxConnections: 1 });
      await closed.end();
      expect(await checkLogin(closed)).toEqual({
        ok: false,
        code: "database_unreachable",
        message: "OPERATOR_DATABASE_URL: could not connect and query",
      });
    });
  });

  describe("set and show", () => {
    it("says what it did, in plain lines", async () => {
      const org = await organisation();
      const set = (monthly: string, task: string[]) =>
        run(
          pools.operator,
          command(
            "budget",
            "set",
            "--organisation",
            org,
            "--monthly",
            monthly,
            ...task,
            "--as",
            me,
          ),
        );

      expect(await set("20", ["--task", "2.50"])).toEqual({
        ok: true,
        lines: ["set: $20.00 a month, $2.50 a task (it had none)", "recorded in the audit log"],
      });
      expect(await set("5", ["--no-task"])).toEqual({
        ok: true,
        lines: [
          "set: $5.00 a month, no limit of its own for a task (it was $20.00 a month, $2.50 a task)",
          "recorded in the audit log",
        ],
      });
      expect(await set("5", ["--no-task"])).toEqual({
        ok: true,
        lines: ["no change: already $5.00 a month, no limit of its own for a task"],
      });

      const shown = await run(pools.operator, command("budget", "show", "--organisation", org));
      if (!shown.ok) throw new Error("expected lines");
      expect(shown.lines).toHaveLength(1);
      expect(shown.lines[0]).toMatch(
        new RegExp(
          `^${org}  \\$5\\.00 a month, no limit of its own for a task  \\(changed \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z\\)$`,
        ),
      );
    });

    it("says plainly that an organisation with no limits is refused every call", async () => {
      const org = await organisation();
      expect(await run(pools.operator, command("budget", "show", "--organisation", org))).toEqual({
        ok: true,
        lines: ["this organisation has no limits: every model call for it is refused"],
      });
    });

    it("lists every organisation that has limits", async () => {
      const a = await organisation();
      const b = await organisation();
      for (const org of [a, b]) {
        await run(
          pools.operator,
          command(
            "budget",
            "set",
            "--organisation",
            org,
            "--monthly",
            "1",
            "--no-task",
            "--as",
            me,
          ),
        );
      }
      const shown = await run(pools.operator, command("budget", "show"));
      if (!shown.ok) throw new Error("expected lines");
      expect(shown.lines.filter((line) => line.startsWith(a) || line.startsWith(b))).toHaveLength(
        2,
      );
    });

    it("fails with the code and sentence of the failure, for an organisation that does not exist", async () => {
      expect(
        await run(
          pools.operator,
          command(
            "budget",
            "set",
            "--organisation",
            randomUUID(),
            "--monthly",
            "1",
            "--no-task",
            "--as",
            me,
          ),
        ),
      ).toEqual({
        ok: false,
        code: "organisation_not_found",
        message: "there is no such organisation, and nothing was changed",
      });
    });
  });
});
