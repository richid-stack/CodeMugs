# @codemugs/operator

The command a person uses to set and look at **spending limits** for model calls. It does one thing and exits. It is not part of the API and runs nowhere unless a person runs it.

**Status:** Phase 1 · Foundation, step 8 (model gateway). It works against a real PostgreSQL and is tested as a separate process. It has not been used on a deployment, because none exists. Decision: [ADR 0047](../../docs/architecture/decisions/0047-a-role-and-a-command-for-spending-limits.md).

An organisation with no limits is refused every model call, so **a new organisation cannot use the gateway until someone runs `budget set` for it.** Who sets the limits and what the defaults are is still the owner's decision (open question 10).

## Use

```bash
export OPERATOR_DATABASE_URL=postgres://codemugs_operator:<password>@<host>/codemugs

pnpm operator budget show                       # every organisation that has limits
pnpm operator budget show --organisation <id>   # one

pnpm operator budget set --organisation <id> --monthly 20 --task 2 --as <your id>
pnpm operator budget set --organisation <id> --monthly 20 --no-task --as <your id>
```

- Amounts are dollars as text: `20`, `20.50`, up to six decimals. No sign, no `1e3`, no `1,000`, no `$`, and no more than a billion dollars. Nothing goes through a float.
- **The monthly limit** is for a calendar month in UTC. **The task limit** is for one task, over all months; `--no-task` says there is none. One of `--task` and `--no-task` is required, so that leaving it out cannot remove a limit by accident. A task limit above the monthly one is refused, because it could never apply.
- `--as` is an id that says who is making the change. It goes into the audit log. It is a label you give, not proof: the credential is the database login (see below).
- A change is taken at the next model call. Setting what is already set writes nothing and says "no change".
- Exit codes: `0` done, `1` it could not (the code and a fixed sentence go to standard error), `2` the options were wrong (the usage goes to standard error).

## What it writes

For each change, in one transaction: the limits in `model_budgets`, and an entry `model_budget.set` in `audit_log` with the organisation, the id given with `--as`, and the amounts (and the amounts they replace). If the entry cannot be written, the limits are not changed.

## The login

It reads `OPERATOR_DATABASE_URL` and nothing else; it does not fall back to the application's or any other connection. That login must be the role `codemugs_operator` ([`infrastructure/database`](../../infrastructure/database/README.md)), which can read and write the limits and add to the audit log across tenants and can do nothing else. The command checks this before it does anything and **refuses** any other role, and any role that is a superuser or skips row-level security, so a more powerful login cannot be used for this by mistake. It prints no connection string, no stack and nothing that the database said.

The login is shared by everyone who has it, so **the audit log cannot show which person made a change** (ADR 0047, decision 6).

## Not built

Showing what has been spent (the command shows limits; what is spent is read through the API with a `usage:read` key, ADR 0048), defaults for a new organisation, a person-level identity for operators, removing a limit, and a command for binding a GitHub installation to an organisation (which has the same need for this role, ADR 0047 decision 8).

## Tests

`CODEMUGS_TEST_DATABASE_URL=… pnpm --filter @codemugs/operator test` (the database tests are skipped without one; CI requires one). The process-level tests run the built program, so they need `pnpm build` first.
