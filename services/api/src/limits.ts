// The type of `createRateLimit`, for whoever compiles this file without app.ts.
import type {} from "@fastify/rate-limit";
import { holdPlace, type Refusal, refusalOf, retakePlace, yieldPlace } from "@libredi/service-kit";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromInside } from "./messages/routes.ts";
import { sendProblem } from "./problem.ts";

declare module "fastify" {
  interface FastifyRequest {
    /** The requests a minute of a service of the deployment, on its route; 0 for anyone else. */
    servicePerMinute: number;
  }
  interface FastifyContextConfig {
    /** The route of a service of the deployment (registerServiceLimit). */
    service?: boolean;
    /**
     * Most milliseconds the route may take to answer once the request is received (body
     * included), instead of the api's default (`ApiLimits.routeTimeoutMs`). Past it the caller
     * gets 503; receiving the request is bounded by `requestTimeoutMs` instead.
     */
    timeoutMs?: number;
    /**
     * The handler reads the body itself, as it comes (`whileReading`): its time counts from the
     * headers, and has that of receiving the request on top.
     */
    readsBody?: boolean;
  }
}

/**
 * Size, rate and time limits of the api (#396). A client that floods, sends slowly or sends too
 * much cannot hold a replica. The reverse proxy has limits of its own ahead of these
 * (`infra/caddy/server.caddy` and `routes.caddy`).
 */
export interface ApiLimits {
  /** Largest body of an ordinary request, in bytes; routes that take files set their own. */
  readonly bodyBytes: number;
  /** Requests of one client address to the authenticated API per minute, failed ones included. */
  readonly requestsPerMinute: number;
  /** Requests of one token per minute, whichever addresses they come from. */
  readonly requestsPerMinutePerToken: number;
  /**
   * Requests a minute of a service of the deployment to its route (`config.service`), by its
   * address and by its token: the files of all the partners. What one partner may send is counted
   * apart, in the database.
   */
  readonly serviceRequestsPerMinute: number;
  /** Receiving the headers of a request. */
  readonly headersTimeoutMs: number;
  /** Receiving the whole request, body included. */
  readonly requestTimeoutMs: number;
  /**
   * How long an idle keep-alive connection stays open. Keep it above the 3 s after which the
   * proxy drops its idle connections to the api, or the proxy can reuse one the api is closing.
   */
  readonly keepAliveTimeoutMs: number;
  /**
   * Answering a request once it is received, on routes without `config.timeoutMs`. Also the
   * longest a PostgreSQL statement of the api may run.
   */
  readonly routeTimeoutMs: number;
  /**
   * Sending a file once its answer starts, which `routeTimeoutMs` does not bound: as long as the
   * proxy lets an answer last (LIBREDI_PROXY_WRITE_TIMEOUT), then the connection is cut.
   */
  readonly downloadTimeoutMs: number;
}

export const DEFAULT_LIMITS: ApiLimits = {
  bodyBytes: 1024 * 1024,
  requestsPerMinute: 1200,
  requestsPerMinutePerToken: 1200,
  serviceRequestsPerMinute: 12_000,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  keepAliveTimeoutMs: 5_000,
  routeTimeoutMs: 30_000,
  downloadTimeoutMs: 180_000,
};

/** The most that a mapping may take as JSON, in bytes, whichever format it is sent in. */
export const MAPPING_VERSION_BYTES = 5 * 1024 * 1024;

/** Routes that run fixtures in the translator, a few seconds each, with retries. */
export const SLOW_ROUTE_TIMEOUT_MS = 120_000;

/** The largest delay of a Node.js timer, and of a timeout of PostgreSQL (a 32-bit integer). */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * How long a transaction of the api may stay idle in PostgreSQL: twice the longest route, since a
 * promotion keeps its transaction open while its fixtures run in the translator.
 */
export function idleInTransactionTimeoutMs(limits: ApiLimits): number {
  return Math.min(MAX_TIMEOUT_MS, 2 * Math.max(limits.routeTimeoutMs, SLOW_ROUTE_TIMEOUT_MS));
}

/** The variables of the environment that override a limit, and the limit each one sets. */
export const LIMIT_VARIABLES = {
  LIBREDI_API_REQUESTS_PER_MINUTE: "requestsPerMinute",
  LIBREDI_API_REQUESTS_PER_MINUTE_PER_TOKEN: "requestsPerMinutePerToken",
  LIBREDI_API_SERVICE_REQUESTS_PER_MINUTE: "serviceRequestsPerMinute",
  LIBREDI_API_HEADERS_TIMEOUT_MS: "headersTimeoutMs",
  LIBREDI_API_REQUEST_TIMEOUT_MS: "requestTimeoutMs",
  LIBREDI_API_KEEP_ALIVE_TIMEOUT_MS: "keepAliveTimeoutMs",
  LIBREDI_API_ROUTE_TIMEOUT_MS: "routeTimeoutMs",
  LIBREDI_API_DOWNLOAD_TIMEOUT_MS: "downloadTimeoutMs",
} as const satisfies Record<string, Exclude<keyof ApiLimits, "bodyBytes">>;

/**
 * The limits, with the defaults replaced by the variables of the environment that are set. An
 * empty variable keeps the default (Compose passes unset ones as empty); anything but a whole
 * number from 1 to MAX_TIMEOUT_MS stops the api at start-up rather than running it without a limit
 * (a larger timer would fire at once).
 */
export function limitsFromEnv(env: NodeJS.ProcessEnv): ApiLimits {
  const limits: Record<keyof ApiLimits, number> = { ...DEFAULT_LIMITS };
  for (const [name, field] of Object.entries(LIMIT_VARIABLES)) {
    const value = env[name];
    if (value === undefined || value === "") continue;
    const parsed = /^[1-9][0-9]*$/.test(value) ? Number(value) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed > MAX_TIMEOUT_MS) {
      throw new Error(`${name} must be a whole number from 1 to ${MAX_TIMEOUT_MS}, got "${value}"`);
    }
    limits[field] = parsed;
  }
  if (limits.headersTimeoutMs > limits.requestTimeoutMs) {
    throw new Error(
      "LIBREDI_API_HEADERS_TIMEOUT_MS must not be greater than LIBREDI_API_REQUEST_TIMEOUT_MS: the headers are part of the request",
    );
  }
  return limits;
}

/** The api's connections to PostgreSQL per replica, by default and at most. */
export const DEFAULT_DATABASE_CONNECTIONS = 10;
export const MAX_DATABASE_CONNECTIONS = 100;

/**
 * The size of the api's pool of PostgreSQL connections (LIBREDI_API_DATABASE_CONNECTIONS): each
 * counts against max_connections with those of the other services (docs/operations.md#connections).
 * Empty keeps the default; anything but a whole number from 1 to 100 stops the api at start-up.
 */
export function databaseConnectionsFromEnv(env: NodeJS.ProcessEnv): number {
  const value = env["LIBREDI_API_DATABASE_CONNECTIONS"];
  if (value === undefined || value === "") return DEFAULT_DATABASE_CONNECTIONS;
  const parsed = /^[1-9][0-9]{0,2}$/.test(value) ? Number(value) : Number.NaN;
  if (!(parsed <= MAX_DATABASE_CONNECTIONS)) {
    throw new Error(
      `LIBREDI_API_DATABASE_CONNECTIONS must be a whole number from 1 to ${MAX_DATABASE_CONNECTIONS}, got "${value}"`,
    );
  }
  return parsed;
}

/**
 * Bounds the time a route takes to answer, from the moment its request is received: an expensive
 * query or a stuck dependency cannot hold a connection longer than that. The caller gets 503 and
 * the connection is closed; the work is not cancelled, so a change may still complete, and the
 * detail says to check before retrying. Registered in the authenticated plugin.
 */
export function registerRouteTimeouts(
  scope: FastifyInstance,
  defaultMs: number,
  requestMs: number,
): void {
  const timers = new WeakMap<FastifyRequest, NodeJS.Timeout>();
  const clear = async (request: FastifyRequest) => {
    clearTimeout(timers.get(request));
    timers.delete(request);
  };
  // preHandler: after authentication and the body, so a slow upload is the request timeout's.
  scope.addHook("preHandler", async (request, reply) => {
    const config = request.routeOptions.config;
    const ms = (config.timeoutMs ?? defaultMs) + (config.readsBody === true ? requestMs : 0);
    const timer = setTimeout(() => timedOut(request, reply, ms), ms);
    timer.unref();
    timers.set(request, timer);
  });
  scope.addHook("onResponse", clear);
  scope.addHook("onRequestAbort", clear);
}

/** A request that had its place back too late, or not at all: refused as at the door. */
export class NoPlace extends Error {
  override readonly name = "NoPlace";
  readonly statusCode = 503;
  readonly expose = true;
  readonly problemCode: string;
  readonly retryAfterSeconds: number;

  constructor(reason: Refusal) {
    const { retryAfterSeconds, code, detail } = refusalOf(reason);
    super(detail);
    this.problemCode = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Runs `read`, which reads the body of a request in a handler (`config.readsBody`): the request has
 * no place meanwhile, and one again after, or a {@link NoPlace} is thrown.
 */
export function whileReading<T>(request: FastifyRequest, read: () => Promise<T>): Promise<T> {
  if (!request.raw.complete) yieldPlace(request.raw);
  return thenWithPlace(request, read);
}

/**
 * Runs `wait`, which waits for other requests to end (the files of the same partner, before this
 * one): without a place either, or the requests that wait would keep out the ones that need not.
 */
export function whileWaiting<T>(request: FastifyRequest, wait: () => Promise<T>): Promise<T> {
  yieldPlace(request.raw, "service");
  return thenWithPlace(request, wait);
}

async function thenWithPlace<T>(request: FastifyRequest, wait: () => Promise<T>): Promise<T> {
  const result = await wait();
  const refusal = await retakePlace(request.raw);
  // For a client that has left, nobody reads the answer: what it says does not matter.
  if (refusal !== undefined) throw new NoPlace(refusal === "left" ? "closing" : refusal);
  return result;
}

/**
 * Makes the place of a request (admission.ts) follow the work done for it. Registered in the
 * authenticated plugin, after the token check.
 *
 * - While the client sends the body, the request has no place: one that sends slowly takes nothing
 *   from the others. It has one again, ahead of the requests that have had none, before its body is
 *   checked and its handler runs.
 * - The place is then kept until the handler has ended, whatever became of the client: one that gave
 *   up, or that a route timeout answered, does not make room for another while the query it asked
 *   for still runs.
 * - Nothing is started for a client that has left.
 */
export function registerPlaces(scope: FastifyInstance): void {
  scope.addHook("preParsing", async (request) => {
    const reads = request.routeOptions.config.readsBody === true;
    if (!reads && !request.raw.complete) yieldPlace(request.raw);
  });
  scope.addHook("preValidation", async (request, reply) => {
    const refusal = await retakePlace(request.raw);
    if (refusal === undefined) return;
    if (refusal === "left") {
      reply.hijack();
      return;
    }
    throw new NoPlace(refusal);
  });
  scope.addHook("onRoute", (route) => {
    const { handler } = route;
    route.handler = function (request, reply) {
      if (request.socket.destroyed) {
        reply.hijack();
        return;
      }
      return holdPlace(request.raw, handler.call(this, request, reply));
    };
  });
}

function timedOut(request: FastifyRequest, reply: FastifyReply, ms: number): void {
  if (reply.sent || reply.raw.headersSent || reply.raw.destroyed) return;
  request.log.warn(
    { route: request.routeOptions.url, method: request.method, timeoutMs: ms },
    "route timed out",
  );
  reply.header("connection", "close");
  sendProblem(request, reply, 503, {
    code: "ROUTE_TIMEOUT",
    detail: `The request took more than ${ms / 1000} seconds. A change it asked for may still complete: check before you retry.`,
  });
}

/**
 * A service of the deployment speaks for every partner, with one address and one token: the limits
 * of one client would be those of all the partners together, and one that sends many files would
 * leave none to the others. On its route (`config.service`), from the private network, it has a
 * limit of its own, which the limits by address and by token read. Registered before them.
 */
export function registerServiceLimit(scope: FastifyInstance, perMinute: number): void {
  scope.decorateRequest("servicePerMinute", 0);
  scope.addHook("onRequest", async (request) => {
    if (request.routeOptions.config.service === true && fromInside(request)) {
      request.servicePerMinute = perMinute;
    }
  });
}

/**
 * Limits the requests of each token, whichever addresses they come from, so that a token used
 * from many places cannot flood the api. Keyed on the token the authentication found, never on a
 * header: a made-up token is refused before it can count. Registered after the authentication.
 */
export function registerTokenRateLimit(scope: FastifyInstance, client: number): void {
  // A limiter of its own: the plugin's hooks run one limiter per request, the per-address one.
  const limit = scope.createRateLimit({
    max: (request) => request.servicePerMinute || client,
    timeWindow: 60_000,
    keyGenerator: (request) => `token:${request.token?.id ?? ""}`,
  });
  scope.addHook("onRequest", async (request, reply) => {
    if (request.token === null) return;
    const result = await limit(request);
    if (result.isAllowed || !result.isExceeded) return;
    const perMinute = request.servicePerMinute || client;
    reply.header("retry-after", String(result.ttlInSeconds));
    return sendProblem(request, reply, 429, {
      code: "RATE_LIMITED",
      detail: `A token may make ${perMinute} requests a minute. Retry in ${result.ttlInSeconds} seconds.`,
    });
  });
}
