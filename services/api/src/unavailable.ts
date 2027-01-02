import { storageFault } from "@libredi/archive";
import { databaseFault } from "@libredi/db";

/**
 * What the api depends on and that fails for now: nothing is wrong with the request, and the same one
 * may work in a moment (docs/failure-modes.md). Answered with 503 and Retry-After rather than 500, so
 * that a client (the connectors, an ERP, a script) sends it again by itself.
 */
export interface Unavailable {
  readonly dependency: "database" | "archive";
  /** For the log: how it fails, a word of the code or the system's own code (ENOSPC). */
  readonly fault: string;
  /** For the caller. */
  readonly detail: string;
}

const DATABASE =
  "The database cannot be used now: the request was not answered, and a change it asked for may or may not have been recorded. Send it again in a moment, with the same Idempotency-Key when it has one.";
const ARCHIVE =
  "The archive cannot keep or give files now (its disk may be full): nothing was recorded. Send the request again in a moment.";

/** What is unavailable, when that is why `error` was thrown. */
export function unavailable(error: unknown): Unavailable | undefined {
  // The archive is the only folder the api writes.
  const storage = storageFault(error);
  if (storage !== undefined) return { dependency: "archive", fault: storage, detail: ARCHIVE };
  const fault = databaseFault(error);
  return fault === undefined ? undefined : { dependency: "database", fault, detail: DATABASE };
}

/**
 * Seconds a caller is asked to wait: not the same for all, so that those refused together do not
 * come back together on a database that has just started.
 */
export const retryAfterSeconds = (random: () => number = Math.random): number =>
  5 + Math.floor(random() * 11);
