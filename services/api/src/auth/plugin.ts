import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sendProblem } from "../problem.ts";
import type { StoredToken } from "./repository.ts";
import { ROLES, type Role, roleAllows } from "./roles.ts";
import type { TokenService } from "./service.ts";

declare module "fastify" {
  interface FastifyContextConfig {
    /**
     * Least role allowed to call the route. Every route of the authenticated plugin must say it:
     * a route without it fails at start-up. Public routes live in another plugin.
     */
    access?: Role;
  }
  interface FastifyRequest {
    /** The token of the caller, on routes that are not public. */
    token: StoredToken | null;
  }
}

const BEARER = /^Bearer +(\S+)$/i;

function unauthorized(
  request: FastifyRequest,
  reply: FastifyReply,
  detail: string,
  given: boolean,
) {
  // RFC 6750: say which scheme is expected, and whether the token itself was the problem.
  reply.header("www-authenticate", given ? 'Bearer error="invalid_token"' : "Bearer");
  return sendProblem(request, reply, 401, { detail });
}

/**
 * Checks the API token of every request of the plugin it is registered in (v1Routes) against
 * the role its route requires.
 *
 * Deny by default: declaring a route without `config.access` throws, so no endpoint can be added
 * without a permission check. The hook runs on `onRequest`, before the body is read.
 */
export function registerAuth(app: FastifyInstance, tokens: TokenService): void {
  app.decorateRequest("token", null);

  app.addHook("onRoute", (route) => {
    const access = route.config?.access;
    if (access === undefined || !ROLES.includes(access)) {
      throw new Error(
        `${String(route.method)} ${route.url}: config.access must be one of ${ROLES.join(", ")}`,
      );
    }
  });

  app.addHook("onRequest", async (request, reply) => {
    const access = request.routeOptions.config.access;
    // No access means no route matched: the not-found handler answers.
    if (access === undefined) return;

    const header = request.headers.authorization;
    const value = header === undefined ? undefined : BEARER.exec(header)?.[1];
    if (value === undefined) {
      return unauthorized(
        request,
        reply,
        "Send an API token: Authorization: Bearer <token>.",
        false,
      );
    }
    const result = await tokens.verify(value);
    if (!result.ok) {
      request.log.info({ tokenId: result.tokenId, reason: result.reason }, "token refused");
      return unauthorized(request, reply, "The token is unknown, revoked or expired.", true);
    }
    request.token = result.token;
    request.log = request.log.child({ tokenId: result.token.id });
    if (!roleAllows(result.token.role, access)) {
      return sendProblem(request, reply, 403, {
        detail: `This operation needs the ${access} role; the token has the ${result.token.role} role.`,
      });
    }
  });
}
