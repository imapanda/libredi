import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sendProblem } from "../problem.ts";
import type { StoredToken } from "./repository.ts";
import { ROLES, type Role, roleAllows, type TokenEnvironment } from "./roles.ts";
import type { TokenService } from "./service.ts";

declare module "fastify" {
  interface FastifyContextConfig {
    /**
     * Least role allowed to call the route. Every route of the authenticated plugin must say it:
     * a route without it fails at start-up. Public routes live in another plugin.
     */
    access?: Role;
    /**
     * Environments the route needs besides the one it names, such as production for a promotion
     * from test (#274).
     */
    environments?: readonly TokenEnvironment[];
    /** The route's `environment` is a filter over records, not where it acts (the audit log). */
    anyEnvironment?: boolean;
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
    // The environment of the path or the query, and those the route needs besides (#274): checked
    // here, before the body is read, so that no validation error hides the refusal.
    const config = request.routeOptions.config;
    if (config.anyEnvironment === true) return;
    const needed = new Set<string>(config.environments ?? []);
    for (const part of [request.params, request.query]) {
      const named = environmentIn(part);
      if (named !== undefined) needed.add(named);
    }
    // Fail closed: an environment the token does not list, known or not, is refused.
    const granted: readonly string[] = result.token.environments;
    const missing = [...needed].filter((environment) => !granted.includes(environment));
    if (missing.length > 0) {
      return refuseEnvironment(request, reply, missing, result.token.environments);
    }
  });

  // The environment in the body (an intake by reference) is known after validation only.
  app.addHook("preHandler", async (request, reply) => {
    const token = request.token;
    if (token === null || request.routeOptions.config.anyEnvironment === true) return;
    const named = environmentIn(request.body);
    if (named !== undefined && !(token.environments as readonly string[]).includes(named)) {
      return refuseEnvironment(request, reply, [named], token.environments);
    }
  });
}

/**
 * The environment a part of the request (path, query, body) names, whatever it is. One that is not
 * a text (`environment` given twice in a query) is no environment of any token: refused here, not
 * left to the schema of each route.
 */
function environmentIn(part: unknown): string | undefined {
  if (part === null || typeof part !== "object" || !("environment" in part)) return undefined;
  const value = (part as { environment: unknown }).environment;
  if (value === undefined || typeof value === "string") return value;
  return "an environment that is not one name";
}

function refuseEnvironment(
  request: FastifyRequest,
  reply: FastifyReply,
  missing: readonly string[],
  granted: readonly string[],
) {
  return sendProblem(request, reply, 403, {
    detail: `This operation needs access to ${missing.join(" and ")}; the token has ${granted.join(" and ")} only.`,
  });
}
