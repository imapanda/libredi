import type { Components } from "@libredi/contracts/api";

export type Problem = Components["schemas"]["Problem"];

export interface ClientOptions {
  /** Where the API is mounted, for example "/api" in a browser or "http://proxy/api". */
  readonly baseUrl: string;
  /** API token sent as a bearer token; a function is read again before each call. */
  readonly token?: string | (() => string | undefined);
  /** Defaults to the global fetch. Tests and server-side callers pass their own. */
  readonly fetch?: typeof fetch;
  /** Time limit of each call, 10 s by default. */
  readonly timeoutMs?: number;
}

export interface CallOptions {
  readonly signal?: AbortSignal;
  /** Sent as X-Request-Id, so that a call can be found in the logs of the api. */
  readonly requestId?: string;
  /** W3C trace context of the caller, propagated to the api. */
  readonly traceparent?: string;
  readonly timeoutMs?: number;
  /** More headers for this call, such as an Idempotency-Key. */
  readonly headers?: { readonly [name: string]: string };
}

export interface Route {
  readonly method: string;
  /** Path template, for example "/partners/{id}". */
  readonly path: string;
  /** Statuses whose JSON body is the result; any other status is an error. */
  readonly statuses: readonly number[];
  /** "binary": the body is bytes, sent as application/octet-stream. JSON otherwise. */
  readonly body?: "binary";
  /** "binary": the result is the bytes of the response. Parsed JSON otherwise. */
  readonly result?: "binary";
}

export interface CallInput {
  readonly params?: { readonly [name: string]: string | number };
  readonly query?: { readonly [name: string]: string | number | boolean | undefined };
  readonly headers?: { readonly [name: string]: string | undefined };
  readonly body?: unknown;
}

export interface Transport {
  call<Result>(route: Route, input: CallInput | undefined, options?: CallOptions): Promise<Result>;
}

/** A call that failed: an error status, a network failure or a timeout. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  /** HTTP status, or 0 when no response arrived. */
  readonly status: number;
  /** The problem document of the response, when it sent one. */
  readonly problem: Problem | undefined;
  readonly requestId: string | undefined;
  /** Seconds the api asked to wait before the call is made again, when it did (`Retry-After`). */
  readonly retryAfterSeconds: number | undefined;

  constructor(
    message: string,
    status: number,
    problem?: Problem,
    requestId?: string,
    cause?: unknown,
    retryAfterSeconds?: number,
  ) {
    super(message, { cause });
    this.status = status;
    this.problem = problem;
    this.requestId = requestId;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** No answer, or one that says "not now": the request is not the cause. */
const TEMPORARY = new Set([0, 408, 429, 502, 503, 504]);

/**
 * Whether the same call may work in a moment: the api did not answer, is busy, or cannot use what it
 * needs (docs/failure-modes.md). A read can be made again at once it is; a change that got no answer
 * may have been made all the same, and is repeated only with the same `Idempotency-Key`.
 */
export const isTemporary = (error: unknown): boolean =>
  error instanceof ApiError && TEMPORARY.has(error.status);

/** The seconds of a `Retry-After`; its other form, a date, is one the api does not write. */
function retryAfter(headers: Headers): number | undefined {
  const value = headers.get("retry-after");
  return value !== null && /^[0-9]{1,6}$/.test(value) ? Number(value) : undefined;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/** Builds the URL of a call: path parameters are encoded, undefined query values are left out. */
export function buildUrl(baseUrl: string, route: Route, input: CallInput | undefined): string {
  const path = route.path.replace(/\{([^}]+)\}/g, (_match, name: string) => {
    const value = input?.params?.[name];
    if (value === undefined) throw new Error(`missing path parameter "${name}" for ${route.path}`);
    return encodeURIComponent(String(value));
  });
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(input?.query ?? {})) {
    if (value !== undefined) query.append(name, String(value));
  }
  const search = query.size > 0 ? `?${query.toString()}` : "";
  let base = baseUrl;
  while (base.endsWith("/")) base = base.slice(0, -1);
  return `${base}${path}${search}`;
}

function isProblem(value: unknown): value is Problem {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { status?: unknown }).status === "number" &&
    typeof (value as { title?: unknown }).title === "string"
  );
}

/** Statuses that never carry a body. */
const NO_CONTENT = new Set([204, 205]);

/** The parsed JSON body, or NOT_JSON when the body is empty or is not JSON. */
const NOT_JSON = Symbol("not JSON");

function parseJson(text: string): unknown {
  if (text === "") return NOT_JSON;
  try {
    return JSON.parse(text);
  } catch {
    return NOT_JSON;
  }
}

export function createTransport(options: ClientOptions): Transport {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  return {
    async call<Result>(route: Route, input: CallInput | undefined, call: CallOptions = {}) {
      const where = `${route.method} ${route.path}`;
      const binary = route.body === "binary";
      const hasBody = input?.body !== undefined;
      let response: Response;
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        // Inside the try: an invalid header value or token is reported as an ApiError too.
        const headers = new Headers({ accept: "application/json, application/problem+json" });
        const token = typeof options.token === "function" ? options.token() : options.token;
        if (token !== undefined && token !== "") headers.set("authorization", `Bearer ${token}`);
        if (call.requestId !== undefined) headers.set("x-request-id", call.requestId);
        if (call.traceparent !== undefined) headers.set("traceparent", call.traceparent);
        for (const [name, value] of Object.entries({ ...input?.headers, ...call.headers })) {
          if (value !== undefined) headers.set(name, value);
        }
        if (hasBody) {
          headers.set("content-type", binary ? "application/octet-stream" : "application/json");
        }

        const timeout = AbortSignal.timeout(
          call.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        );
        const signal =
          call.signal === undefined ? timeout : AbortSignal.any([call.signal, timeout]);
        response = await fetchImpl(buildUrl(options.baseUrl, route, input), {
          method: route.method,
          headers,
          signal,
          ...(hasBody
            ? {
                body: binary
                  ? (input.body as NonNullable<RequestInit["body"]>)
                  : JSON.stringify(input.body),
              }
            : {}),
        });
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        throw new ApiError(
          `${where} failed: ${String(error)}`,
          0,
          undefined,
          call.requestId,
          error,
        );
      }
      const requestId = response.headers.get("x-request-id") ?? call.requestId ?? undefined;
      if (route.result === "binary" && route.statuses.includes(response.status)) {
        return bytes as Result;
      }
      const body = parseJson(new TextDecoder().decode(bytes));

      if (route.statuses.includes(response.status)) {
        if (NO_CONTENT.has(response.status)) return undefined as Result;
        if (body !== NOT_JSON) return body as Result;
        // A documented status without a JSON body: a proxy page, a truncated answer.
        throw new ApiError(
          `${where} answered ${response.status} without the JSON body the contract documents`,
          response.status,
          undefined,
          requestId,
        );
      }

      const problem = isProblem(body) ? body : undefined;
      const detail = problem?.detail ?? problem?.title ?? response.statusText;
      throw new ApiError(
        `${where} answered ${response.status}: ${detail}`,
        response.status,
        problem,
        requestId,
        undefined,
        retryAfter(response.headers),
      );
    },
  };
}
