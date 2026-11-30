import { createServer as createHttpServer } from "node:http";
import { openapi } from "@libredi/contracts/openapi";
import Fastify, {
  type FastifyInstance,
  type FastifyServerOptions,
  type RouteOptions,
} from "fastify";
import { z } from "zod";
import { registerAuth } from "./auth/plugin.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { registerAuthRoutes } from "./auth/routes.ts";
import { TokenService } from "./auth/service.ts";
import { IntakeService } from "./messages/intake.ts";
import { registerMessageRoutes } from "./messages/routes.ts";
import { registerProblemHandlers } from "./problem.ts";
import { type ReadinessCheck, runChecks } from "./readiness.ts";
import { Health, Readiness } from "./schemas.ts";
import { registerTracing, requestIdOf } from "./tracing.ts";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "./zod.ts";

export const SERVICE = "api";

export interface AppOptions {
  /** Dependency checks of /readyz, by name. */
  readonly readiness?: Readonly<Record<string, ReadinessCheck>>;
  /** Pino logger options; false in tests. */
  readonly logger?: FastifyServerOptions["logger"];
  /** API tokens; an empty in-memory store by default. */
  readonly tokens?: TokenService;
  /** Message intake; in memory (archive, duplicates, records) by default. */
  readonly intake?: IntakeService;
  /** Called for each route as it is declared; the contract test lists the routes with it. */
  readonly onRoute?: (route: RouteOptions) => void;
}

/** Request size and time limits. A slow or oversized client cannot hold a replica. */
export const LIMITS = {
  bodyBytes: 1024 * 1024,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  keepAliveTimeoutMs: 5_000,
} as const;

/** Builds the api application. The caller decides when it listens (see server.ts). */
export function buildApp(options: AppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: LIMITS.bodyBytes,
    genReqId: requestIdOf,
    requestIdHeader: false,
    return503OnClosing: true,
    serverFactory: (handler) => {
      // Check timeouts every second instead of every 30 s.
      const server = createHttpServer({ connectionsCheckingInterval: 1_000 }, handler);
      server.headersTimeout = LIMITS.headersTimeoutMs;
      server.requestTimeout = LIMITS.requestTimeoutMs;
      server.keepAliveTimeout = LIMITS.keepAliveTimeoutMs;
      return server;
    },
  });
  if (options.onRoute !== undefined) app.addHook("onRoute", options.onRoute);
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerTracing(app);
  registerProblemHandlers(app);
  const tokens = options.tokens ?? new TokenService(new InMemoryTokenRepository());
  registerAuth(app, tokens);

  const api = app.withTypeProvider<ZodTypeProvider>();
  const checks = options.readiness ?? {};

  api.get(
    "/healthz",
    { config: { access: "public" }, schema: { response: { 200: Health } } },
    () => ({
      status: "ok" as const,
      service: SERVICE,
    }),
  );

  api.get(
    "/readyz",
    { config: { access: "public" }, schema: { response: { 200: Readiness, 503: Readiness } } },
    async (request, reply) => {
      const results = await runChecks(checks, (name, error) =>
        request.log.warn({ check: name, err: error }, "readiness check failed"),
      );
      const ready = Object.values(results).every((result) => result === "ok");
      reply.code(ready ? 200 : 503).header("cache-control", "no-store");
      return {
        status: ready ? ("ready" as const) : ("not_ready" as const),
        service: SERVICE,
        checks: results,
      };
    },
  );

  api.get(
    "/openapi.json",
    {
      config: { access: "public" },
      schema: { response: { 200: z.record(z.string(), z.unknown()) } },
    },
    () => openapi,
  );

  registerAuthRoutes(app, tokens);
  registerMessageRoutes(app, options.intake ?? new IntakeService());

  return app;
}
