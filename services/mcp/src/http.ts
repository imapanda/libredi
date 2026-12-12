import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ApiError, createApiClient } from "@libredi/api-client";
import { createMcpHandler, validateOriginHeader } from "@modelcontextprotocol/server";
import { createReadTools } from "./tools.ts";

export interface McpHttpOptions {
  readonly service: string;
  /** Where the api is, from inside the deployment, such as http://api:8080. */
  readonly apiUrl: string;
  /** Defaults to the global fetch; the tests give a fake api. */
  readonly fetch?: typeof fetch;
  /**
   * Hostnames a browser may call from (its `Origin` header), such as `console.example.com`.
   * Empty by default: a request with an `Origin` is refused, a request without one (a client that
   * is not a browser) passes. The MCP specification asks for this check against DNS rebinding.
   */
  readonly allowedOrigins?: readonly string[];
}

/**
 * `MCP_ALLOWED_ORIGINS` as the operator writes it: hostnames or origins, separated by commas. An
 * origin (`https://console.example.com`) counts for its hostname.
 */
export function parseAllowedOrigins(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      try {
        return entry.includes("://") ? new URL(entry).hostname : entry;
      } catch {
        return entry;
      }
    });
}

/**
 * Largest JSON-RPC request accepted, in bytes: the base64 of a sample of 1 MiB for validate_sample
 * (1.33 MiB), with the escaping of JSON and the envelope (#529). The proxy has the same limit
 * (infra/caddy/routes.caddy).
 */
export const MAX_BODY_BYTES = 1536 * 1024;
const BEARER = /^Bearer +(\S+)$/i;

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    ...headers,
  });
  response.end(text);
}

const problem = (status: number, title: string, detail: string) => ({
  type: "about:blank",
  title,
  status,
  detail,
});

async function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  // A request that says it is over the limit is refused before a byte of it is held.
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).byteLength;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * The remote MCP server: Streamable HTTP, stateless (one MCP server per request, so any replica
 * answers any request), behind an API token.
 *
 * Every request carries `Authorization: Bearer <api token>`. The server checks it with the api
 * (`GET /auth/me`) and builds the tools over an api client with that token: the api's roles decide
 * what the caller may read, and nothing here keeps a credential. `/healthz` answers like every
 * service. The reverse proxy serves it under /mcp/.
 */
export function createMcpHttpServer(options: McpHttpOptions): Server {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const client = (token: string) =>
    createApiClient({ baseUrl: options.apiUrl, token, fetch: fetchImpl });
  // The client of one tool says the call comes from the MCP server, and from which tool: the api
  // records each such call in its audit log, under the caller's token.
  const toolClient = (token: string) => (tool: string) =>
    createApiClient({
      baseUrl: options.apiUrl,
      token,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("libredi-client", "mcp");
        headers.set("libredi-mcp-tool", tool);
        return fetchImpl(input, { ...init, headers });
      },
    });
  const handler = createMcpHandler(({ authInfo }) =>
    createReadTools(toolClient(authInfo?.token ?? "")),
  );
  const health = { status: "ok", service: options.service };
  const allowedOrigins = [...(options.allowedOrigins ?? [])];

  const server = createServer({ connectionsCheckingInterval: 1_000 }, async (request, response) => {
    const path = (request.url ?? "/").split("?", 1)[0];
    if (path === "/healthz") {
      sendJson(response, 200, health);
      return;
    }
    if (path !== "/" && path !== "/mcp") {
      sendJson(response, 404, problem(404, "Not Found", "The MCP endpoint is /."), {
        "content-type": "application/problem+json",
      });
      return;
    }

    // Before anything else: a web page the operator did not list never reaches the tools.
    const origin = validateOriginHeader(request.headers.origin, allowedOrigins);
    if (!origin.ok) {
      sendJson(
        response,
        403,
        problem(
          403,
          "Forbidden",
          "This Origin may not call the MCP server: see MCP_ALLOWED_ORIGINS.",
        ),
        { "content-type": "application/problem+json" },
      );
      return;
    }

    const token = BEARER.exec(request.headers.authorization ?? "")?.[1];
    if (token === undefined) {
      sendJson(
        response,
        401,
        problem(401, "Unauthorized", "Send a Libredi API token: Authorization: Bearer <token>."),
        {
          "content-type": "application/problem+json",
          "www-authenticate": "Bearer",
        },
      );
      return;
    }
    try {
      await client(token).getCurrentToken();
    } catch (error) {
      const refused = error instanceof ApiError && error.status === 401;
      sendJson(
        response,
        refused ? 401 : 503,
        refused
          ? problem(401, "Unauthorized", "The API token is unknown, revoked or expired.")
          : problem(503, "Service Unavailable", "The API cannot be reached to check the token."),
        {
          "content-type": "application/problem+json",
          ...(refused ? { "www-authenticate": 'Bearer error="invalid_token"' } : {}),
        },
      );
      return;
    }

    const body = request.method === "POST" ? await readBody(request) : undefined;
    if (request.method === "POST" && body === undefined) {
      sendJson(
        response,
        413,
        problem(
          413,
          "Payload Too Large",
          "A request is at most 1.5 MiB: a sample of 1 MiB, as base64.",
        ),
        {
          "content-type": "application/problem+json",
        },
      );
      return;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (typeof value === "string") headers.set(name, value);
      else if (Array.isArray(value)) headers.set(name, value.join(", "));
    }
    const answer = await handler.fetch(
      new Request(`http://mcp${request.url ?? "/"}`, {
        method: request.method ?? "GET",
        headers,
        // A view of the body read, not a second copy of it.
        ...(body === undefined || body.byteLength === 0
          ? {}
          : { body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength) }),
      }),
      { authInfo: { token, clientId: "libredi-api-token", scopes: [] } },
    );
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body === null) {
      response.end();
      return;
    }
    for await (const chunk of answer.body) response.write(chunk);
    response.end();
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
