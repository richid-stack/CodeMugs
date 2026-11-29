import type { Pool } from "@codemugs/storage";
import { OPERATOR_ROLE } from "@codemugs/storage";
import type { Command } from "./args.js";
import { setLimits, showLimits, type Limits } from "./limits.js";
import { formatDollars } from "./money.js";

/**
 * Does one command and says what happened, in lines for a person. It returns `ok: false` with a
 * code for everything that goes wrong; the caller turns that into an exit code.
 */
export type RunResult =
  | { readonly ok: true; readonly lines: readonly string[] }
  | { readonly ok: false; readonly code: string; readonly message: string };

const describe = (limits: Limits): string =>
  `${formatDollars(limits.monthlyMicros)} a month, ${
    limits.taskMicros === null
      ? "no limit of its own for a task"
      : `${formatDollars(limits.taskMicros)} a task`
  }`;

/**
 * This tool is for the operator role and for nothing more powerful. A superuser, or any login that
 * skips row-level security, would work too, and that is the reason to refuse it: the changes would be
 * made with a credential that can do anything, and the audit entry would say "operator" for it.
 */
export async function checkLogin(
  pool: Pool,
  expected: string = OPERATOR_ROLE,
): Promise<RunResult | undefined> {
  try {
    const result = await pool.query<{ name: string; rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT current_user::text AS name, rolsuper, rolbypassrls
         FROM pg_catalog.pg_roles WHERE rolname = current_user`,
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("no row");
    if (row.name !== expected || row.rolsuper || row.rolbypassrls) {
      return {
        ok: false,
        code: "wrong_role",
        message: `OPERATOR_DATABASE_URL: must connect as the role ${OPERATOR_ROLE}, with no more power than that`,
      };
    }
    return undefined;
  } catch {
    return {
      ok: false,
      code: "database_unreachable",
      message: "OPERATOR_DATABASE_URL: could not connect and query",
    };
  }
}

export async function run(pool: Pool, command: Command): Promise<RunResult> {
  const refused = await checkLogin(pool);
  if (refused !== undefined) return refused;

  if (command.kind === "show") {
    const shown = await showLimits(pool, command.organisationId);
    if (!shown.ok) return shown;
    if (shown.limits.length === 0) {
      return {
        ok: true,
        lines: [
          command.organisationId === undefined
            ? "no organisation has limits: every model call is refused"
            : "this organisation has no limits: every model call for it is refused",
        ],
      };
    }
    return {
      ok: true,
      lines: shown.limits.map(
        (row) =>
          `${row.organisationId}  ${describe(row)}  (changed ${row.updatedAt.toISOString()})`,
      ),
    };
  }

  const done = await setLimits(pool, command);
  if (!done.ok) return done;
  if (!done.changed) {
    return { ok: true, lines: [`no change: already ${describe(done.current)}`] };
  }
  return {
    ok: true,
    lines: [
      done.previous === null
        ? `set: ${describe(done.current)} (it had none)`
        : `set: ${describe(done.current)} (it was ${describe(done.previous)})`,
      "recorded in the audit log",
    ],
  };
}
