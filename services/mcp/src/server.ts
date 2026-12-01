import type { Server } from "node:http";
import { createMcpHttpServer } from "./http.ts";

export const SERVICE = "mcp";

/** The api, as the mcp service reaches it inside the deployment (compose network `edge`). */
export const DEFAULT_API_URL = "http://api:8080";

export function createServer(
  env: NodeJS.ProcessEnv = process.env,
  fetch?: typeof globalThis.fetch,
): Server {
  return createMcpHttpServer({
    service: SERVICE,
    apiUrl: env["LIBREDI_API_URL"] || DEFAULT_API_URL,
    ...(fetch === undefined ? {} : { fetch }),
  });
}
