import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sendProblem } from "../problem.ts";
import { type AuditLog, type AuditOutcome, audit, shortArguments } from "./log.ts";

/** Calls one token may make through the MCP server per minute, each one an audit entry. */
export const MCP_CALLS_PER_MINUTE = 300;

declare module "fastify" {
  interface FastifyContextConfig {
    /** A route that changes nothing although its method is not GET (the check of a promotion). */
    changesNothing?: boolean;
    /**
     * A route that changes something and that an assistant may call (ADR 8), as a tool of the MCP
     * server does. Without it, an assistant is refused: the route is a person's.
     */
    assistant?: boolean;
  }
}

const TOOL = /^[a-z][a-z0-9_]{0,63}$/;

const throughMcp = (request: FastifyRequest) => request.headers["libredi-client"] === "mcp";

/**
 * Whether a call is one an assistant is counted and recorded for. A token that asks who it is reads
 * nothing of the instance: the MCP server asks it for each request it gets, before the tool calls.
 */
const counted = (request: FastifyRequest) =>
  byAssistant(request) && (throughMcp(request) || request.routeOptions.url !== "/auth/me");

/** A call of an assistant: of the MCP server, or of a token made for an assistant, whatever calls. */
export const byAssistant = (request: FastifyRequest): boolean =>
  request.token !== null && (request.token.assistant || throughMcp(request));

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

/** The methods that change nothing. */
const READS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

/** The environment a part of a request (path, query, body) names, as the routes name it. */
function namedIn(part: unknown): string[] {
  const named = (part as { environment?: unknown } | null | undefined)?.environment;
  return typeof named === "string" ? [named] : [];
}

/** Whether a call only reads: by its method, or a route that says it changes nothing. */
const readsOnly = (request: FastifyRequest) =>
  READS.has(request.method) || request.routeOptions.config.changesNothing === true;

/**
 * What an assistant does (ADR 8): the calls of the MCP server, which says so in a header
 * (`Libredi-Client: mcp`), and every call of a token made for an assistant, whatever program makes it.
 * With another token the header is informative: a caller that leaves it out has the token's rights.
 *
 * Each call is recorded, under the token: the route, its short parameters, the tool
 * (`Libredi-Mcp-Tool`) and the status. Nobody writes to the audit log directly. A token adds entries
 * of its own only, at most MCP_CALLS_PER_MINUTE a minute (429 beyond), kept apart from changes so that
 * they never push one out.
 *
 * An assistant is refused (403), whatever the role of its token, and the refusal is recorded like
 * the others:
 *
 * - what is a person's: a call that is not a read, of a route that does not say an assistant may
 *   call it (`config.assistant`), so that a new route is closed to it until somebody decides;
 * - what would change production: a call that is not a read and acts on a production environment,
 *   one that its path, its query or its body names, or that its route changes besides (a promotion
 *   from test).
 *
 * Here rather than in each tool: no tool can forget it. Registered after the authentication hook: the
 * token is known when these run.
 */
export function registerMcpAudit(
  scope: FastifyInstance,
  log: AuditLog,
  isProduction: (environment: string) => boolean,
): void {
  // A limiter of its own: the plugin's hooks run one limiter per request, the per-address one.
  const limit = scope.createRateLimit({
    max: MCP_CALLS_PER_MINUTE,
    timeWindow: 60_000,
    keyGenerator: (request) => `mcp:${request.token?.id ?? ""}`,
  });
  scope.addHook("onRequest", async (request, reply) => {
    if (!counted(request)) return;
    const result = await limit(request);
    if (result.isAllowed || !result.isExceeded) return;
    reply.header("retry-after", String(result.ttlInSeconds));
    return sendProblem(request, reply, 429, {
      code: "RATE_LIMITED",
      detail: `A token may make ${MCP_CALLS_PER_MINUTE} calls a minute for an assistant. Retry in ${result.ttlInSeconds} seconds.`,
    });
  });
  const refuseProduction = (
    request: FastifyRequest,
    reply: FastifyReply,
    environments: readonly string[],
  ) => {
    if (!byAssistant(request) || readsOnly(request)) return;
    const production = environments.find(isProduction);
    if (production === undefined) return;
    return sendProblem(request, reply, 403, {
      detail: `An assistant changes nothing in production: a person does it, in the console or through the api. Work in a test environment instead of ${production}.`,
    });
  };
  // What ADR 8 leaves to a person, in test too: promotions, tokens, secrets.
  scope.addHook("onRequest", async (request, reply) => {
    if (!byAssistant(request) || readsOnly(request)) return;
    if (request.routeOptions.config.assistant === true) return;
    return sendProblem(request, reply, 403, {
      detail:
        "This is a person's to do, in the console or with a token of their own: an assistant promotes nothing, and manages no token and no secret.",
    });
  });
  // Before the body is read, for what the route, the path and the query say.
  scope.addHook("onRequest", async (request, reply) =>
    refuseProduction(request, reply, [
      ...namedIn(request.params),
      ...namedIn(request.query),
      ...(request.routeOptions.config.environments ?? []),
    ]),
  );
  scope.addHook("preHandler", async (request, reply) =>
    refuseProduction(request, reply, namedIn(request.body)),
  );
  scope.addHook("onResponse", async (request, reply) => {
    const route = request.routeOptions.url;
    if (request.token === null || !counted(request) || route === undefined) return;
    // Calls over a limit are not entries: refusing them is what keeps the log from filling up.
    if (reply.statusCode === 429) return;
    const params = shortArguments(request.params);
    const query = shortArguments(request.query);
    const named = params["environment"] ?? query["environment"];
    const tool = request.headers["libredi-mcp-tool"];
    await audit(log, request, {
      action: "mcp.call",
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
