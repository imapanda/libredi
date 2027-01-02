/*
 * What the client does when a call fails: it makes again only what cannot be done twice, a few
 * times, later and later, and never sooner than the api asks (docs/operations.md, "Calls to the
 * api"). services/connectors/internal/intake follows the same rules in Go.
 */

export interface RetryOptions {
  /** Times a call is made in all, the first one included. Default 3; 1 never makes it again. */
  readonly attempts?: number;
  /** The first wait is at most this, and each one after may be twice as long. Default 250 ms. */
  readonly baseMs?: number;
  /**
   * Longest wait the api may ask for (`Retry-After`): for more, the call fails, and its caller
   * decides. Also the most that is added at random to what it asks for. Default 5 s.
   */
  readonly maxWaitMs?: number;
}

export type RetryPolicy = Required<RetryOptions>;

export const DEFAULT_RETRY: RetryPolicy = { attempts: 3, baseMs: 250, maxWaitMs: 5_000 };
export const NO_RETRY: RetryPolicy = { ...DEFAULT_RETRY, attempts: 1 };

/**
 * Why a call got no answer: the connection failed (`network`), the time limit passed (`timeout`), its
 * caller stopped it (`cancelled`), or it was not made (`refused`): the circuit breaker is open, its
 * service has too many under way, or a header of the call is not valid.
 */
export type NoAnswer = "network" | "timeout" | "cancelled" | "refused";

/** What a failed call tells of what may be done next. */
export interface Failure {
  /** HTTP status, or 0 when no answer arrived. */
  readonly status: number;
  /** The stable code of the problem document (`Problem.code`), when there is one. */
  readonly code: string | undefined;
  /** `Retry-After` of the answer, in seconds. */
  readonly retryAfterSeconds: number | undefined;
  readonly noAnswer: NoAnswer | undefined;
  /** The problem document, when the answer is one: the api itself refused. */
  readonly problem?: unknown;
}

/** Refusals made before any work: the same request can be sent again, whatever it is. */
const NOTHING_DONE: ReadonlySet<string> = new Set(["OVERLOADED", "SHUTTING_DOWN", "PARTNER_BUSY"]);

/** Whether the api refused before any work: a 429 too, whoever answers it. */
export const refusedBeforeWork = ({ status, code }: Failure): boolean =>
  status === 429 || (status === 503 && NOTHING_DONE.has(code ?? ""));

/**
 * Whether a call that failed so is worth making again. `repeatable`: making it twice does no more
 * than making it once, as a read, or an operation with its `Idempotency-Key`. For any other, only a
 * refusal that says that nothing was done: a connection cut in the middle does not tell whether the
 * change was made.
 *
 * A call that ran out of time is never made again, by the client or by the route of the api: what
 * it asked for may still be running, and asking once more is how a slow api becomes one that is down.
 */
export function canRetry(failure: Failure, repeatable: boolean): boolean {
  // A 429 without `Retry-After` does not say when: soon would be too soon.
  if (failure.status === 429) return failure.retryAfterSeconds !== undefined;
  if (refusedBeforeWork(failure)) return true;
  if (!repeatable || failure.code === "ROUTE_TIMEOUT") return false;
  return failure.noAnswer === "network" || failure.status === 502 || failure.status === 503;
}

/**
 * The wait before the next time, in milliseconds, or undefined when the api asks for a longer one
 * than the policy allows. At random between nothing and a bound that doubles, so that the clients
 * that failed together do not come back together, and on top of what the api asks for.
 */
export function waitBefore(
  failed: number,
  failure: Failure,
  policy: RetryPolicy,
  random: () => number,
): number | undefined {
  const asked = (failure.retryAfterSeconds ?? 0) * 1_000;
  if (asked > policy.maxWaitMs) return undefined;
  const bound = Math.min(policy.maxWaitMs, policy.baseMs * 2 ** (failed - 1));
  return Math.round(asked + random() * bound);
}

/**
 * What a failure says of the api, for the `judge` of a circuit breaker: that it is in trouble
 * (`failure`), that it works and refused this call (`answer`), or nothing (`unknown`). Only what
 * says that nobody is answered is a failure: no answer, a proxy that finds no replica, a database
 * that is down. What one caller can cause (a 500, a route that took too long, everything it may use
 * busy) is an answer: it must not stop the calls of everyone else.
 */
export function verdictOf(failure: Failure): "failure" | "answer" | "unknown" {
  if (failure.noAnswer === "cancelled" || failure.noAnswer === "refused") return "unknown";
  if (failure.noAnswer !== undefined) return "failure";
  switch (failure.code) {
    case "DATABASE_UNAVAILABLE":
      return "failure";
    case "SHUTTING_DOWN": // this replica; another one answers the next call
    case "INTERRUPTED":
      return "unknown";
  }
  // With a problem document, the api answers, whatever it refuses; without one, a proxy does.
  if (failure.status === 503) return failure.problem === undefined ? "failure" : "answer";
  return failure.status === 502 || failure.status === 504 ? "failure" : "answer";
}
