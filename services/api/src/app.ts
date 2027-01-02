import { createServer as createHttpServer } from "node:http";
import rateLimit from "@fastify/rate-limit";
import { openapi } from "@libredi/contracts/openapi";
import {
  errorDetails,
  errorFields,
  nameRoute,
  type ReadinessCheck,
  sharedChecks,
} from "@libredi/service-kit";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyServerOptions,
  type RouteOptions,
} from "fastify";
import { z } from "zod";
import { AlertIncidentService } from "./alerts/incidents.ts";
import { registerAlertRoutes } from "./alerts/routes.ts";
import { AlertSettingsService } from "./alerts/service.ts";
import { type AuditLog, MemoryAuditLog } from "./audit/log.ts";
import { registerMcpAudit } from "./audit/mcp.ts";
import { registerAuditRoutes } from "./audit/routes.ts";
import { registerAuth } from "./auth/plugin.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { registerAuthRoutes } from "./auth/routes.ts";
import { TokenService } from "./auth/service.ts";
import { As2CertificateService } from "./configuration/as2.ts";
import { registerAs2CertificateRoutes } from "./configuration/as2-routes.ts";
import { registerConfigurationRoutes } from "./configuration/routes.ts";
import { registerEndpointSecretRoutes } from "./configuration/secret-routes.ts";
import { EndpointSecretService } from "./configuration/secrets.ts";
import { ConfigurationService } from "./configuration/service.ts";
import { type EndpointTester, UnconfiguredEndpointTester } from "./connectors/endpoint-test.ts";
import { registerEndpointTestRoutes } from "./connectors/routes.ts";
import {
  type ApiLimits,
  DEFAULT_LIMITS,
  registerPlaces,
  registerRouteTimeouts,
  registerTokenRateLimit,
} from "./limits.ts";
import { IntakeService, type ReplayPolicy } from "./messages/intake.ts";
import { registerMessageRoutes } from "./messages/routes.ts";
import { refusePath, registerProblemHandlers, sendProblem } from "./problem.ts";
import { EMPTY_LIBRARY } from "./samples/library.ts";
import { registerSampleRoutes } from "./samples/routes.ts";
import { SampleValidator } from "./samples/validator.ts";
import { Health, Readiness } from "./schemas.ts";
import { registerSpecificationRoutes } from "./specifications/routes.ts";
import { SpecificationService } from "./specifications/service.ts";
import { registerTracing, requestIdOf } from "./tracing.ts";
import { MemoryUsageMeter, type UsageReader } from "./usage/meter.ts";
import { registerUsageRoutes } from "./usage/routes.ts";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "./zod.ts";

export const SERVICE = "api";

/**
 * Set as shutdown begins (service-kit's onShutdown), before the drain: from then on the api
 * refuses new requests with 503 and `Connection: close`, and /readyz says it is not ready, so the
 * proxy moves traffic to other replicas while the requests in flight finish.
 */
export class ShutdownSignal {
  #closing = false;
  get closing(): boolean {
    return this.#closing;
  }
  begin(): void {
    this.#closing = true;
  }
}

/** Routes of the authenticated API, added inside the v1Routes plugin. */
export type RouteRegistration = (scope: FastifyInstance) => void;

export interface AppOptions {
  /**
   * Whether a peer may say the address of its client in X-Forwarded-For: the reverse proxy and the
   * MCP server (LIBREDI_TRUSTED_FORWARDERS, see server.ts). The private networks and this host by
   * default.
   */
  readonly trustForwarder?: (address: string) => boolean;
  /** Dependency checks of /readyz, by name. */
  readonly readiness?: Readonly<Record<string, ReadinessCheck>>;
  /** Pino logger options; false in tests. */
  readonly logger?: FastifyServerOptions["logger"];
  /** The connectors' connection test of endpoints; not configured (503) by default. */
  readonly endpointTester?: EndpointTester;
  /**
   * Validates samples in a worker thread, against the registries and partner overrides of its
   * library; none by default.
   */
  readonly samples?: SampleValidator;
  /** Who changed what; in memory by default. */
  readonly audit?: AuditLog;
  /** Alert settings; in memory by default. */
  readonly alerts?: AlertSettingsService;
  /** The incidents the console lists and acknowledges; none, in memory, by default. */
  readonly incidents?: AlertIncidentService;
  /** Called for each route as it is declared; the contract test lists the routes with it. */
  readonly onRoute?: (route: RouteOptions) => void;
  readonly shutdown?: ShutdownSignal;
  /** API tokens; an empty in-memory store by default. */
  readonly tokens?: TokenService;
  /** Message intake; in memory (archive, duplicates, records) by default. */
  readonly intake?: IntakeService;
  /** Files this replica sends at once (LIBREDI_API_FILES_AT_ONCE, admission.ts). */
  readonly downloadsAtOnce?: number;
  /**
   * Usage counters (#177): read from the database when there is one. In memory by default, fed by
   * the default intake: a caller that gives its own intake gives what reads its usage too.
   */
  readonly usage?: UsageReader;
  /** Partners, endpoints, mappings and flows; in memory by default. */
  readonly configuration?: ConfigurationService;
  /**
   * The sealed secrets of the endpoints (#397); in memory and without a public sealing key by
   * default, so that storing one answers 503.
   */
  readonly endpointSecrets?: EndpointSecretService;
  /** The certificates of the AS2 gateway (#169); in memory and without a sealing key by default. */
  readonly as2Certificates?: As2CertificateService;
  /**
   * A partner's specifications and samples (#143), kept as given behind the roles of their
   * routes; in memory by default.
   */
  readonly specifications?: SpecificationService;
  /** More routes for the v1Routes plugin (tests use it for routes of their own). */
  readonly v1Routes?: RouteRegistration;
  /** Size, rate and time limits; DEFAULT_LIMITS for those not given (#396). */
  readonly limits?: Partial<ApiLimits>;
}

/** The defaults of the api's limits; `limits` overrides them (see limits.ts and server.ts). */
export const LIMITS = DEFAULT_LIMITS;

/** What a replay needs from the configuration: whether the environment is production, and the versions. */
function replayPolicy(configuration: ConfigurationService): ReplayPolicy {
  return {
    isProduction: (environment) => configuration.environment(environment).isProduction,
    version: async (mappingId, version) => {
      const found = await configuration.versionInfo(mappingId, version);
      return found === undefined ? undefined : { mappingId, version, status: found.status };
    },
    flowMappings: async (environment, flowId) =>
      (await configuration.flow(environment, flowId))?.mappings,
    flowsFor: async (message) =>
      (await configuration.flowsFor(message)).map(({ id, name, sourceEndpointId }) => ({
        id,
        name,
        ofEndpoint: message.endpointId !== null && sourceEndpointId === message.endpointId,
      })),
  };
}

/** Builds the api application. The caller decides when it listens (see server.ts). */
export function buildApp(options: AppOptions = {}): FastifyInstance {
  const limits: ApiLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: limits.bodyBytes,
    genReqId: requestIdOf,
    requestIdHeader: false,
    // A path that no route can read: the hooks do not run, so the answer gets here what they add.
    frameworkErrors: (error, request, reply) => {
      reply.header("x-request-id", request.id);
      protect(reply);
      refusePath(error, request, reply);
    },
    // The client address is the one the reverse proxy forwards: only the forwarders of the
    // deployment are believed (by default the private networks and this host), so a client cannot
    // choose the address it is limited by.
    trustProxy:
      options.trustForwarder === undefined
        ? ["loopback", "linklocal", "uniquelocal", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]
        : (address: string) => (options.trustForwarder as (address: string) => boolean)(address),
    serverFactory: (handler) => {
      // Check timeouts every second instead of every 30 s.
      const server = createHttpServer({ connectionsCheckingInterval: 1_000 }, handler);
      server.headersTimeout = limits.headersTimeoutMs;
      server.requestTimeout = limits.requestTimeoutMs;
      server.keepAliveTimeout = limits.keepAliveTimeoutMs;
      return server;
    },
  });
  if (options.onRoute !== undefined) app.addHook("onRoute", options.onRoute);
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerTracing(app);
  // The route of a request in the metrics is its pattern, as declared: never the path a client sends.
  app.addHook("onRequest", async (request) => {
    if (request.routeOptions.url !== undefined) nameRoute(request.raw, request.routeOptions.url);
  });
  registerProblemHandlers(app);
  // No route: said at once. Left to the not-found handler, it would be said once the whole body is
  // received, whoever sends it.
  app.addHook("onRequest", async (request, reply) => {
    if (request.is404) return sendProblem(request, reply, 404);
  });
  // Every answer of the api is data, a partner's file included: nothing in it may run, be read
  // as another type, be framed or be read by another site, whatever proxy is in front.
  app.addHook("onSend", async (_request, reply, payload) => {
    protect(reply);
    return payload;
  });

  const shutdown = options.shutdown ?? new ShutdownSignal();
  // Loaded first, without a global hook: the v1 plugin places it before the token check.
  void app.register(rateLimit, { global: false });
  // Two encapsulated plugins: hooks added in one (authentication, the shutdown refusal) never
  // reach the other, so the public routes need no list of exceptions.
  void app.register(publicRoutes(options.readiness ?? {}, shutdown));
  const tokens = options.tokens ?? new TokenService(new InMemoryTokenRepository());
  const configuration = options.configuration ?? new ConfigurationService();
  const endpointSecrets = options.endpointSecrets ?? new EndpointSecretService({ configuration });
  const as2Certificates = options.as2Certificates ?? new As2CertificateService({ configuration });
  const specifications = options.specifications ?? new SpecificationService({ configuration });
  const alerts = options.alerts ?? new AlertSettingsService();
  const incidents = options.incidents ?? new AlertIncidentService(alerts);
  const audit = options.audit ?? new MemoryAuditLog();
  // The direction of a file comes from the endpoint it came through, in the configuration.
  const meter = new MemoryUsageMeter();
  const usage = options.usage ?? meter;
  const intake = options.intake ?? new IntakeService({ endpoints: configuration, usage: meter });
  app.addHook("onClose", () => configuration.close());
  const samples = options.samples ?? new SampleValidator(EMPTY_LIBRARY);
  app.addHook("onClose", () => samples.close());
  // An environment the instance does not know counts as production: it is refused, not tried.
  const isProduction = (key: string) =>
    configuration.environments().find((known) => known.key === key)?.isProduction !== false;
  void app.register(
    v1Routes(shutdown, tokens, audit, isProduction, limits, (scope) => {
      registerMessageRoutes(
        scope,
        intake,
        replayPolicy(configuration),
        audit,
        limits.downloadTimeoutMs,
        options.downloadsAtOnce,
      );
      registerUsageRoutes(scope, usage);
      registerConfigurationRoutes(scope, configuration, audit);
      registerEndpointSecretRoutes(scope, endpointSecrets, audit);
      registerAs2CertificateRoutes(scope, as2Certificates, audit);
      registerAlertRoutes(scope, alerts, audit, incidents);
      registerAuditRoutes(scope, audit);
      registerSampleRoutes(scope, configuration, samples, audit);
      registerSpecificationRoutes(scope, specifications, audit);
      registerEndpointTestRoutes(
        scope,
        configuration,
        options.endpointTester ?? new UnconfiguredEndpointTester(),
        audit,
      );
      options.v1Routes?.(scope);
    }),
  );
  return app;
}

/** The headers of every answer, whatever it holds. */
function protect(reply: FastifyReply): void {
  reply.header("x-content-type-options", "nosniff");
  reply.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'; sandbox");
  reply.header("cross-origin-resource-policy", "same-origin");
  // Partner data and configuration: kept by no cache, the browser's included, unless a route
  // says otherwise.
  if (!reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
}

/** Liveness, readiness and the contract: no authentication, and served during shutdown. */
function publicRoutes(checks: Readonly<Record<string, ReadinessCheck>>, shutdown: ShutdownSignal) {
  return (scope: FastifyInstance, _options: unknown, done: () => void) => {
    const api = scope.withTypeProvider<ZodTypeProvider>();
    const check = sharedChecks(checks, (name, error) => {
      // The kind of error; its text at debug (#400, ADR 14).
      scope.log.warn({ check: name, ...errorFields(error) }, "readiness check failed");
      scope.log.debug({ check: name, ...errorDetails(error) }, "readiness check failed");
    });

    api.get("/healthz", { schema: { response: { 200: Health } } }, () => ({
      status: "ok" as const,
      service: SERVICE,
    }));

    api.get(
      "/readyz",
      { schema: { response: { 200: Readiness, 503: Readiness } } },
      async (_request, reply) => {
        reply.header("cache-control", "no-store");
        if (shutdown.closing) {
          reply.code(503).header("connection", "close");
          return { status: "not_ready" as const, service: SERVICE, checks: {} };
        }
        const results = await check();
        const ready = Object.values(results).every((result) => result === "ok");
        reply.code(ready ? 200 : 503);
        return {
          status: ready ? ("ready" as const) : ("not_ready" as const),
          service: SERVICE,
          checks: results,
        };
      },
    );

    api.get(
      "/openapi.json",
      { schema: { response: { 200: z.record(z.string(), z.unknown()) } } },
      () => openapi,
    );
    done();
  };
}

/** The API itself: every route needs a token with the role its `config.access` names. */
function v1Routes(
  shutdown: ShutdownSignal,
  tokens: TokenService,
  audit: AuditLog,
  isProduction: (environment: string) => boolean,
  limits: ApiLimits,
  extra: RouteRegistration | undefined,
) {
  return (scope: FastifyInstance, _options: unknown, done: (error?: Error) => void) => {
    scope.addHook("onRequest", async (request, reply) => {
      if (shutdown.closing) {
        reply.header("connection", "close");
        return sendProblem(request, reply, 503, {
          code: "SHUTTING_DOWN",
          detail: "This replica is shutting down. Retry: another one will answer.",
        });
      }
    });
    // Before authentication, so that failed attempts count too.
    scope.addHook(
      "onRequest",
      scope.rateLimit({ max: limits.requestsPerMinute, timeWindow: 60_000 }),
    );
    registerRouteTimeouts(scope, limits.routeTimeoutMs, limits.requestTimeoutMs);
    try {
      registerAuth(scope, tokens);
      // After authentication: only a token that exists counts against its own limit.
      registerTokenRateLimit(scope, limits.requestsPerMinutePerToken);
      registerPlaces(scope);
      registerMcpAudit(scope, audit, isProduction);
      registerAuthRoutes(scope, tokens, audit);
      extra?.(scope);
    } catch (error) {
      // A route refused at declaration (no access rule) fails app.ready() instead of hanging it.
      done(error as Error);
      return;
    }
    done();
  };
}
