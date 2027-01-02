/**
 * The api has as much work of one kind as it takes at once (HTTP 503), and refused this one before it
 * began: as at the door (admission.ts), the code says so, and the same request can be sent again.
 * Never thrown once something was done that stays.
 */
export abstract class Busy extends Error {
  readonly statusCode = 503;
  /** The problem document shows the message: it tells the caller what to do. */
  readonly expose = true;
  readonly problemCode = "OVERLOADED";
  /** At random, for those refused together not to come back together. */
  readonly retryAfterSeconds = 1 + Math.floor(Math.random() * 3);
}
