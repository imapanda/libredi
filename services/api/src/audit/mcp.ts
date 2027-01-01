import type { FastifyInstance, FastifyRequest } from "fastify";
import { sendProblem } from "../problem.ts";
import { type AuditLog, type AuditOutcome, audit, shortArguments } from "./log.ts";

/** Calls one token may make through the MCP server per minute, each one an audit entry. */
export const MCP_CALLS_PER_MINUTE = 300;

const TOOL = /^[a-z][a-z0-9_]{0,63}$/;

const throughMcp = (request: FastifyRequest) => request.headers["libredi-client"] === "mcp";

function outcomeOf(status: number): AuditOutcome {
  if (status < 400) return "success";
  return status === 401 || status === 403 || status === 429 ? "refused" : "error";
}

/**
 * The environment an entry is recorded under: the one the call named, when the token has it;
 * otherwise the token's own, or none when it has several. A call is refused for an environment the
 * token does not have, and its entry stays with the token: the admins of that environment do not
 * read it. The parameters keep what the call named.
 */
function environmentOf(environments: readonly string[], named: unknown): string | null {
  if (typeof named === "string" && environments.includes(named)) return named;
  return environments.length === 1 ? (environments[0] ?? null) : null;
}

/**
 * The api records every call the MCP server makes for an assistant (`Libredi-Client: mcp`), under
 * the assistant's token: the route, its short parameters, the tool (`Libredi-Mcp-Tool`) and the
 * status. Nobody writes to the audit log directly. The header is informative: a token that sends
 * it only adds entries of its own, at most MCP_CALLS_PER_MINUTE a minute (429 beyond), kept apart
 * from changes so that they never push one out.
 *
 * Registered after the authentication hook: the token is known when these run.
 */
export function registerMcpAudit(scope: FastifyInstance, log: AuditLog): void {
  // A limiter of its own: the plugin's hooks run one limiter per request, the per-address one.
  const limit = scope.createRateLimit({
    max: MCP_CALLS_PER_MINUTE,
    timeWindow: 60_000,
    keyGenerator: (request) => `mcp:${request.token?.id ?? ""}`,
  });
  scope.addHook("onRequest", async (request, reply) => {
    if (!throughMcp(request) || request.token === null) return;
    const result = await limit(request);
    if (result.isAllowed || !result.isExceeded) return;
    reply.header("retry-after", String(result.ttlInSeconds));
    return sendProblem(request, reply, 429, {
      code: "RATE_LIMITED",
      detail: `A token may make ${MCP_CALLS_PER_MINUTE} calls a minute through the MCP server. Retry in ${result.ttlInSeconds} seconds.`,
    });
  });
  scope.addHook("onResponse", async (request, reply) => {
    const route = request.routeOptions.url;
    if (!throughMcp(request) || request.token === null || route === undefined) return;
    // Calls over a limit are not entries: refusing them is what keeps the log from filling up.
    if (reply.statusCode === 429) return;
    const params = shortArguments(request.params);
    const query = shortArguments(request.query);
    const named = params["environment"] ?? query["environment"];
    const tool = request.headers["libredi-mcp-tool"];
    await audit(log, request, {
      action: "mcp.call",
      via: "mcp",
      environment: environmentOf(request.token.environments, named),
      targetType: "route",
      targetId: `${request.method} ${route}`,
      outcome: outcomeOf(reply.statusCode),
      details: {
        tool: typeof tool === "string" && TOOL.test(tool) ? tool : null,
        status: reply.statusCode,
        params,
        query,
      },
    });
  });
}
