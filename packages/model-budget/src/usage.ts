import { withTenant, type Pool } from "@codemugs/storage";

/**
 * What an organisation has spent on model calls this month and what its limits are, for people to
 * read (ADR 0048). It reads the ledger that the budget writes (ADR 0042) in one statement, so that
 * the numbers agree with each other, and it runs as the organisation, under row-level security. It
 * holds money and the names of providers and models and counts of tokens: the ledger has no prompt,
 * no answer and no message of a provider (migration 0010).
 */

export interface ModelUsageLine {
  readonly provider: string;
  readonly model: string;
  /** How many attempts were made and finished: a settled attempt, whatever came of it. */
  readonly attempts: number;
  /** Of those, how many did not end well. */
  readonly failed: number;
  /** What the provider said it used. An attempt that did not say counts none. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Millionths of a US dollar that these attempts were charged. */
  readonly chargedMicros: number;
}

export interface ModelUsage {
  /** The first day of the month (UTC) that this is for, as `YYYY-MM-DD`. */
  readonly period: string;
  /** What the organisation may spend, or `null` if nobody has set it: then every call is refused. */
  readonly limits: {
    readonly monthlyMicros: number;
    readonly taskMicros: number | null;
  } | null;
  /** What this month counts as spent, as a new call is checked against it: charged and held. */
  readonly spentMicros: number;
  /** The part of it that is held for attempts that have not finished, and may come back. */
  readonly heldMicros: number;
  /** What a call may still use this month, which is nothing if the limit is spent; `null` with no limits. */
  readonly remainingMicros: number | null;
  /** The finished attempts of the month, by provider and model: the most charged first. */
  readonly models: readonly ModelUsageLine[];
}

// One statement is one snapshot, and now() is one value for all of it, so a read across the end of a
// month cannot count against two. A reservation is held while it has no closing entry; what a
// finished attempt was charged is what it reserved and what its closing entry added.
const READ = `
  WITH month AS (
    SELECT date_trunc('month', now() AT TIME ZONE 'UTC')::date AS period
  ),
  limits AS (
    SELECT monthly_micros::text AS monthly, task_micros::text AS task
      FROM model_budgets WHERE organisation_id = $1
  ),
  totals AS (
    SELECT coalesce(sum(e.micros), 0)::text AS spent,
           coalesce(sum(e.micros) FILTER (
             WHERE e.kind = 'reserve' AND NOT EXISTS (
               SELECT 1 FROM model_ledger_entries c
                WHERE c.organisation_id = e.organisation_id
                  AND c.reservation_id = e.reservation_id AND c.kind <> 'reserve')
           ), 0)::text AS held
      FROM model_ledger_entries e, month
     WHERE e.organisation_id = $1 AND e.period = month.period
  ),
  models AS (
    SELECT coalesce(s.provider, 'unknown') AS provider,
           coalesce(s.model, 'unknown') AS model,
           count(*)::text AS attempts,
           (count(*) FILTER (WHERE s.outcome IS DISTINCT FROM 'ok'))::text AS failed,
           coalesce(sum(s.input_tokens), 0)::text AS input_tokens,
           coalesce(sum(s.output_tokens), 0)::text AS output_tokens,
           sum(r.micros + s.micros)::text AS charged
      FROM model_ledger_entries s
      JOIN model_ledger_entries r
        ON r.organisation_id = s.organisation_id
       AND r.reservation_id = s.reservation_id AND r.kind = 'reserve',
           month
     WHERE s.organisation_id = $1 AND s.kind = 'settle' AND s.period = month.period
     GROUP BY 1, 2
  )
  SELECT month.period::text AS period,
         (SELECT row_to_json(limits) FROM limits) AS limits,
         totals.spent, totals.held,
         coalesce(
           (SELECT json_agg(m ORDER BY m.charged::bigint DESC, m.provider, m.model) FROM models m),
           '[]'::json
         ) AS models
    FROM month, totals`;

interface Row {
  period: string;
  limits: { monthly: string; task: string | null } | null;
  spent: string;
  held: string;
  models: Array<{
    provider: string;
    model: string;
    attempts: string;
    failed: string;
    input_tokens: string;
    output_tokens: string;
    charged: string;
  }>;
}

/** A sum from the database, which comes as text, as a number that is exact and not negative. */
function exact(value: string): number {
  const amount = BigInt(value);
  if (amount < 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("an amount from the ledger is out of range");
  }
  return Number(amount);
}

/**
 * Reads the month's usage of one organisation, as that organisation. A total that is negative
 * cannot be right (every settle is against a reservation) and is not shown as a credit: it throws,
 * as the budget does when it is asked to spend against one.
 */
export async function readModelUsage(pool: Pool, organisationId: string): Promise<ModelUsage> {
  const result = await withTenant(
    pool,
    organisationId,
    (db) => db.query<Row>(READ, [organisationId]),
    { readOnly: true },
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("the usage read returned no row");

  const spentMicros = exact(row.spent);
  const limits =
    row.limits === null
      ? null
      : {
          monthlyMicros: exact(row.limits.monthly),
          taskMicros: row.limits.task === null ? null : exact(row.limits.task),
        };
  return {
    period: row.period,
    limits,
    spentMicros,
    heldMicros: exact(row.held),
    remainingMicros: limits === null ? null : Math.max(0, limits.monthlyMicros - spentMicros),
    models: row.models.map((line) => ({
      provider: line.provider,
      model: line.model,
      attempts: exact(line.attempts),
      failed: exact(line.failed),
      inputTokens: exact(line.input_tokens),
      outputTokens: exact(line.output_tokens),
      chargedMicros: exact(line.charged),
    })),
  };
}
