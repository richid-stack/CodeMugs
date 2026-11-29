-- 0011: a role for the person who sets spending limits. See ADR 0047 (and 0042).
--
-- Migration 0010 said that an operator writes model_budgets "with the migration login". That
-- cannot work: row-level security is forced on the table and its only policy names the application
-- role, so the owner (the migration role) is refused an insert and sees no rows. The fix is not to
-- weaken the table. It is to give the operator a login of its own that can do this one job, and
-- that is not the owner of anything, so it cannot switch row-level security off.
--
-- codemugs_operator is created by infrastructure, like the other two roles, and the migration
-- command refuses to run without it. It gets exactly this:
--
--   model_budgets  read and insert, and update of the limits and when they changed. No delete: a
--                  limit is changed, not removed. (A missing row means no budget and every call is
--                  refused, so deleting one is not a way to lift a limit, but it is also nothing
--                  an operator needs, and it would lose the row's history.) Across tenants, as an
--                  operator's job is to look after any of them.
--   audit_log      insert only, and only as an operator, so that a change to a limit leaves an
--                  entry that the application cannot edit and the operator cannot edit either (the
--                  table refuses updates and deletes from every role).
--
-- It gets nothing on any other table. The schema guard in @codemugs/storage/testing checks that.
-- Roles are created by infrastructure, not here.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'codemugs_operator') THEN
    RAISE EXCEPTION 'role codemugs_operator must exist before migrating';
  END IF;
END
$$;

CREATE POLICY operator_manages_limits ON model_budgets
  TO codemugs_operator
  USING (true)
  WITH CHECK (true);

GRANT SELECT, INSERT ON model_budgets TO codemugs_operator;
GRANT UPDATE (monthly_micros, task_micros, updated_at) ON model_budgets TO codemugs_operator;

CREATE POLICY operator_appends ON audit_log
  FOR INSERT TO codemugs_operator
  WITH CHECK (actor_type = 'operator');

GRANT INSERT ON audit_log TO codemugs_operator;
