import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import type { FastifyServerOptions } from "fastify";
import { buildApp, ShutdownSignal } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { PooledFixtureRunner } from "./configuration/mappings.ts";
import { ConfigurationService } from "./configuration/service.ts";
import { IntakeService } from "./messages/intake.ts";
import { databaseCheck } from "./readiness.ts";
import { type PostgresStorage, postgresStorage } from "./storage/postgres.ts";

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
  // On PostgreSQL and the shared archive folder when LIBREDI_DATABASE_URL is set; in memory
  // otherwise: tokens and messages then last until the process stops.
  const databaseUrl = env["LIBREDI_DATABASE_URL"];
  const storage: PostgresStorage | undefined =
    databaseUrl === undefined || databaseUrl === ""
      ? undefined
      : await postgresStorage(
          databaseUrl,
          env["LIBREDI_ARCHIVE_DIR"] || "/var/lib/libredi/archive",
        );
  // The bundle of the image places the worker of the mapping pool next to main.js; from source,
  // the pool finds its own.
  const bundledWorker = new URL("./mapping-worker.js", import.meta.url);
  const fixtures = new PooledFixtureRunner(
    existsSync(fileURLToPath(bundledWorker)) ? { workerUrl: bundledWorker } : {},
  );
  const configuration = new ConfigurationService({ fixtures });
  const tokens = new TokenService(storage?.tokens ?? new InMemoryTokenRepository());
  const intake =
    storage === undefined
      ? undefined
      : new IntakeService({
          archive: storage.archive,
          duplicates: storage.duplicates,
          messages: storage.messages,
          queue: storage.queue,
          // The claim, the message and its job in one transaction (#376, #369).
          unitOfWork: storage.unitOfWork,
          // The direction and the partner of a file, from the endpoint it came through (#326).
          // The configuration is still in memory (no ConfigurationRepository on PostgreSQL yet):
          // an endpoint made in the console is there, one made by a migration or a script is in
          // api.endpoints. Both are read, the configuration first.
          endpoints: {
            endpoint: async (environment, endpointId) =>
              (await configuration.endpoint(environment, endpointId)) ??
              (await storage.endpoints.endpoint(environment, endpointId)),
          },
        });
  const adminToken = env["LIBREDI_ADMIN_TOKEN"];
  if (adminToken !== undefined && adminToken !== "") {
    try {
      await tokens.registerBootstrap(adminToken);
    } catch (error) {
      throw new Error(`LIBREDI_ADMIN_TOKEN is invalid: ${(error as Error).message}`);
    }
  }
  const shutdown = new ShutdownSignal();
  const app = buildApp({
    logger,
    shutdown,
    tokens,
    readiness: { database: databaseCheck(env) },
    ...(intake === undefined ? {} : { intake }),
    configuration,
  });
  await app.ready();
  if (!(await tokens.hasActiveAdmin())) {
    app.log.warn("no admin API token: set LIBREDI_ADMIN_TOKEN (scripts/init-env.sh generates one)");
  }
  return {
    server: app.server,
    beginShutdown: () => shutdown.begin(),
    close: async () => {
      await app.close();
      await storage?.close();
    },
  };
}
