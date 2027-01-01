import { ArchiveError } from "@libredi/archive";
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

/**
 * The errors of a file system that does not take or give files: the disk, never the request. The
 * archive is the only folder the api writes.
 */
const STORAGE = new Set([
  "ENOSPC",
  "EDQUOT",
  "EROFS",
  "EIO",
  "ESTALE",
  "ENOTCONN",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
]);

const DATABASE =
  "The database cannot be used now: nothing was read, and a change may or may not have been recorded. Send the request again in a moment, with the same Idempotency-Key when it has one.";
const ARCHIVE =
  "The archive cannot keep or give files now (its disk may be full): nothing was recorded. Send the request again in a moment.";

/** What is unavailable, when that is why `error` was thrown. */
export function unavailable(error: unknown): Unavailable | undefined {
  const { code, cause, syscall } = (error ?? {}) as {
    code?: unknown;
    cause?: unknown;
    syscall?: unknown;
  };
  // A code the archive gives when its storage does not answer, with the system's error as cause.
  if (error instanceof ArchiveError) {
    if ((code as string) !== "UNAVAILABLE") return undefined;
    const system = (cause as { code?: unknown } | undefined)?.code;
    return {
      dependency: "archive",
      fault: typeof system === "string" ? system : "UNAVAILABLE",
      detail: ARCHIVE,
    };
  }
  if (typeof code === "string" && syscall !== undefined && STORAGE.has(code)) {
    return { dependency: "archive", fault: code, detail: ARCHIVE };
  }
  const fault = databaseFault(error);
  return fault === undefined ? undefined : { dependency: "database", fault, detail: DATABASE };
}

/**
 * Seconds a caller is asked to wait: not the same for all, so that those refused together do not
 * come back together on a database that has just started.
 */
export const retryAfterSeconds = (random: () => number = Math.random): number =>
  5 + Math.floor(random() * 11);
