import type { Server } from "node:http";
import type { FastifyServerOptions } from "fastify";
import { buildApp } from "./app.ts";
import { databaseCheck } from "./readiness.ts";

export { SERVICE } from "./app.ts";

export interface ApiServer {
  readonly server: Server;
  /** Runs the application's close hooks, once the server has stopped accepting requests. */
  close(): Promise<void>;
}

/** The api as service-kit runs it: the Fastify application on its own HTTP server. */
export async function createApiServer(
  env: NodeJS.ProcessEnv = process.env,
  logger: FastifyServerOptions["logger"] = { level: env["LOG_LEVEL"] || "info" },
): Promise<ApiServer> {
  const app = buildApp({ logger, readiness: { database: databaseCheck(env) } });
  await app.ready();
  return { server: app.server, close: () => app.close() };
}
