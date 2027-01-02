import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { databaseFault, databaseMayPass } from "@libredi/db";
import {
  createLogger,
  errorFields,
  FORWARDERS_VARIABLE,
  readLogLevel,
  readMetricsPort,
  trustedForwarders,
  waitFor,
} from "@libredi/service-kit";
import type { FastifyRequest, FastifyServerOptions } from "fastify";
import { limitApi, placesFromEnv } from "./admission.ts";
import { AlertIncidentService } from "./alerts/incidents.ts";
import { AlertSettingsService } from "./alerts/service.ts";
import { buildApp, SERVICE, ShutdownSignal } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { As2CertificateService } from "./configuration/as2.ts";
import { MappingChecker } from "./configuration/document-checker.ts";
import { type FixtureRunner, PooledFixtureRunner } from "./configuration/mappings.ts";
import { EndpointSecretService, sealKeyFromEnv } from "./configuration/secrets.ts";
import { ConfigurationService } from "./configuration/service.ts";
import { directoryArchive, TranslatorFixtureRunner } from "./configuration/translator.ts";
import { endpointTesterFromEnv } from "./connectors/endpoint-test.ts";
import { databaseConnectionsFromEnv, idleInTransactionTimeoutMs, limitsFromEnv } from "./limits.ts";
import { IntakeService } from "./messages/intake.ts";
import { partnerLimitsFromEnv } from "./messages/partner-limits.ts";
import { type MessageMetrics, startMessageMetrics } from "./metrics.ts";
import { loadSampleLibrary } from "./samples/library.ts";
import { SampleValidator } from "./samples/validator.ts";
import { SpecificationService } from "./specifications/service.ts";
import { type PostgresStorage, postgresStorage } from "./storage/postgres.ts";

export { SERVICE };

export interface ApiServer {
  readonly server: Server;
  /** Starts refusing new requests; service-kit calls it as shutdown begins. */
  beginShutdown(): void;
  /** Runs the application's close hooks, once the server has stopped accepting requests. */
  close(): Promise<void>;
}

/**
 * Where the fixtures of a promotion run. With `TRANSLATOR_URL` they run in the translator, over
 * REST, and the api runs no mapping itself: the api and the translator then share the archive of
 * `ARCHIVE_DIR`, through which the fixtures and their outputs travel. Without it, they run in
 * worker processes that the api starts; a translator that is set and does not answer is a 503 on
 * promotion, never a fall back to the local pool and never a pass.
 */
export function fixtureRunner(env: NodeJS.ProcessEnv, bundledWorker: URL): FixtureRunner {
  const url = env["TRANSLATOR_URL"];
  if (url === undefined || url === "") {
    return new PooledFixtureRunner(
      existsSync(fileURLToPath(bundledWorker)) ? { processUrl: bundledWorker } : {},
    );
  }
  if (!/^https?:\/\/[^/\s]+/.test(url)) {
    throw new Error(
      `TRANSLATOR_URL must be an http(s) URL such as http://translator:8080, got "${url}"`,
    );
  }
  const archiveDir = env["ARCHIVE_DIR"];
  if (archiveDir === undefined || archiveDir === "") {
    throw new Error(
      "TRANSLATOR_URL needs ARCHIVE_DIR: the api and the translator exchange the files of the fixtures through one archive",
    );
  }
  const timeout = env["TRANSLATOR_TIMEOUT_MS"];
  const timeoutMs = timeout === undefined || timeout === "" ? 10_000 : Number(timeout);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(
      `TRANSLATOR_TIMEOUT_MS must be a whole number of milliseconds, got "${timeout}"`,
    );
  }
  return new TranslatorFixtureRunner({ url, archive: directoryArchive(archiveDir), timeoutMs });
}

/**
 * A request as the api logs it: its path without the query, which can hold the name a partner gave
 * its file (`fileName`) or the text a person searches (ADR 14).
 */
const requestOfLog = (request: FastifyRequest) => ({
  method: request.method,
  url: request.url.split("?", 1)[0] ?? "/",
  host: request.host,
  remoteAddress: request.ip,
});

/**
 * How the api logs, unless a test says otherwise: the fields of every service
 * (docs/observability.md), so that one search finds the lines of all of them.
 */
export const logOptions = (env: NodeJS.ProcessEnv) => ({
  level: readLogLevel(env),
  base: { service: SERVICE },
  timestamp: () => `,"time":"${new Date().toISOString()}"`,
  formatters: { level: (label: string) => ({ level: label }) },
  // Never write a credential to the logs, whatever a serializer decides to include.
  redact: ["req.headers.authorization", "req.headers.cookie"],
  serializers: { req: requestOfLog },
});

/** The api as service-kit runs it: the Fastify application on its own HTTP server. */
export async function createApiServer(
  env: NodeJS.ProcessEnv = process.env,
  logger: FastifyServerOptions["logger"] = logOptions(env),
  /** Ends the wait for the database: the service is told to stop. */
  signal?: AbortSignal,
): Promise<ApiServer> {
  // First: a wrong limit stops the api before it connects to anything.
  const limits = limitsFromEnv(env);
  const partnerLimits = partnerLimitsFromEnv(env);
  const databaseConnections = databaseConnectionsFromEnv(env);
  const places = placesFromEnv(env, databaseConnections);
  // On PostgreSQL and the shared archive folder when LIBREDI_DATABASE_URL is set; in memory
  // otherwise: tokens and messages then last until the process stops.
  const databaseUrl = env["LIBREDI_DATABASE_URL"];
  const storage: PostgresStorage | undefined =
    databaseUrl === undefined || databaseUrl === ""
      ? undefined
      : await postgresStorage(
          databaseUrl,
          env["LIBREDI_ARCHIVE_DIR"] || "/var/lib/libredi/archive",
          {
            // No statement may outlive the route that runs it.
            statementTimeoutMs: limits.routeTimeoutMs,
            idleInTransactionTimeoutMs: idleInTransactionTimeoutMs(limits),
            maxConnections: databaseConnections,
          },
        );
  if (storage !== undefined) {
    // Not there yet, or not any more: waited for, rather than stopping and being started again until
    // it is. Nothing listens meanwhile, and the health check says so.
    try {
      await waitFor(() => storage.ping(), {
        what: "database",
        logger: createLogger({ service: SERVICE }),
        mayPass: databaseMayPass,
        signal,
      });
    } catch (error) {
      await storage.close().catch(() => undefined);
      throw error;
    }
  }
  // The bundle of the image places the worker of the mapping pool next to main.js; from source,
  // the pool finds its own.
  const bundledWorker = new URL("./mapping-worker.js", import.meta.url);
  const bundledSampleWorker = new URL("./sample-worker.js", import.meta.url);
  const bundledChecker = new URL("./mapping-checker.js", import.meta.url);
  const fixtures = fixtureRunner(env, bundledWorker);
  const checker = new MappingChecker(
    existsSync(fileURLToPath(bundledChecker)) ? { processUrl: bundledChecker } : {},
  );
  // On PostgreSQL with the database (#288's interface, PgConfigurationRepository); in memory otherwise.
  const configuration = new ConfigurationService({
    fixtures,
    checker,
    ...(storage === undefined ? {} : { repository: storage.configuration }),
  });
  // The public sealing key of the secrets of the endpoints (#397): without it, storing one answers
  // 503. The api has no private key: it cannot open what it seals.
  const endpointSecrets = new EndpointSecretService({
    configuration,
    repository: storage?.endpointSecrets,
    sealKey: sealKeyFromEnv(env),
  });
  // The certificates of the AS2 gateway (#169), our private keys sealed the same way.
  const as2Certificates = new As2CertificateService({
    configuration,
    repository: storage?.as2Certificates,
    sealKey: sealKeyFromEnv(env),
  });
  // A partner's specifications and samples (#143): kept as given, behind the roles and
  // environments of their routes (docs/threat-model.md).
  const specifications = new SpecificationService({
    configuration,
    repository: storage?.specifications,
  });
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
          // The direction and the partner of a file, from the endpoint it came through (#326), in
          // the configuration, the same source as the console's.
          endpoints: configuration,
          // What one partner may send (#398).
          partnerLimits,
        });
  const adminToken = env["LIBREDI_ADMIN_TOKEN"];
  if (adminToken !== undefined && adminToken !== "") {
    try {
      await tokens.registerBootstrap(adminToken);
    } catch (error) {
      // The first statement of a start: a database that is down is not a wrong token.
      if (databaseFault(error) !== undefined) throw error;
      throw new Error(`LIBREDI_ADMIN_TOKEN is invalid: ${(error as Error).message}`);
    }
  }
  const shutdown = new ShutdownSignal();
  let unusable: string | undefined;
  const library = await loadSampleLibrary(env, (problem) => {
    unusable = problem;
  });
  // Who may say the address of a client (the proxy, the MCP server): LIBREDI_TRUSTED_FORWARDERS.
  const forwarders = trustedForwarders(env[FORWARDERS_VARIABLE]);
  // The settings and the incidents are in the database when there is one: the worker's sweeps
  // read the same settings (migration 0030).
  const alerts = new AlertSettingsService(storage?.alertSettings, storage?.alertTests);
  const app = buildApp({
    trustForwarder: (address) => forwarders.trusts(address),
    alerts,
    ...(storage === undefined
      ? {}
      : {
          incidents: new AlertIncidentService(
            alerts,
            storage.alertMessages,
            storage.alertAcknowledgements,
          ),
        }),
    logger,
    shutdown,
    tokens,
    endpointTester: endpointTesterFromEnv(env),
    samples: new SampleValidator(library, {
      ...(existsSync(fileURLToPath(bundledSampleWorker)) ? { workerUrl: bundledSampleWorker } : {}),
    }),
    // A statement on the api's own connections (#705): a port that answers says nothing of a wrong
    // password, a database still restoring, or a server that hangs.
    readiness: storage === undefined ? {} : { database: () => storage.ping() },
    limits,
    downloadsAtOnce: places.files,
    ...(intake === undefined ? {} : { intake }),
    // In the database when there is one (#468): kept across restarts, one log for every replica,
    // and the usage counted from the messages it keeps (#582).
    ...(storage === undefined ? {} : { audit: storage.audit, usage: storage.usage }),
    configuration,
    endpointSecrets,
    as2Certificates,
    specifications,
  });
  app.addHook("onClose", async () => forwarders.close());
  await app.ready();
  if (unusable !== undefined) {
    // A file of the configuration, not one of a partner: its name and its fault can be told.
    app.log.error({ reason: unusable }, "no sample can be checked: the registries cannot be used");
  }
  if (!(await tokens.hasActiveAdmin())) {
    app.log.warn("no admin API token: set LIBREDI_ADMIN_TOKEN (scripts/init-env.sh generates one)");
  }
  // The gauges of the messages (#453), counted in the database only when the metrics are served.
  const figures: MessageMetrics | undefined =
    storage === undefined || readMetricsPort(env) === undefined
      ? undefined
      : startMessageMetrics({
          source: storage.figures,
          onError: (error) =>
            app.log.warn(errorFields(error), "cannot count the messages for the metrics"),
        });
  // Ahead of Fastify: past what this replica can handle, a request is refused before anything of it
  // is read or looked up.
  limitApi(app.server, places, limits);
  return {
    server: app.server,
    beginShutdown: () => shutdown.begin(),
    close: async () => {
      figures?.stop();
      await app.close();
      await storage?.close();
    },
  };
}
