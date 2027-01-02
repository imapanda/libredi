import { ApiError, nothingWasDone } from "@libredi/api-client";

/*
 * What a page says of a change that failed. When a read is made again: by the client of the api
 * itself for what passes in a moment (packages/api-client/src/retry.ts), and by the page later
 * (recovery.ts).
 */

/** Whether what was asked may have been done all the same: no answer, or an api in trouble. */
export const isUnknownOutcome = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.status === 0 || error.status >= 500) &&
  !nothingWasDone(error);
