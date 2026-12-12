import type { Server } from "node:http";
import {
  createLogger,
  errorFields,
  FORWARDERS_VARIABLE,
  readLogLevel,
  trustedForwarders,
} from "@libredi/service-kit";
import { createMcpHttpServer, parseAllowedOrigins } from "./http.ts";

export const SERVICE = "mcp";

/** The api, as the mcp service reaches it inside the deployment (compose network `edge`). */
export const DEFAULT_API_URL = "http://api:8080";

export function createServer(
  env: NodeJS.ProcessEnv = process.env,
  fetch?: typeof globalThis.fetch,
): Server {
  const logger = createLogger({ service: SERVICE, level: readLogLevel(env) });
  // Who may say the address of a client: the reverse proxy (LIBREDI_TRUSTED_FORWARDERS).
  const forwarders = trustedForwarders(env[FORWARDERS_VARIABLE]);
  const server = createMcpHttpServer({
    trustForwarder: (address) => forwarders.trusts(address),
    service: SERVICE,
    apiUrl: env["LIBREDI_API_URL"] || DEFAULT_API_URL,
    allowedOrigins: parseAllowedOrigins(env["MCP_ALLOWED_ORIGINS"]),
    ...(fetch === undefined ? {} : { fetch }),
    // The name and code of what went wrong, never a value of the request (ADR 14).
    onError: (error) => logger.warn("a request could not be answered", errorFields(error)),
  });
  server.once("close", () => forwarders.close());
  return server;
}
