import type { Components } from "@libredi/contracts/api";
import {
  canRetry,
  DEFAULT_RETRY,
  type Failure,
  NO_RETRY,
  type NoAnswer,
  type RetryOptions,
  type RetryPolicy,
  refusedBeforeWork,
  verdictOf,
  waitBefore,
} from "./retry.ts";

export type Problem = Components["schemas"]["Problem"];

/**
 * Stands between the client and an api that keeps failing, such as the `Circuit` of
 * @libredi/service-kit: `run` makes the call, or throws without making it. For a service, which many
 * callers wait behind: one breaker for all the clients it creates, with `judgeApi`.
 */
export interface Breaker {
  run<T>(call: () => Promise<T>): Promise<T>;
}

export interface ClientOptions {
  /** Where the API is mounted, for example "/api" in a browser or "http://proxy/api". */
  readonly baseUrl: string;
  /** API token sent as a bearer token; a function is read again before each call. */
  readonly token?: string | (() => string | undefined);
  /**
   * Defaults to the global fetch. Tests and server-side callers pass their own. An error it throws
   * with `notSent: true` is a call that never left, which says nothing of the api.
   */
  readonly fetch?: typeof fetch;
  /**
   * Longest time a call takes, 10 s by default: its answer is read by then, whatever the times it
   * was made and the waits between them.
   */
  readonly timeoutMs?: number;
  /**
   * When a call that failed is made again (retry.ts); `false` for never. By default up to twice
   * more, for a read, for an operation with its Idempotency-Key, and after a refusal that says that
   * nothing was done.
   */
  readonly retry?: RetryOptions | false;
  readonly breaker?: Breaker;
  /**
   * Gives up every call of this client once it is aborted, as `signal` does for one call: whoever
   * the client was made for has left, which says nothing of the api.
   */
  readonly signal?: AbortSignal;
  /** For the tests: numbers from 0 to 1. */
  readonly random?: () => number;
}

export interface CallOptions {
  readonly signal?: AbortSignal;
  /** Sent as X-Request-Id, so that a call can be found in the logs of the api. */
  readonly requestId?: string;
  /** W3C trace context of the caller, propagated to the api. */
  readonly traceparent?: string;
  /** Instead of the client's. */
  readonly timeoutMs?: number;
  /** Instead of the client's: `false` when its caller makes the call again itself. */
  readonly retry?: RetryOptions | false;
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
  /** It takes an Idempotency-Key: made twice with the same one, it is done once. */
  readonly idempotent?: true;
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

/** What else is known of a call that failed. */
export interface ApiErrorDetails {
  readonly retryAfterSeconds?: number | undefined;
  readonly noAnswer?: NoAnswer | undefined;
  readonly attempts?: number | undefined;
  /** An earlier time of the call may have done what it asked for. */
  readonly doubt?: boolean | undefined;
}

/** A call that failed: an error status, or no answer. */
export class ApiError extends Error implements Failure {
  override readonly name = "ApiError";
  /** HTTP status, or 0 when no response arrived. */
  readonly status: number;
  /** The problem document of the response, when it sent one. */
  readonly problem: Problem | undefined;
  readonly requestId: string | undefined;
  /** Seconds the api asked to wait before the call is made again, when it did (`Retry-After`). */
  readonly retryAfterSeconds: number | undefined;
  /** Why there is no answer, when the status is 0. */
  readonly noAnswer: NoAnswer | undefined;
  /** Times the call was made: 0 when the breaker did not let it go. */
  readonly attempts: number;
  /** An earlier time of the call may have done what it asked for, its answer lost. */
  readonly doubt: boolean;

  constructor(
    message: string,
    status: number,
    problem?: Problem,
    requestId?: string,
    cause?: unknown,
    details: ApiErrorDetails = {},
  ) {
    super(message, { cause });
    this.status = status;
    this.problem = problem;
    this.requestId = requestId;
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.noAnswer = details.noAnswer ?? (status === 0 ? "network" : undefined);
    this.attempts = details.attempts ?? 1;
    this.doubt = details.doubt ?? false;
  }

  /**
   * The reason, for a program: the stable code of the api (`Problem.code` of the contract), which
   * does not change when the words do.
   */
  get code(): string | undefined {
    return this.problem?.code;
  }
}

/**
 * Whether the api surely did nothing of a call that failed: it refused it before any work, or the
 * call was not made. For a change, whose caller must otherwise look at what is there.
 */
export const nothingWasDone = (error: unknown): boolean =>
  error instanceof ApiError &&
  !error.doubt &&
  (error.noAnswer === "refused" || refusedBeforeWork(error));

/** What an error of a call says of the api: the `judge` of a circuit breaker (retry.ts). */
export const judgeApi = (error: unknown): "failure" | "answer" | "unknown" =>
  error instanceof ApiError ? verdictOf(error) : "unknown";

/** Answers that say "not now": the request is not the cause. */
const TEMPORARY = new Set([408, 429, 502, 503, 504]);

/**
 * Whether the same call may work in a moment: the api did not answer, is busy, or cannot use what it
 * needs (docs/failure-modes.md). A read can be made again at once it is; a change that got no answer
 * may have been made all the same, and is repeated only with the same `Idempotency-Key`.
 */
export function isTemporary(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status !== 0) return TEMPORARY.has(error.status);
  // A call that was not made for its own fault, such as a token that is no header, never works.
  return error.noAnswer !== "refused" || error.retryAfterSeconds !== undefined;
}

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

/** Made for a call whose caller gave none, so that it can be made again; the api knows it for a day. */
function newIdempotencyKey(): string {
  // Not randomUUID, which a browser gives to a page on HTTPS only.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `call-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

const IDEMPOTENCY_KEY = "idempotency-key";

/** Resolves after `ms`, or rejects as soon as the signal is aborted. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}

/** What a breaker throws instead of making the call, such as a CircuitOpenError. */
function secondsLeft(refusal: unknown): number | undefined {
  const ms = (refusal as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
  return typeof ms === "number" && ms > 0 ? Math.ceil(ms / 1_000) : undefined;
}

export function createTransport(options: ClientOptions): Transport {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const random = options.random ?? Math.random;

  return {
    async call<Result>(route: Route, input: CallInput | undefined, call: CallOptions = {}) {
      const where = `${route.method} ${route.path}`;
      const retry = call.retry ?? options.retry;
      const policy: RetryPolicy = retry === false ? NO_RETRY : { ...DEFAULT_RETRY, ...retry };
      const timeoutMs = call.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const deadline = performance.now() + timeoutMs;
      const timeout = AbortSignal.timeout(timeoutMs);
      const callers = [call.signal, options.signal].filter((given) => given !== undefined);
      const signal = callers.length === 0 ? timeout : AbortSignal.any([...callers, timeout]);

      let doubt = false;

      const unanswered = (error: unknown, noAnswer: NoAnswer, attempts: number) =>
        new ApiError(`${where} failed: ${String(error)}`, 0, undefined, call.requestId, error, {
          noAnswer,
          attempts,
          doubt,
          retryAfterSeconds: noAnswer === "refused" ? secondsLeft(error) : undefined,
        });

      let request: RequestInit;
      let url: string;
      try {
        const headers = headersOf(options, route, input, call);
        request = { method: route.method, headers, signal, ...bodyOf(route, input) };
        url = buildUrl(options.baseUrl, route, input);
      } catch (error) {
        // An invalid header value or token: reported as an ApiError too.
        throw unanswered(error, "refused", 0);
      }

      const whyNot = (error: unknown): NoAnswer => {
        if (callers.some((given) => given.aborted)) return "cancelled";
        if ((error as { notSent?: unknown } | null)?.notSent === true) return "refused";
        return timeout.aborted ? "timeout" : "network";
      };

      /** Makes the call once. */
      const once = async (attempts: number): Promise<Result> => {
        let response: Response;
        let bytes: Uint8Array<ArrayBuffer>;
        try {
          response = await fetchImpl(url, request);
          bytes = new Uint8Array(await response.arrayBuffer());
        } catch (error) {
          throw unanswered(error, whyNot(error), attempts);
        }
        return resultOf<Result>(route, where, response, bytes, {
          requestId: call.requestId,
          attempts,
          doubt,
        });
      };

      const repeatable = route.method === "GET" || route.idempotent === true;
      let failure: ApiError | undefined;
      for (let attempt = 1; ; attempt++) {
        let made = false;
        const attemptOnce = () => {
          made = true;
          return once(attempt);
        };
        try {
          return await (options.breaker === undefined
            ? attemptOnce()
            : options.breaker.run(attemptOnce));
        } catch (error) {
          // The breaker opened on this very call: what the api answered says more.
          if (!made) throw failure ?? unanswered(error, "refused", 0);
          if (!(error instanceof ApiError) || attempt >= policy.attempts) throw error;
          if (!canRetry(error, repeatable)) throw error;
          failure = error;
          doubt ||= !refusedBeforeWork(error);
          const wait = waitBefore(attempt, error, policy, random);
          // The time that is left must allow for the wait: the failure is worth more than a timeout.
          if (wait === undefined || performance.now() + wait >= deadline) throw error;
          try {
            await pause(wait, signal);
          } catch {
            // There was time enough: its caller left.
            throw unanswered(signal.reason, "cancelled", attempt);
          }
        }
      }
    },
  };
}

function headersOf(
  options: ClientOptions,
  route: Route,
  input: CallInput | undefined,
  call: CallOptions,
): Headers {
  const headers = new Headers({ accept: "application/json, application/problem+json" });
  const token = typeof options.token === "function" ? options.token() : options.token;
  if (token !== undefined && token !== "") headers.set("authorization", `Bearer ${token}`);
  if (call.requestId !== undefined) headers.set("x-request-id", call.requestId);
  if (call.traceparent !== undefined) headers.set("traceparent", call.traceparent);
  for (const [name, value] of Object.entries({ ...input?.headers, ...call.headers })) {
    if (value !== undefined) headers.set(name, value);
  }
  if (route.idempotent === true && !headers.has(IDEMPOTENCY_KEY)) {
    headers.set(IDEMPOTENCY_KEY, newIdempotencyKey());
  }
  if (input?.body !== undefined) {
    headers.set(
      "content-type",
      route.body === "binary" ? "application/octet-stream" : "application/json",
    );
  }
  return headers;
}

type Body = NonNullable<RequestInit["body"]>;

function bodyOf(route: Route, input: CallInput | undefined): { body?: Body } {
  if (input?.body === undefined) return {};
  return { body: route.body === "binary" ? (input.body as Body) : JSON.stringify(input.body) };
}

/** The result of an answer, or the ApiError it is. */
function resultOf<Result>(
  route: Route,
  where: string,
  response: Response,
  bytes: Uint8Array<ArrayBuffer>,
  call: {
    readonly requestId: string | undefined;
    readonly attempts: number;
    readonly doubt: boolean;
  },
): Result {
  const { attempts, doubt } = call;
  const requestId = response.headers.get("x-request-id") ?? call.requestId;
  const documented = route.statuses.includes(response.status);
  if (route.result === "binary" && documented) return bytes as Result;
  const body = parseJson(new TextDecoder().decode(bytes));

  if (documented) {
    if (NO_CONTENT.has(response.status)) return undefined as Result;
    if (body !== NOT_JSON) return body as Result;
    // A documented status without a JSON body: a proxy page, a truncated answer.
    throw new ApiError(
      `${where} answered ${response.status} without the JSON body the contract documents`,
      response.status,
      undefined,
      requestId,
      undefined,
      { attempts, doubt },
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
    { retryAfterSeconds: retryAfter(response.headers), attempts, doubt },
  );
}
