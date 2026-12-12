import type { Server } from "node:http";
import { createLogger, errorFields, readLogLevel } from "@libredi/service-kit";
import { createMcpHttpServer, parseAllowedOrigins } from "./http.ts";

export const SERVICE = "mcp";

/** The api, as the mcp service reaches it inside the deployment (compose network `edge`). */
export const DEFAULT_API_URL = "http://api:8080";

export function createServer(
  env: NodeJS.ProcessEnv = process.env,
  fetch?: typeof globalThis.fetch,
): Server {
  const logger = createLogger({ service: SERVICE, level: readLogLevel(env) });
  return createMcpHttpServer({
    service: SERVICE,
    apiUrl: env["LIBREDI_API_URL"] || DEFAULT_API_URL,
    allowedOrigins: parseAllowedOrigins(env["MCP_ALLOWED_ORIGINS"]),
    ...(fetch === undefined ? {} : { fetch }),
    // The name and code of what went wrong, never a value of the request (ADR 14).
    onError: (error) => logger.warn("a request could not be answered", errorFields(error)),
  });
}
