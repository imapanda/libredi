import type { Server } from "node:http";
import { judgeApi } from "@libredi/api-client";
import {
  Circuit,
  createLogger,
  errorFields,
  FORWARDERS_VARIABLE,
  limitRequests,
  readLogLevel,
  readWholeNumber,
  trustedForwarders,
} from "@libredi/service-kit";
import { createMcpHttpServer, parseAllowedOrigins } from "./http.ts";

export const SERVICE = "mcp";

/** The api, as the mcp service reaches it inside the deployment (compose network `edge`). */
export const DEFAULT_API_URL = "http://api:8080";

/**
 * Requests the MCP server handles at once (LIBREDI_MCP_REQUESTS_AT_ONCE). Each makes several calls
 * to the api, one after the other, which has 32 places for the console and the MCP server together:
 * with half of them, a flood of assistants leaves the console the other half. It also bounds the
 * memory of the requests read, 1.5 MiB each at most.
 */
export const DEFAULT_REQUESTS_AT_ONCE = 16;
/** Requests that may wait for a place, for each place. */
const WAITING_PER_PLACE = 4;
/** How long they may wait, in milliseconds (LIBREDI_MCP_MAX_WAIT_MS). */
export const DEFAULT_MAX_WAIT_MS = 2_000;
/**
 * Failures in a row of the api that open the circuit: a few requests, each made up to three times,
 * so that a replica that restarts does not.
 */
const API_FAILURES = 10;
/** From its place to the end of its answer; the reverse proxy gives up after 3 minutes. */
const ANSWER_TIMEOUT_MS = 120_000;

export function createServer(
  env: NodeJS.ProcessEnv = process.env,
  fetch?: typeof globalThis.fetch,
): Server {
  const atOnce = readWholeNumber(env, "LIBREDI_MCP_REQUESTS_AT_ONCE", DEFAULT_REQUESTS_AT_ONCE, {
    most: 1_000,
  });
  const maxWaitMs = readWholeNumber(env, "LIBREDI_MCP_MAX_WAIT_MS", DEFAULT_MAX_WAIT_MS, {
    most: 10_000,
  });
  const logger = createLogger({ service: SERVICE, level: readLogLevel(env) });
  // Who may say the address of a client: the reverse proxy (LIBREDI_TRUSTED_FORWARDERS).
  const forwarders = trustedForwarders(env[FORWARDERS_VARIABLE]);
  const breaker = new Circuit({
    dependency: "api",
    failures: API_FAILURES,
    judge: judgeApi,
    onChange: (state, openMs) => {
      if (state === "open" && openMs > 0) {
        logger.warn("the api keeps failing: it is not called for a while", { openMs });
      } else if (state === "closed") {
        logger.info("the api answers again");
      }
    },
  });
  const server = createMcpHttpServer({
    breaker,
    trustForwarder: (address) => forwarders.trusts(address),
    service: SERVICE,
    apiUrl: env["LIBREDI_API_URL"] || DEFAULT_API_URL,
    allowedOrigins: parseAllowedOrigins(env["MCP_ALLOWED_ORIGINS"]),
    ...(fetch === undefined ? {} : { fetch }),
    // The name and code of what went wrong, never a value of the request (ADR 14).
    onError: (error) => logger.warn("a request could not be answered", errorFields(error)),
  });
  limitRequests(server, {
    classes: {
      tools: { atOnce, waiting: atOnce * WAITING_PER_PLACE, maxWaitMs },
    },
    classOf: () => "tools",
    answerTimeoutMs: ANSWER_TIMEOUT_MS,
  });
  server.once("close", () => forwarders.close());
  return server;
}
