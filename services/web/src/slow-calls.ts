/**
 * How long the console waits for the calls that take longer than the client's 10 seconds (#590),
 * a little longer than the api allows them, so that the api's own answer, even a timeout,
 * arrives first:
 * - the promotion check and the promotion, which run every fixture in the translator: the api
 *   gives them 120 seconds (`SLOW_ROUTE_TIMEOUT_MS` of services/api/src/limits.ts);
 * - sample validation, which the api gives its default 30 seconds (`routeTimeoutMs`).
 * - the bulk replay, up to 100 messages in one request: a lost answer leaves its outcome unknown;
 * - the files, whose whole body counts in the limit.
 * Other calls keep the client's 10 seconds.
 */
export const SLOW_CALL = { timeoutMs: 125_000 } as const;
/** A file of 50 MiB, the largest the intake takes, on a line of 2 Mbit/s: 10 seconds ask 42. */
export const FILE_CALL = { timeoutMs: 240_000 } as const;
export const SAMPLE_CALL = { timeoutMs: 35_000 } as const;
