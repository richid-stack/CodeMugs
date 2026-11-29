# database

**Status:** Partly started · Phase 1 Foundation. The schema, migrations and tenant isolation live in [`packages/storage`](../../packages/storage/README.md). What is still planned here: provisioning, backups, partitioning, retention and deletion policies.

## The role contract

Infrastructure creates the database roles. Migrations do not, and refuse to run if the application role, the dispatcher role or the operator role is missing.

| Role                  | Used by                                                                                                                              | Must be                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `codemugs_app`        | The running application                                                                                                              | `LOGIN`, not a superuser, no `BYPASSRLS`, no `CREATEDB`, no `CREATEROLE`; owns nothing                                                                                                                                                                                                                                                                                                                                                     |
| `codemugs_dispatcher` | Worker processes only (`DISPATCHER_DATABASE_URL`)                                                                                    | The same restrictions as `codemugs_app`. Its grants come from migrations and cover the `jobs` table alone ([ADR 0012](../../docs/architecture/decisions/0012-jobs-and-cross-tenant-claiming.md)). Never given to the API. The worker refuses to start if its connection is not this role, or if the role has any of the powers above or is a member of another role ([ADR 0014](../../docs/architecture/decisions/0014-worker-process.md)) |
| `codemugs_operator`   | A person running [`apps/operator`](../../apps/operator/README.md), from their own machine or a deploy step (`OPERATOR_DATABASE_URL`) | The same restrictions as `codemugs_app`. Its grants come from migrations: it reads and writes the spending limits and adds to the audit log, across tenants, and has nothing else ([ADR 0047](../../docs/architecture/decisions/0047-a-role-and-a-command-for-spending-limits.md)). Never given to the API or a worker. The command refuses to run as any other role, or as one that is a superuser or skips row-level security.           |
| a migration role      | [`pnpm db:migrate`](../../apps/migrate/README.md), run from a deploy step (`MIGRATION_DATABASE_URL`)                                 | Owns the tables and may create them. Used over a direct connection (not a transaction-mode pooler). Never given to the application. The command refuses to run as any of the three restricted roles ([ADR 0015](../../docs/architecture/decisions/0015-migration-command.md))                                                                                                                                                              |

```sql
CREATE ROLE codemugs_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  PASSWORD '<from the secret store>';
CREATE ROLE codemugs_dispatcher LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  PASSWORD '<from the secret store>';
CREATE ROLE codemugs_operator LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  PASSWORD '<from the secret store>';
```

The passwords come from the secret store, one per role, never from code or a file in the repository. See [ADR 0006](../../docs/architecture/decisions/0006-tenant-isolation.md) for why the roles must not own the tables and why `TRUNCATE` is not granted, and [ADR 0009](../../docs/architecture/decisions/0009-data-access-and-migrations.md) for the supported PostgreSQL versions (17 and 18).

Nothing here is provisioned yet: there is no deployment, so no production database exists.
