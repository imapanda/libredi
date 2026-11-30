import type { Server } from "node:http";
import type { FastifyServerOptions } from "fastify";
import { buildApp, ShutdownSignal } from "./app.ts";
import { databaseCheck } from "./readiness.ts";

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
  const shutdown = new ShutdownSignal();
  const app = buildApp({ logger, shutdown, readiness: { database: databaseCheck(env) } });
  await app.ready();
  return {
    server: app.server,
    beginShutdown: () => shutdown.begin(),
    close: () => app.close(),
  };
}
