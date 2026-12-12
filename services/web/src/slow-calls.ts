/**
 * How long the console waits for the calls the api gives 120 seconds (`SLOW_ROUTE_TIMEOUT_MS` of
 * services/api/src/limits.ts): the promotion check, the promotion and sample validation, which run
 * every fixture in the translator (#590). A little longer than the api, so that the api's own
 * answer, even a timeout, arrives first. Other calls keep the client's 10 seconds.
 */
export const SLOW_CALL = { timeoutMs: 125_000 } as const;
