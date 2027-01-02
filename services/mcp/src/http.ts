import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { ApiError, type Breaker, createApiClient } from "@libredi/api-client";
import { holdPlace, refusalOf, retakePlace, yieldPlace } from "@libredi/service-kit";
import { createMcpHandler, validateOriginHeader } from "@modelcontextprotocol/server";
import { API_TIMEOUT_MS } from "./tool.ts";
import { createTools } from "./tools.ts";

export interface McpHttpOptions {
  readonly service: string;
  /** Where the api is, from inside the deployment, such as http://api:8080. */
  readonly apiUrl: string;
  /** Defaults to the global fetch; the tests give a fake api. */
  readonly fetch?: typeof fetch;
  /**
   * The circuit breaker of the calls to the api, for all the callers: when the api keeps failing,
   * they are told so at once instead of each waiting for a time limit in a place of this server.
   */
  readonly breaker?: Breaker;
  /**
   * Hostnames a browser may call from (its `Origin` header), such as `console.example.com`.
   * Empty by default: a request with an `Origin` is refused, a request without one (a client that
   * is not a browser) passes. The MCP specification asks for this check against DNS rebinding.
   */
  readonly allowedOrigins?: readonly string[];
  /**
   * Whether a peer may say the address of its client in X-Forwarded-For: the reverse proxy
   * (LIBREDI_TRUSTED_FORWARDERS, see server.ts). The private networks and this host by default.
   */
  readonly trustForwarder?: (address: string) => boolean;
  /** The clock, in milliseconds; the tests set it. */
  readonly now?: () => number;
  /** How long a body and an answer may take; BODY_MS and ANSWER_MS, but in the tests. */
  readonly bodyMs?: number;
  readonly answerMs?: number;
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

/** A peer on a private network or this host: who forwards when the deployment names nobody. */
function privatePeer(address: string): boolean {
  const kind = isIP(address);
  return kind !== 0 && PRIVATE.check(address, kind === 4 ? "ipv4" : "ipv6");
}

/**
 * The address of the client of a request. The reverse proxy, on the private network, gives it alone
 * in X-Forwarded-For (infra/caddy/routes.caddy); a request from any other peer is counted by its own
 * address, so that nobody outside chooses the address it is limited by.
 */
export function clientAddress(
  request: IncomingMessage,
  trusts: (address: string) => boolean = privatePeer,
): string {
  const peer = plain(request.socket.remoteAddress ?? "");
  const kind = isIP(peer);
  const forwarded = request.headers["x-forwarded-for"];
  const chain = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? ""))
    .split(",")
    .map((entry) => plain(entry.trim()))
    .filter((entry) => entry !== "");
  const last = chain.at(-1);
  if (kind !== 0 && trusts(peer) && last !== undefined) {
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
/**
 * How long a token the api accepted is known to be valid: it passes an address that is limited for
 * the refused tokens of others behind it (one office, one NAT). The api still checks it on every
 * call, so a token revoked meanwhile gets nothing from it.
 */
export const VALID_TOKEN_MS = 60 * 60_000;
/** Checks of known tokens of one address waiting for the api at once. */
export const KNOWN_CHECKS_AT_ONCE = 100;
/** Whom a request is served for, from its check to its tools. */
class Caller {
  readonly address: string;
  /** Aborted when the client leaves. */
  readonly left: AbortSignal;
  constructor(address: string, left: AbortSignal) {
    this.address = address;
    this.left = left;
  }
}

const silent = () => {};
const QUIET = { debug: silent, info: silent, warn: silent, error: silent };

/** What an API token looks like (services/api/src/auth/tokens.ts): anything else is none. */
const TOKEN_FORM = /^libredi_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/;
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
  /** Checks of tokens not known to be valid, waiting for the api, per address. */
  readonly #pending = new Map<string, number>();
  /** Checks of known tokens, waiting for the api, per address. */
  readonly #pendingKnown = new Map<string, number>();
  /** Tokens the api accepted lately, until when they are known: they pass a limited address. */
  readonly #valid = new Map<string, number>();

  #fingerprint(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  /** Whether the api accepted this token lately. */
  known(token: string, now: number): boolean {
    const until = this.#valid.get(this.#fingerprint(token));
    return until !== undefined && until > now;
  }

  /** Records that the api accepted a token: it is known for VALID_TOKEN_MS. */
  accepted(token: string, now: number): void {
    const fingerprint = this.#fingerprint(token);
    bound(this.#valid, (until) => until <= now);
    this.#valid.delete(fingerprint);
    this.#valid.set(fingerprint, now + VALID_TOKEN_MS);
  }

  /**
   * Starts the check of a token not known to be valid from an address, unless the tokens refused in
   * its minute and the checks still waiting for the api make as many as it may have refused: then
   * false, and nothing is started. So no more than REFUSALS_PER_MINUTE unknown tokens of an address
   * reach the api in a minute, however many are sent at once. Each started check is ended by `end`.
   */
  begin(address: string, now: number, known: boolean): boolean {
    const key = addressKey(address);
    const table = known ? this.#pendingKnown : this.#pending;
    const pending = table.get(key) ?? 0;
    if (known) {
      // A known token may be revoked since: its checks are bounded too, more loosely.
      if (pending >= KNOWN_CHECKS_AT_ONCE) return false;
    } else {
      const seen = this.#addresses.get(key);
      const refused = seen !== undefined && now - seen.since < MINUTE_MS ? seen.count : 0;
      if (refused + pending >= REFUSALS_PER_MINUTE) return false;
    }
    table.set(key, pending + 1);
    return true;
  }

  end(address: string, known: boolean): void {
    const key = addressKey(address);
    const table = known ? this.#pendingKnown : this.#pending;
    const pending = (table.get(key) ?? 1) - 1;
    if (pending <= 0) table.delete(key);
    else table.set(key, pending);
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
    // Revoked or expired: no longer known to be valid.
    this.#valid.delete(fingerprint);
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

/**
 * Requests of one token, and of them all, that one replica holds at once. Each may have a body of
 * 1.5 MiB and the answers of the api while it runs (a list of every flow, a file of 4 MiB), in the
 * 512 MiB of its container: past these, a request is told to come back, before its body is read, and
 * the others go on. The places of work (server.ts) are fewer, and not shared out between tokens: these
 * also count the requests whose client is sending, or reading, and has no place of work meanwhile.
 */
export const AT_ONCE_PER_TOKEN = 8;
export const AT_ONCE = 48;
/**
 * How long a request may keep its place for its own sake, in milliseconds: to send its body (1.5 MiB
 * at most), and to read its answer, the time of the tool left out. A client slower than that is let go,
 * so that none holds a place by sending or reading a byte at a time.
 */
export const BODY_MS = 20_000;
export const ANSWER_MS = 60_000;

class InFlight {
  readonly #tokens = new Map<string, number>();
  #all = 0;

  /** Takes a place for a token: undefined when it has too many, or the replica has. */
  enter(token: string): (() => void) | "token" | "replica" {
    const mine = this.#tokens.get(token) ?? 0;
    if (mine >= AT_ONCE_PER_TOKEN) return "token";
    if (this.#all >= AT_ONCE) return "replica";
    this.#tokens.set(token, mine + 1);
    this.#all += 1;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.#all -= 1;
      const now = (this.#tokens.get(token) ?? 1) - 1;
      if (now === 0) this.#tokens.delete(token);
      else this.#tokens.set(token, now);
    };
  }
}

/** The methods of Streamable HTTP; any other is 405, before anything reads the request. */
const METHODS = new Set(["GET", "POST", "DELETE"]);

/**
 * Largest JSON-RPC request accepted, in bytes: the base64 of a sample of 1 MiB for validate_sample
 * (1.33 MiB), with the escaping of JSON and the envelope (#529). The proxy has the same limit
 * (infra/caddy/routes.caddy).
 */
export const MAX_BODY_BYTES = 1536 * 1024;
const BEARER = /^Bearer +(\S+)$/i;

/**
 * Every answer is data, partner data included: never run, read as another type, framed, read by
 * another site or kept by a cache, whatever proxy is in front (as the api's answers).
 */
const DATA_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "no-store",
};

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

const SLOW = Symbol("too slow");

/** What a client sends, or SLOW when it takes longer than it may. */
async function inTime<T>(sent: Promise<T>, within: number): Promise<T | typeof SLOW> {
  // Given up, it fails later, when its connection is closed: nobody waits for it any more.
  sent.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const slow = new Promise<typeof SLOW>((resolve) => {
    timer = setTimeout(resolve, within, SLOW);
  });
  try {
    return await Promise.race([sent, slow]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Gives an answer at the pace its client reads it, and cuts it when the client takes longer than it
 * may, in all. The time a tool takes is not the client's: an answer starts before its tool has run,
 * and a tool may run for two minutes (check_promotion).
 */
export async function relay(
  body: ReadableStream<Uint8Array>,
  response: ServerResponse,
  within: number,
): Promise<void> {
  const cut = new AbortController();
  let left = within;
  let since = 0;
  let timer: NodeJS.Timeout | undefined;
  const reading = () => {
    since = performance.now();
    timer = setTimeout(() => cut.abort(), left);
  };
  const waiting = () => {
    clearTimeout(timer);
    left -= performance.now() - since;
  };
  async function* timed(chunks: AsyncIterable<Uint8Array>) {
    for await (const chunk of chunks) {
      // Until the next one is asked for: the client has read enough of this one.
      reading();
      yield chunk;
      waiting();
    }
    // What is left on the way, until it is all gone.
    reading();
  }
  try {
    const source = Readable.fromWeb(body as NodeReadableStream<Uint8Array>);
    await pipeline(source, timed, response, { signal: cut.signal });
  } finally {
    clearTimeout(timer);
  }
}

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
  const now = options.now ?? Date.now;
  const refusals = new Refusals();
  const inFlight = new InFlight();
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
  const toolClient =
    (token: string, { address, left }: Caller) =>
    (tool: string) =>
      createApiClient({
        baseUrl: options.apiUrl,
        token,
        timeoutMs: API_TIMEOUT_MS,
        fetch: fromClient(address, { "libredi-client": "mcp", "libredi-mcp-tool": tool }),
        // A client that leaves is waited for by nobody: what is asked for it stops, and says nothing
        // of the api.
        signal: left,
        ...(options.breaker === undefined ? {} : { breaker: options.breaker }),
      });
  const handler = createMcpHandler(
    ({ authInfo }) => {
      const caller = authInfo?.extra?.["caller"];
      if (authInfo === undefined || !(caller instanceof Caller)) {
        throw new Error("a request without its caller");
      }
      return createTools(toolClient(authInfo.token, caller), options.onError);
    },
    {
      ...(options.onError === undefined ? {} : { onerror: options.onError }),
      // What the SDK writes goes to the log of the service, as its errors do, and not to the
      // console, where it would be no line of that log and may quote a request (ADR 14).
      logger: QUIET,
      // The tools do not change while the service runs: no client waits for news of them.
      maxSubscriptions: 0,
    },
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
      // A client that left before its answer ended is no failure of the server.
      const code = (error as { code?: unknown; name?: unknown }).code;
      const left =
        response.destroyed &&
        (code === "ERR_STREAM_PREMATURE_CLOSE" ||
          code === "ABORT_ERR" ||
          (error as { name?: unknown }).name === "AbortError");
      if (!left) options.onError?.(error);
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
    for (const [name, value] of Object.entries(DATA_HEADERS)) response.setHeader(name, value);
    // A client that leaves in the middle of its request ends its read with an error: caught here.
    // The place of the request (server.ts) is given back once the work for it has ended.
    holdPlace(request, serve(request, response)).catch((error: unknown) => failed(response, error));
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
    const address = clientAddress(request, options.trustForwarder);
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
    const limited = (seconds: number, why: string) =>
      sendJson(
        response,
        429,
        problem(429, "Too Many Requests", `${why} Retry in ${seconds} seconds.`),
        { "content-type": "application/problem+json", "retry-after": String(seconds) },
      );
    /** In the words of the refusals before this handler (server.ts): nothing was done, retry. */
    const overloaded = (refusal: Parameters<typeof refusalOf>[0]) => {
      const { retryAfterSeconds, code, detail } = refusalOf(refusal);
      sendJson(
        response,
        503,
        { ...problem(503, "Service Unavailable", detail), code },
        {
          "content-type": "application/problem+json",
          "retry-after": String(retryAfterSeconds),
        },
      );
    };
    // Not even the form of a token: refused here, neither asked to the api nor counted.
    if (!TOKEN_FORM.test(token)) {
      unauthorized();
      return;
    }
    // A token the api accepted lately passes, whatever others sent from the same address.
    const known = refusals.known(token, now());
    const wait = known ? 0 : refusals.wait(address, now());
    if (wait > 0) {
      limited(wait, "Too many refused tokens from this address.");
      return;
    }
    // Refused a moment ago: refused again, without asking the api, and not counted again.
    if (refusals.refused(token, now())) {
      unauthorized();
      return;
    }
    // Checks of unknown tokens from one address wait for the api a few at a time: a burst sent at
    // once cannot all pass before the first refusal is counted.
    if (!refusals.begin(address, now(), known)) {
      limited(1, "Too many tokens from this address are being checked.");
      return;
    }
    // A client that leaves stops the work done for it: the check of its token first.
    const left = new AbortController();
    response.once("close", () => left.abort());
    try {
      await createApiClient({
        baseUrl: options.apiUrl,
        token,
        fetch: fromClient(address),
        ...(options.breaker === undefined ? {} : { breaker: options.breaker }),
      }).getCurrentToken({ signal: left.signal });
      refusals.accepted(token, now());
    } catch (error) {
      const failure = error instanceof ApiError ? error : undefined;
      const status = failure?.status ?? 0;
      const retryAfterSeconds = failure?.retryAfterSeconds;
      // When to come back, as the api, or its circuit breaker, says.
      const headers = {
        "content-type": "application/problem+json",
        ...(retryAfterSeconds === undefined ? {} : { "retry-after": String(retryAfterSeconds) }),
      };
      if (status === 401) {
        refusals.note(token, address, now());
        unauthorized();
      } else if (status === 429) {
        sendJson(
          response,
          429,
          problem(429, "Too Many Requests", "The api limits this client for now. Retry later."),
          headers,
        );
      } else {
        sendJson(
          response,
          503,
          {
            ...problem(
              503,
              "Service Unavailable",
              status === 0
                ? "The API cannot be reached to check the token."
                : "The API cannot check the token for now. Retry later.",
            ),
            ...(failure?.code === undefined ? {} : { code: failure.code }),
          },
          headers,
        );
      }
      return;
    } finally {
      refusals.end(address, known);
    }

    // Gone while its token was checked: nothing to answer, and its connection closes only once.
    if (left.signal.aborted) return;
    const place = inFlight.enter(token);
    if (typeof place !== "function") {
      if (place === "token") {
        limited(1, `More than ${AT_ONCE_PER_TOKEN} requests of this token are running.`);
      } else {
        overloaded("full");
      }
      return;
    }
    // Once, however the request ends: answered, failed, or its client gone.
    response.once("close", place);

    // A client that sends its body slowly has no place of work meanwhile (server.ts), and then goes
    // ahead of the requests that have had none.
    if (!request.complete) yieldPlace(request);
    const body =
      request.method === "POST"
        ? await inTime(readBody(request), options.bodyMs ?? BODY_MS)
        : undefined;
    if (body === SLOW) {
      sendJson(
        response,
        408,
        problem(408, "Request Timeout", "The body of the request did not arrive in time."),
        { "content-type": "application/problem+json", connection: "close" },
      );
      return;
    }
    if (request.method === "POST" && body === undefined) {
      sendJson(
        response,
        413,
        problem(
          413,
          "Payload Too Large",
          "A request is at most 1.5 MiB: a sample of 1 MiB, as base64.",
        ),
        // What is left of the body is not read.
        { "content-type": "application/problem+json", connection: "close" },
      );
      return;
    }
    const refusal = await retakePlace(request);
    if (refusal === "left") return;
    if (refusal !== undefined) {
      overloaded(refusal);
      return;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (typeof value === "string") headers.set(name, value);
      else if (Array.isArray(value)) headers.set(name, value.join(", "));
    }
    // ... and then the tools, and the relay of its answer.
    const answer = await handler.fetch(
      new Request(`http://mcp${request.url ?? "/"}`, {
        method: request.method ?? "GET",
        headers,
        signal: left.signal,
        // A view of the body read, not a second copy of it.
        ...(body === undefined || body.byteLength === 0
          ? {}
          : { body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength) }),
      }),
      {
        authInfo: {
          token,
          clientId: "libredi-api-token",
          scopes: [],
          extra: { caller: new Caller(address, left.signal) },
        },
      },
    );
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body === null) {
      response.end();
      return;
    }
    // A JSON answer is ready: reading it takes no place. An event stream is the tool at work.
    if (!/^text\/event-stream\b/.test(answer.headers.get("content-type") ?? ""))
      yieldPlace(request);
    // A client that leaves, or reads too slowly, ends it (and the error is the catch's).
    await relay(answer.body, response, options.answerMs ?? ANSWER_MS);
  }
  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
