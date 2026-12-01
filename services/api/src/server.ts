import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import type { FastifyServerOptions } from "fastify";
import { buildApp, ShutdownSignal } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { PooledFixtureRunner } from "./configuration/mappings.ts";
import { ConfigurationService } from "./configuration/service.ts";
import { endpointTesterFromEnv } from "./connectors/endpoint-test.ts";
import { databaseCheck } from "./readiness.ts";
import { loadSampleLibrary } from "./samples/library.ts";
import { SampleValidator } from "./samples/validator.ts";

export { SERVICE } from "./app.ts";

export interface ApiServer {
  readonly server: Server;
  /** Starts refusing new requests; service-kit calls it as shutdown begins. */
  beginShutdown(): void;
  /** Runs the application's close hooks, once the server has stopped accepting requests. */
  close(): Promise<void>;
}

/** The api as service-kit runs it: the Fastify application on its own HTTP server. */
export async function createApiServer(
  env: NodeJS.ProcessEnv = process.env,
  logger: FastifyServerOptions["logger"] = {
    level: env["LOG_LEVEL"] || "info",
    // Never write a credential to the logs, whatever a serializer decides to include.
    redact: ["req.headers.authorization", "req.headers.cookie"],
  },
): Promise<ApiServer> {
  // In memory until the PostgreSQL repository arrives with the M3 schema: tokens created through
  // the API last until the process stops, LIBREDI_ADMIN_TOKEN is registered again at each start.
  const tokens = new TokenService(new InMemoryTokenRepository());
  const adminToken = env["LIBREDI_ADMIN_TOKEN"];
  if (adminToken !== undefined && adminToken !== "") {
    try {
      await tokens.registerBootstrap(adminToken);
    } catch (error) {
      throw new Error(`LIBREDI_ADMIN_TOKEN is invalid: ${(error as Error).message}`);
    }
  }
  const shutdown = new ShutdownSignal();
  // The bundle of the image places the worker of the mapping pool next to main.js; from source,
  // the pool finds its own.
  const bundledWorker = new URL("./mapping-worker.js", import.meta.url);
  const bundledSampleWorker = new URL("./sample-worker.js", import.meta.url);
  const fixtures = new PooledFixtureRunner(
    existsSync(fileURLToPath(bundledWorker)) ? { workerUrl: bundledWorker } : {},
  );
  const configuration = new ConfigurationService({ fixtures });
  const app = buildApp({
    logger,
    shutdown,
    tokens,
    configuration,
    endpointTester: endpointTesterFromEnv(env),
    samples: new SampleValidator(await loadSampleLibrary(env), {
      ...(existsSync(fileURLToPath(bundledSampleWorker)) ? { workerUrl: bundledSampleWorker } : {}),
    }),
    readiness: { database: databaseCheck(env) },
  });
  await app.ready();
  if (!(await tokens.hasActiveAdmin())) {
    app.log.warn("no admin API token: set LIBREDI_ADMIN_TOKEN (scripts/init-env.sh generates one)");
  }
  return {
    server: app.server,
    beginShutdown: () => shutdown.begin(),
    close: () => app.close(),
  };
}
