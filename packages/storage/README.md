# @codemugs/storage

Tenant-scoped access to the primary PostgreSQL database, and its migrations.

**Status:** Phase 1 · Foundation (started). The database part exists: migrations, a connection pool, tenant-scoped transactions and the first tables (organisations, projects, API keys, the audit log, events, jobs, event aggregates, and the analysis runs, graph nodes and graph edges of the system graph). Object storage and the cache do not exist yet.

Decisions: [ADR 0006](../../docs/architecture/decisions/0006-tenant-isolation.md) (tenant isolation) and [ADR 0009](../../docs/architecture/decisions/0009-data-access-and-migrations.md) (data access, versions, migrations).

## What is here

- `createPool(options)`: a `pg` pool for the **application role** with a statement timeout and an idle-in-transaction timeout by default.
- `withTenant(pool, organisationId, work)`: the way application code reaches the database. It runs `work` in a transaction in which `app.organisation_id` is set, so row-level security shows only that organisation's rows. A pool used without it sees no rows, not all rows.
- `runMigrations(connectionString, directory?, { onApplied? })`: applies the numbered SQL files in `migrations/`. Run it as the **privileged role**, over a direct connection. `onApplied` is called after each migration has committed, so a caller can report progress; an error it throws is ignored. The command that calls it is [`@codemugs/migrate`](../../apps/migrate/README.md).
- `loadMigrations()`: reads and validates the files without touching a database.
- `postgresErrorCode(error)`: the SQLSTATE of a database error, so callers map specific failures without matching message text.
- `@codemugs/storage/testing`: the test harness and schema guard, for **test files only** (a database per test file, the three restricted roles, and a check of every table against the tenancy rules and the dispatcher rules). Other packages with database tests use it. The roles are shared by test files that run in parallel, and two changes to one role at once fail with "tuple concurrently updated", so a test that changes one of them does it inside `withSetupLock`, the same lock that setup takes. Do not take that lock any other way: an advisory lock belongs to one database, so one taken from a connection to a test file's own database excludes nothing.
- Tables so far: `organisations`, `projects`, `api_keys`, `audit_log`, `events`, `jobs`, `event_aggregates`, `analysis_runs`, `graph_nodes`, `graph_edges`, `github_installations`, `repository_connections`, `analysis_requests`, `model_budgets` and `model_ledger_entries`. `api_keys` and `audit_log` are used by [`@codemugs/auth`](../auth/README.md) ([ADR 0010](../../docs/architecture/decisions/0010-api-keys-and-audit-log.md)), `events` by [`@codemugs/ingestion`](../../apps/ingestion/README.md) ([ADR 0011](../../docs/architecture/decisions/0011-event-ingestion.md)), `jobs` by [`@codemugs/jobs`](../jobs/README.md) ([ADR 0012](../../docs/architecture/decisions/0012-jobs-and-cross-tenant-claiming.md)), and `event_aggregates` by the handler in [`@codemugs/ingestion`](../../apps/ingestion/README.md) ([ADR 0013](../../docs/architecture/decisions/0013-event-processing.md)). `analysis_runs`, `graph_nodes` and `graph_edges` are used by [`@codemugs/system-graph`](../../core/system-graph/README.md) ([ADR 0026](../../docs/architecture/decisions/0026-system-graph-storage.md)); the application can insert and read them and cannot update or delete. `github_installations`, `repository_connections` and `analysis_requests` are used by [`@codemugs/repository-analysis`](../../core/repository-analysis/README.md) ([ADR 0031](../../docs/architecture/decisions/0031-connecting-a-repository-and-asking-for-an-analysis.md)): the application can only read `github_installations` (an operator says which installation is whose organisation's) and can insert and read the other two. `model_budgets` and `model_ledger_entries` are used by [`@codemugs/model-budget`](../model-budget/README.md) ([ADR 0042](../../docs/architecture/decisions/0042-a-budget-ledger-in-postgresql.md)): the application can only read `model_budgets` (an operator sets an organisation's limits, so a tenant cannot raise its own) and can insert and read `model_ledger_entries`, which is append-only.

```ts
const pool = createPool({ connectionString: applicationDatabaseUrl });
const projects = await withTenant(pool, organisationId, async (db) => {
  const result = await db.query<{ id: string; name: string }>("SELECT id, name FROM projects");
  return result.rows;
});
```

`organisationId` must come from the authenticated credential, never from a request body, query string or event payload (repository invariant 1).

## Adding a table

1. Add a new numbered file to `migrations/`. Do not edit an applied one: the runner rejects a changed file. Do not put `BEGIN` or `COMMIT` in it.
2. Give a tenant-owned table a non-null `organisation_id`, `ENABLE` and `FORCE ROW LEVEL SECURITY`, a policy `TO codemugs_app` that uses `nullif(current_setting('app.organisation_id', true), '')::uuid` for both `USING` and `WITH CHECK`, and grants that exclude `TRUNCATE`. Include `organisation_id` in every unique constraint, and in both sides of every foreign key to another tenant table (reference `(organisation_id, id)`). An audit-style table the application must not change grants `SELECT` and `INSERT` only.
3. Run the tests. The schema guard fails if any of that is missing, and the cross-tenant tests are where you add the new table's cases.

## The second role

`codemugs_dispatcher` is held only by worker processes and exists so a worker can find the next job in any tenant ([ADR 0012](../../docs/architecture/decisions/0012-jobs-and-cross-tenant-claiming.md)). It can read `jobs` and move a job from queued or running to running or dead, and it has no privilege on any other table. Its two policies on `jobs` are the only ones that do not depend on a tenant. **Do not grant it anything else, and do not add a column to `jobs` without deciding it in ADR 0012 first:** the schema guard fails on both. It is created by infrastructure like `codemugs_app` ([`infrastructure/database`](../../infrastructure/database/README.md)), and migration 0004 refuses to run without it.

`codemugs_operator` is held only by a person running the operator command ([`apps/operator`](../../apps/operator/README.md), [ADR 0047](../../docs/architecture/decisions/0047-a-role-and-a-command-for-spending-limits.md)). It reads and writes `model_budgets` (it inserts and updates the limits, and never deletes) and inserts into `audit_log` as an operator, across tenants, and has no privilege on any other table. Its policies on those two tables are the only others that do not depend on a tenant. **Do not grant it anything else:** the schema guard fails on that too. It is created by infrastructure like the other two, and migration 0011 refuses to run without it.

## Running the tests

The unit tests need nothing. The database tests need a PostgreSQL server you can use as a superuser, and are skipped when none is configured:

```bash
pnpm infra:up   # local Postgres; the dev superuser is "codemugs" (see infrastructure/docker/compose.dev.yml)
export CODEMUGS_TEST_DATABASE_URL=postgres://codemugs:codemugs_dev_only@127.0.0.1:5432/codemugs
pnpm --filter @codemugs/storage test
```

Each test file creates its own database and the restricted `codemugs_app`, `codemugs_dispatcher` and `codemugs_operator` roles, and drops the database afterwards. Set `REQUIRE_DATABASE_TESTS=true` (CI does) to make a missing database a failure instead of a skip.

## Limits

Row-level security stops forgotten filters and leaks between requests. It does not stop code that can run its own SQL as the application role from choosing another tenant; a test documents this. Query overhead and behaviour behind an external pooler have not been measured. See ADR 0006.
