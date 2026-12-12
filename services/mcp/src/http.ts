import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BlockList, isIP } from "node:net";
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
  /** The clock, in milliseconds; the tests set it. */
  readonly now?: () => number;
  /**
   * Told of a request the server could not answer as it meant to (a client that left in the middle
   * of its request, a failure of the server itself): the service's log. The server goes on.
   */
  readonly onError?: (error: unknown) => void;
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

/** The private networks and the machine: where the reverse proxy in front of this server is. */
const PRIVATE = new BlockList();
for (const [network, prefix] of [
  ["10.0.0.0", 8],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  PRIVATE.addSubnet(network, prefix, "ipv4");
}
PRIVATE.addAddress("::1", "ipv6");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addSubnet("fe80::", 10, "ipv6");

const plain = (address: string) => address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");

/**
 * The address of the client of a request. The reverse proxy, on the private network, gives it alone
 * in X-Forwarded-For (infra/caddy/routes.caddy); a request from any other peer is counted by its own
 * address, so that nobody outside chooses the address it is limited by.
 */
export function clientAddress(request: IncomingMessage): string {
  const peer = plain(request.socket.remoteAddress ?? "");
  const kind = isIP(peer);
  const forwarded = request.headers["x-forwarded-for"];
  const chain = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? ""))
    .split(",")
    .map((entry) => plain(entry.trim()))
    .filter((entry) => entry !== "");
  const last = chain.at(-1);
  if (kind !== 0 && PRIVATE.check(peer, kind === 4 ? "ipv4" : "ipv6") && last !== undefined) {
    if (isIP(last) !== 0) return last;
  }
  return peer;
}

/**
 * What the server counts an address by: an IPv4 address, or the /56 of an IPv6 one, as the reverse
 * proxy does (infra/caddy/routes.caddy), since one IPv6 client may hold a whole prefix.
 */
export function addressKey(address: string): string {
  if (isIP(address) !== 6) return address;
  let text = address.split("%", 1)[0] ?? "";
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4 !== null) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups = [
    ...left,
    ...Array<string>(tail === undefined ? 0 : 8 - left.length - right.length).fill("0"),
    ...right,
  ].map((group) => Number.parseInt(group, 16));
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0] = groups;
  return `${[g0, g1, g2, g3 & 0xff00].map((group) => group.toString(16)).join(":")}::/56`;
}

/**
 * How the server meets clients that send tokens the api refuses (made up, revoked): it remembers a
 * refused token for REFUSED_TOKEN_MS without asking the api again, and answers an address that had
 * REFUSALS_PER_MINUTE tokens refused by the api in a minute with 429, without asking the api at all.
 * A token refused from memory is not counted again: a client that retries one revoked token costs
 * the api one check every REFUSED_TOKEN_MS. Every call to the api says the address of the client,
 * which the api counts by: one client at its limit never stops the others.
 */
export const REFUSED_TOKEN_MS = 30_000;
export const REFUSALS_PER_MINUTE = 20;
const MINUTE_MS = 60_000;
/**
 * Most entries of a table. Beyond, it forgets what has expired, then its oldest entries (a Map
 * keeps the order entries were set in): memory stays bounded, and a flood of new addresses cannot
 * lift the limit of the addresses already counted all at once.
 */
export const MAX_ENTRIES = 10_000;

export function bound<V>(table: Map<string, V>, expired: (value: V) => boolean): void {
  if (table.size < MAX_ENTRIES) return;
  for (const [key, value] of table) if (expired(value)) table.delete(key);
  // A tenth at a time, so that a full table is not swept on every new entry.
  for (const key of table.keys()) {
    if (table.size < MAX_ENTRIES * 0.9) break;
    table.delete(key);
  }
}

class Refusals {
  readonly #tokens = new Map<string, number>();
  readonly #addresses = new Map<string, { count: number; since: number }>();

  #fingerprint(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  /** Whether the api refused this token a moment ago. */
  refused(token: string, now: number): boolean {
    const until = this.#tokens.get(this.#fingerprint(token));
    return until !== undefined && until > now;
  }

  /** Seconds to wait when the address had too many tokens refused in its minute, else 0. */
  wait(address: string, now: number): number {
    const seen = this.#addresses.get(addressKey(address));
    if (seen === undefined || now - seen.since >= MINUTE_MS) return 0;
    return seen.count >= REFUSALS_PER_MINUTE ? Math.ceil((seen.since + MINUTE_MS - now) / 1000) : 0;
  }

  /** Records that the api refused a token sent from an address. */
  note(token: string, address: string, now: number): void {
    const fingerprint = this.#fingerprint(token);
    bound(this.#tokens, (until) => until <= now);
    this.#tokens.delete(fingerprint);
    this.#tokens.set(fingerprint, now + REFUSED_TOKEN_MS);
    const key = addressKey(address);
    const seen = this.#addresses.get(key);
    if (seen !== undefined && now - seen.since < MINUTE_MS) {
      seen.count += 1;
      return;
    }
    bound(this.#addresses, (entry) => now - entry.since >= MINUTE_MS);
    this.#addresses.delete(key);
    this.#addresses.set(key, { count: 1, since: now });
  }
}

/** The methods of Streamable HTTP; any other is 405, before anything reads the request. */
const METHODS = new Set(["GET", "POST", "DELETE"]);

/** Largest JSON-RPC request accepted, in bytes: tool arguments are small. */
const MAX_BODY_BYTES = 1024 * 1024;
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
  const now = options.now ?? Date.now;
  const refusals = new Refusals();
  // Every call says whose it is: the api counts requests by client address, and believes this
  // header from the private network. Without it, every client of the MCP server would share one
  // address, and one of them at the api's limit would stop them all.
  const fromClient =
    (address: string, more: Record<string, string> = {}): typeof fetch =>
    (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("x-forwarded-for", address);
      for (const [name, value] of Object.entries(more)) headers.set(name, value);
      return fetchImpl(input, { ...init, headers });
    };
  // The client of one tool says the call comes from the MCP server, and from which tool: the api
  // records each such call in its audit log, under the caller's token.
  const toolClient = (token: string, address: string) => (tool: string) =>
    createApiClient({
      baseUrl: options.apiUrl,
      token,
      fetch: fromClient(address, { "libredi-client": "mcp", "libredi-mcp-tool": tool }),
    });
  const handler = createMcpHandler(({ authInfo }) =>
    createReadTools(
      toolClient(authInfo?.token ?? "", String(authInfo?.extra?.["clientAddress"] ?? "")),
    ),
  );
  const health = { status: "ok", service: options.service };
  const allowedOrigins = [...(options.allowedOrigins ?? [])];

  /**
   * A request the server could not answer as it meant to: reported, and answered 500 when nothing
   * was sent yet, else its connection is closed. One request never stops the server.
   */
  const failed = (response: ServerResponse, error: unknown) => {
    // Neither the report nor the answer may fail in turn: the server goes on whoever embeds it.
    try {
      options.onError?.(error);
    } catch {
      // A log that cannot be written loses this line only.
    }
    try {
      if (response.headersSent || response.destroyed) {
        response.destroy();
        return;
      }
      sendJson(
        response,
        500,
        problem(500, "Internal Server Error", "The request could not be answered."),
        { "content-type": "application/problem+json", connection: "close" },
      );
    } catch {
      response.destroy();
    }
  };

  const server = createServer({ connectionsCheckingInterval: 1_000 }, (request, response) => {
    // A client that leaves in the middle of its request ends its read with an error: caught here.
    serve(request, response).catch((error: unknown) => failed(response, error));
  });

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = (request.url ?? "/").split("?", 1)[0];
    if (path === "/healthz") {
      sendJson(response, 200, health);
      return;
    }
    if (!METHODS.has(request.method ?? "")) {
      sendJson(
        response,
        405,
        problem(405, "Method Not Allowed", "The MCP endpoint takes GET, POST and DELETE."),
        { "content-type": "application/problem+json", allow: "GET, POST, DELETE" },
      );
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
    const address = clientAddress(request);
    // A connection already closed has no address: nothing to answer, and nothing to count it by.
    if (address === "") {
      response.destroy();
      return;
    }
    const unauthorized = () =>
      sendJson(
        response,
        401,
        problem(401, "Unauthorized", "The API token is unknown, revoked or expired."),
        {
          "content-type": "application/problem+json",
          "www-authenticate": 'Bearer error="invalid_token"',
        },
      );
    const wait = refusals.wait(address, now());
    if (wait > 0) {
      sendJson(
        response,
        429,
        problem(
          429,
          "Too Many Requests",
          `Too many refused tokens from this address. Retry in ${wait} seconds.`,
        ),
        { "content-type": "application/problem+json", "retry-after": String(wait) },
      );
      return;
    }
    // Refused a moment ago: refused again, without asking the api, and not counted again.
    if (refusals.refused(token, now())) {
      unauthorized();
      return;
    }
    // The answer's Retry-After, when the api limits this client: passed on with the 429.
    const seen: { retryAfter: string | null } = { retryAfter: null };
    try {
      await createApiClient({
        baseUrl: options.apiUrl,
        token,
        fetch: async (input, init) => {
          const answer = await fromClient(address)(input, init);
          seen.retryAfter = answer.headers.get("retry-after");
          return answer;
        },
      }).getCurrentToken();
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      if (status === 401) {
        refusals.note(token, address, now());
        unauthorized();
      } else if (status === 429) {
        sendJson(
          response,
          429,
          problem(429, "Too Many Requests", "The api limits this client for now. Retry later."),
          {
            "content-type": "application/problem+json",
            ...(seen.retryAfter === null ? {} : { "retry-after": seen.retryAfter }),
          },
        );
      } else {
        sendJson(
          response,
          503,
          problem(503, "Service Unavailable", "The API cannot be reached to check the token."),
          { "content-type": "application/problem+json" },
        );
      }
      return;
    }

    const body = request.method === "POST" ? await readBody(request) : undefined;
    if (request.method === "POST" && body === undefined) {
      sendJson(response, 413, problem(413, "Payload Too Large", "A request is at most 1 MiB."), {
        "content-type": "application/problem+json",
      });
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
        ...(body === undefined || body.byteLength === 0 ? {} : { body: new Uint8Array(body) }),
      }),
      {
        authInfo: {
          token,
          clientId: "libredi-api-token",
          scopes: [],
          extra: { clientAddress: address },
        },
      },
    );
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body === null) {
      response.end();
      return;
    }
    for await (const chunk of answer.body) response.write(chunk);
    response.end();
  }
  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
