import { ApiError } from "@libredi/api-client";

/*
 * When a read that failed is tried again by itself. The proxy limits the requests of an address,
 * and the api some routes of a token: 429, with the seconds to wait. Several people behind one
 * address reach it by opening their pages together, and the page must fill rather than stay
 * with an empty list.
 */

/** The longest wait a page makes by itself: beyond it, the person is told. */
const MOST_SECONDS = 30;

export function retries(count: number, error: unknown): boolean {
  if (!(error instanceof ApiError)) return count < 2;
  if (error.status === 429) return count < 3 && (error.retryAfterSeconds ?? 0) <= MOST_SECONDS;
  // Any other refusal would be the same again.
  return !(error.status >= 400 && error.status < 500) && count < 2;
}

/**
 * As long as a 429 or a 503 says, within what a page waits, or else a second, two, four. Spread over
 * half as much again, so that the consoles refused together do not come back together.
 */
export function retryDelay(count: number, error: unknown, random = Math.random()): number {
  const limited = error instanceof ApiError && [429, 503].includes(error.status);
  const asked = limited ? error.retryAfterSeconds : undefined;
  const seconds = Math.min(Math.max(asked ?? 2 ** count, 1), MOST_SECONDS);
  return Math.round(seconds * 1_000 * (1 + random / 2));
}

/** Whether what was asked may have been done all the same: no answer, or an api in trouble. */
export const isUnknownOutcome = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 0 || error.status >= 500);
