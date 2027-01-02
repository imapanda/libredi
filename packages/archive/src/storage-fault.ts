import { ArchiveError } from "./archive.ts";

/**
 * The system's errors that are about where files are kept: a full or read-only disk, a disk or a
 * network share that fails, a folder the service may not use, too many open files. The same call may
 * work later. Not the codes that a socket gives too (`ETIMEDOUT`, `ENOTCONN`, `EHOSTDOWN`): alone,
 * they would be read as the archive's when it is the connection to the database that was lost.
 */
const STORAGE = new Set([
  "ENOSPC",
  "EDQUOT",
  "EROFS",
  "EIO",
  "ESTALE",
  "EACCES",
  "EPERM",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
]);

/** Calls of a connection, which fail with some of these codes as well. */
const OF_A_CONNECTION = new Set(["connect", "getaddrinfo", "socket"]);

/**
 * The code of an error that says that the archive cannot keep or give files now, or undefined for any
 * other error (a file that is missing or damaged, a bug): an errno thrown by a call to the system, or
 * `UNAVAILABLE` of an archive that says so itself, with the errno of its cause when it has one.
 */
export function storageFault(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { code, syscall, cause } = error as { code?: unknown; syscall?: unknown; cause?: unknown };
  if (error instanceof ArchiveError) {
    if ((code as string) !== "UNAVAILABLE") return undefined;
    // The archive says that it is its storage: whatever the system's word for it.
    const system = (cause as { code?: unknown } | undefined)?.code;
    return typeof system === "string" ? system : "UNAVAILABLE";
  }
  return typeof code === "string" &&
    typeof syscall === "string" &&
    !OF_A_CONNECTION.has(syscall) &&
    STORAGE.has(code)
    ? code
    : undefined;
}
