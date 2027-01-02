import { ApiError, isTemporary } from "@libredi/api-client";

/** How often the console asks again an api that could not answer. */
export const READ_AGAIN_MS = 15_000;
/** Longest it waits when the api asks for longer. */
const LONGEST_MS = 5 * 60_000;

/**
 * How much later than that, one console with another: those refused together, behind one address, do
 * not come back together. The same as long as the page is open, as a wait that changes starts again.
 */
const SPREAD = 1 + Math.random() / 2;

/**
 * When to read again after an error, in milliseconds: after a while, or after the wait the api asked
 * for, when it could not answer; never after a refusal, which would be the same.
 */
export function readAgainAfter(error: unknown, spread = SPREAD): number | false {
  if (!isTemporary(error)) return false;
  const asked = error instanceof ApiError ? (error.retryAfterSeconds ?? 0) * 1_000 : 0;
  return Math.round(Math.min(Math.max(READ_AGAIN_MS, asked), LONGEST_MS) * spread);
}
