import type { Principal } from "@codemugs/auth";
import { readModelUsage, type ModelUsage } from "@codemugs/model-budget";
import type { Pool } from "@codemugs/storage";

/**
 * What the route that shows spending needs, for the caller named by `principal`. The organisation
 * is the credential's and no argument can change it (invariant 1); what is read is the ledger of
 * model calls, which holds money and the names of providers and models and counts of tokens, and no
 * prompt and no answer (ADR 0048). It throws when it cannot decide, which becomes a generic `500`.
 */
export interface UsageService {
  /** This month's spending and the limits of the key's organisation. */
  read(principal: Principal): Promise<ModelUsage>;
}

export function createUsageService(pool: Pool): UsageService {
  return { read: (principal) => readModelUsage(pool, principal.organisationId) };
}
