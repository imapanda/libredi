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

/** As long as the answer says, a little apart from the other reads that wait too. */
export function retryDelay(count: number, error: unknown, random = Math.random()): number {
  const asked = error instanceof ApiError ? error.retryAfterSeconds : undefined;
  return asked === undefined
    ? Math.min(1_000 * 2 ** count, 30_000)
    : asked * 1_000 + Math.round(random * 500);
}
