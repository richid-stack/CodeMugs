import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { requireScope } from "../scopes.js";
import type { UsageService } from "../usage.js";

/**
 * The route that shows what the organisation has spent on model calls this month and what its
 * limits are. Registered inside the authenticated scope, so `request.principal` is always set. The
 * organisation is the credential's and nothing in a request can name another. It needs
 * `usage:read` (ADR 0033, ADR 0048).
 *
 * It describes the whole organisation, not the key's project: a limit belongs to an organisation
 * and so does what has been spent against it. A key that has the scope is one that an operator
 * issued for this on purpose.
 */
export function registerUsageRoutes(
  v1: FastifyInstance,
  { usage }: { usage: UsageService | undefined },
): void {
  const refuse = (
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    code: string,
    message: string,
  ): FastifyReply => reply.code(status).send({ error: { code, message, requestId: request.id } });

  /** `GET /v1/model-usage`: this month, in millionths of a US dollar. */
  v1.get("/model-usage", { onRequest: requireScope("usage:read") }, async (request, reply) => {
    const principal = request.principal;
    if (principal === null) {
      // Unreachable: the authentication hook answers every request that has no principal.
      throw new Error("authenticated route reached without a principal");
    }
    if (usage === undefined) {
      return refuse(request, reply, 503, "usage_unavailable", "Reading usage is not available");
    }
    // The route takes no parameter. One that names an organisation of its own is refused and not
    // ignored, so that the caller is told that it cannot (invariant 1).
    if (Object.keys(request.query as Record<string, unknown>).length > 0) {
      return refuse(
        request,
        reply,
        400,
        "invalid_input",
        "A parameter of the request is not valid",
      );
    }
    return { usage: await usage.read(principal) };
  });
}
