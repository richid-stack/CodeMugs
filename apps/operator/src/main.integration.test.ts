import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createPool, type Pool } from "@codemugs/storage";
import { adminDatabaseUrl, createTestDatabase, type TestDatabase } from "@codemugs/storage/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * These run the built program as a separate process, the way a person would: with its arguments and
 * its environment and nothing else. They need `pnpm build` first.
 */
const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url));

interface Finished {
  code: number | null;
  stdout: string;
  stderr: string;
}

async function launch(argv: string[], env: Record<string, string>): Promise<Finished> {
  if (!existsSync(entry)) throw new Error("apps/operator/dist/main.js is missing: run pnpm build");
  const child = spawn(process.execPath, [entry, ...argv], {
    env: { NODE_ENV: "test", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const timeout = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const [code] = (await once(child, "exit")) as [number | null];
  clearTimeout(timeout);
  return { code, stdout, stderr };
}

describe("the program, without a database", () => {
  it("prints the usage and exits 2 when it is not given a command", async () => {
    const done = await launch([], {});
    expect(done.code).toBe(2);
    expect(done.stderr).toContain("expected `budget show` or `budget set`");
    expect(done.stderr).toContain("usage:");
    expect(done.stdout).toBe("");
  });

  it("exits 2 for a mistake in the options, before it reads its configuration", async () => {
    const done = await launch(["budget", "set", "--monthly", "5"], {});
    expect(done.code).toBe(2);
    expect(done.stderr).toContain("--organisation is required");
  });

  it("exits 1 and names the variable, not a value, when it has no connection", async () => {
    const done = await launch(["budget", "show"], {});
    expect(done.code).toBe(1);
    expect(done.stderr).toContain("OPERATOR_DATABASE_URL: is required");
  });

  it("does not take the application's connection for its own", async () => {
    const done = await launch(["budget", "show"], {
      DATABASE_URL: "postgres://codemugs_app:an-application-password@127.0.0.1:1/x",
    });
    expect(done.code).toBe(1);
    expect(done.stderr).toContain("OPERATOR_DATABASE_URL: is required");
    expect(done.stderr).not.toContain("an-application-password");
  });

  it("exits 1 without the reason, and without the connection string, when it cannot connect", async () => {
    const done = await launch(["budget", "show"], {
      OPERATOR_DATABASE_URL:
        "postgres://codemugs_operator:a-password-that-must-stay-hidden@127.0.0.1:1/none",
    });
    expect(done.code).toBe(1);
    expect(done.stderr).toContain("database_unreachable");
    expect(done.stderr + done.stdout).not.toContain("a-password-that-must-stay-hidden");
  });
});

const describeDatabase = adminDatabaseUrl() === undefined ? describe.skip : describe;

describeDatabase("the program, with a database", () => {
  const cleanup: Array<() => Promise<void>> = [];
  let database: TestDatabase;
  let admin: Pool;
  const me = randomUUID();

  beforeAll(async () => {
    database = await createTestDatabase();
    cleanup.unshift(() => database.drop());
    admin = createPool({ connectionString: database.adminUrl, maxConnections: 1 });
    cleanup.unshift(() => admin.end());
  }, 60_000);

  afterAll(async () => {
    for (const close of cleanup) await close();
  });

  it("sets a limit and shows it, as the operator role", async () => {
    const org = randomUUID();
    await admin.query("INSERT INTO organisations (id, name) VALUES ($1, 'Org')", [org]);
    const env = { OPERATOR_DATABASE_URL: database.operatorUrl };

    const set = await launch(
      ["budget", "set", "--organisation", org, "--monthly", "12.50", "--task", "1", "--as", me],
      env,
    );
    expect(set).toMatchObject({ code: 0, stderr: "" });
    expect(set.stdout).toBe(
      "set: $12.50 a month, $1.00 a task (it had none)\nrecorded in the audit log\n",
    );

    const shown = await launch(["budget", "show", "--organisation", org], env);
    expect(shown).toMatchObject({ code: 0, stderr: "" });
    expect(shown.stdout).toContain(`${org}  $12.50 a month, $1.00 a task`);
  });

  it("refuses to run as a role with more power, and says nothing of the password", async () => {
    const done = await launch(["budget", "show"], { OPERATOR_DATABASE_URL: database.adminUrl });
    expect(done.code).toBe(1);
    expect(done.stderr).toContain("wrong_role");
    expect(done.stdout).toBe("");
    const password = new URL(database.adminUrl).password;
    expect(password).not.toBe("");
    expect(done.stderr).not.toContain(password);
  });

  it("exits 1 with the code of a failure that the database gives", async () => {
    const done = await launch(
      ["budget", "set", "--organisation", randomUUID(), "--monthly", "1", "--no-task", "--as", me],
      { OPERATOR_DATABASE_URL: database.operatorUrl },
    );
    expect(done.code).toBe(1);
    expect(done.stderr).toBe(
      "organisation_not_found: there is no such organisation, and nothing was changed\n",
    );
  });
});
