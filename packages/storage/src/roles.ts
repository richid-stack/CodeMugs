/**
 * The database roles the system uses besides the migration role. Infrastructure creates them and
 * migrations refuse to run without them (ADR 0009, ADR 0012, ADR 0047). None is a superuser, and
 * none bypasses row-level security.
 */

/** The restricted runtime role: the API, and the transactions a worker runs jobs in. */
export const APP_ROLE = "codemugs_app";

/**
 * The role worker processes use to find the next job in any tenant (ADR 0012). It can see the
 * jobs table and nothing else. The API never holds it.
 */
export const DISPATCHER_ROLE = "codemugs_dispatcher";

/**
 * The role a person uses to set a tenant's limits (ADR 0047). It may write the spending limits and
 * add an entry to the audit log, across tenants, and can do nothing else. No process runs as it:
 * the operator command does, started by a person. The API and the workers never hold it.
 */
export const OPERATOR_ROLE = "codemugs_operator";
