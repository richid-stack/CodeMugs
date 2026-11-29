import { postgresErrorCode, type Pool } from "@codemugs/storage";
import { MAX_MICROS } from "./money.js";

/**
 * What an organisation may spend on model calls (ADR 0042, ADR 0047), read and changed as the
 * operator role. A failure is a short code with a fixed sentence: nothing that was given and
 * nothing that the database said is in it (invariant 6), because a data error can repeat the value
 * it rejected.
 */

export interface Limits {
  /** Millionths of a US dollar a month, in UTC months. */
  readonly monthlyMicros: number;
  /** Millionths of a US dollar for one task, or `null` for no limit of its own. */
  readonly taskMicros: number | null;
}

export interface StoredLimits extends Limits {
  readonly organisationId: string;
  readonly updatedAt: Date;
}

export type LimitsFailureCode =
  "invalid_input" | "organisation_not_found" | "not_permitted" | "database_error";

export type LimitsFailure = {
  readonly ok: false;
  readonly code: LimitsFailureCode;
  message: string;
};

const MESSAGES: Readonly<Record<LimitsFailureCode, string>> = {
  invalid_input: "an organisation, operator or amount is not valid",
  organisation_not_found: "there is no such organisation, and nothing was changed",
  not_permitted: "the database refused it: this login may not do that",
  database_error: "the database could not do it, and nothing was changed",
};

function failure(code: LimitsFailureCode): LimitsFailure {
  return { ok: false, code, message: MESSAGES[code] };
}

// A UUID in the spelling PostgreSQL prints, which is lower case. Two spellings of one organisation
// must not be two organisations, in the lock or in the audit log.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The lower-case spelling of a UUID, or `undefined` if it is not one. */
export function normaliseUuid(text: string): string | undefined {
  const lower = text.toLowerCase();
  return UUID.test(lower) ? lower : undefined;
}

// The largest amount is far below what a number holds exactly, so a whole number within it is
// exact.
const isAmount = (value: number): boolean =>
  Number.isInteger(value) && value >= 0 && value <= MAX_MICROS;

interface Row {
  organisation_id: string;
  monthly: string;
  task: string | null;
  updated_at: Date;
}

const toStored = (row: Row): StoredLimits => ({
  organisationId: row.organisation_id,
  monthlyMicros: Number(row.monthly),
  taskMicros: row.task === null ? null : Number(row.task),
  updatedAt: row.updated_at,
});

export type ShowResult =
  { readonly ok: true; readonly limits: readonly StoredLimits[] } | LimitsFailure;

/** The limits of one organisation, or of every organisation that has any. */
export async function showLimits(pool: Pool, organisationId?: string): Promise<ShowResult> {
  const wanted = organisationId === undefined ? undefined : normaliseUuid(organisationId);
  if (organisationId !== undefined && wanted === undefined) return failure("invalid_input");
  try {
    const result = await pool.query<Row>(
      `SELECT organisation_id::text, monthly_micros::text AS monthly, task_micros::text AS task,
              updated_at
         FROM model_budgets
        WHERE $1::uuid IS NULL OR organisation_id = $1::uuid
        ORDER BY organisation_id`,
      [wanted ?? null],
    );
    return { ok: true, limits: result.rows.map(toStored) };
  } catch (error) {
    return failure(postgresErrorCode(error) === "42501" ? "not_permitted" : "database_error");
  }
}

export interface SetLimitsRequest extends Limits {
  readonly organisationId: string;
  /** Who is making the change, as the audit log will say. A label the operator gives, not proof. */
  readonly operatorId: string;
}

export type SetResult =
  | {
      readonly ok: true;
      /** False when the limits were already these, in which case nothing was written. */
      readonly changed: boolean;
      /** What they were, or `null` if the organisation had none. */
      readonly previous: Limits | null;
      readonly current: Limits;
    }
  | LimitsFailure;

// One at a time for an organisation, as the ledger does (ADR 0042): the limits are read and then
// written, and two operators who did that together could each report the other's change as the one
// they replaced. The lock is held to the end of the transaction and needs no privilege.
const LOCK = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

/**
 * Sets the limits of an organisation, and writes the audit entry for it in the same transaction:
 * there is no change without a record of it, and no record of a change that did not happen. Setting
 * the limits it already has changes nothing and writes nothing.
 *
 * A task limit above the monthly one can never be reached, which is nearly always a slip of a zero,
 * so it is refused. Amounts are whole millionths of a dollar.
 */
export async function setLimits(pool: Pool, request: SetLimitsRequest): Promise<SetResult> {
  const organisationId = normaliseUuid(request.organisationId);
  const operatorId = normaliseUuid(request.operatorId);
  const { monthlyMicros, taskMicros } = request;
  if (
    organisationId === undefined ||
    operatorId === undefined ||
    !isAmount(monthlyMicros) ||
    (taskMicros !== null && (!isAmount(taskMicros) || taskMicros > monthlyMicros))
  ) {
    return failure("invalid_input");
  }

  let client;
  try {
    client = await pool.connect();
  } catch {
    return failure("database_error");
  }
  try {
    await client.query("BEGIN");
    await client.query(LOCK, [`codemugs:model_budget:${organisationId}`]);
    const before = await client.query<Row>(
      `SELECT organisation_id::text, monthly_micros::text AS monthly, task_micros::text AS task,
              updated_at
         FROM model_budgets WHERE organisation_id = $1`,
      [organisationId],
    );
    const stored = before.rows[0];
    const previous: Limits | null =
      stored === undefined
        ? null
        : {
            monthlyMicros: Number(stored.monthly),
            taskMicros: stored.task === null ? null : Number(stored.task),
          };
    const current: Limits = { monthlyMicros, taskMicros };

    if (
      previous !== null &&
      previous.monthlyMicros === monthlyMicros &&
      previous.taskMicros === taskMicros
    ) {
      await client.query("ROLLBACK");
      return { ok: true, changed: false, previous, current };
    }

    await client.query(
      `INSERT INTO model_budgets (organisation_id, monthly_micros, task_micros)
       VALUES ($1, $2, $3)
       ON CONFLICT (organisation_id) DO UPDATE
          SET monthly_micros = EXCLUDED.monthly_micros,
              task_micros = EXCLUDED.task_micros,
              updated_at = now()`,
      [organisationId, monthlyMicros, taskMicros],
    );
    // Small and flat, and amounts only: nothing here is a secret or personal (invariant 3).
    await client.query(
      `INSERT INTO audit_log
         (organisation_id, actor_type, actor_id, action, target_type, target_id, metadata)
       VALUES ($1, 'operator', $2, 'model_budget.set', 'model_budget', $1, $3::jsonb)`,
      [
        organisationId,
        operatorId,
        JSON.stringify({
          monthly_micros: monthlyMicros,
          task_micros: taskMicros,
          previous_monthly_micros: previous?.monthlyMicros ?? null,
          previous_task_micros: previous?.taskMicros ?? null,
        }),
      ],
    );
    await client.query("COMMIT");
    return { ok: true, changed: true, previous, current };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    const code = postgresErrorCode(error);
    if (code === "23503") return failure("organisation_not_found");
    if (code === "42501") return failure("not_permitted");
    return failure("database_error");
  } finally {
    client.release();
  }
}
