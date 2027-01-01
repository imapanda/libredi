import { ArchiveError } from "./archive.ts";

/**
 * The system's errors that are about where the files are kept, never about one of them: a full or
 * read-only disk, a disk or a network share that fails, a folder the service may not use, too many
 * open files. The same call may work later.
 */
const STORAGE = new Set([
  "ENOSPC",
  "EDQUOT",
  "EROFS",
  "EIO",
  "ESTALE",
  "ENOTCONN",
  "EHOSTDOWN",
  "ETIMEDOUT",
  "EACCES",
  "EPERM",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
]);

/**
 * The code of an error that says that the archive cannot keep or give files now, or undefined for any
 * other error (a file that is missing or damaged, a bug): an errno thrown by a call to the system, or
 * `UNAVAILABLE` of an archive that says so itself, with the errno of its cause when it has one.
 */
export function storageFault(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { code, syscall, cause } = error as { code?: unknown; syscall?: unknown; cause?: unknown };
  if (error instanceof ArchiveError) {
    return (code as string) === "UNAVAILABLE" ? (storageFault(cause) ?? "UNAVAILABLE") : undefined;
  }
  return typeof code === "string" && syscall !== undefined && STORAGE.has(code) ? code : undefined;
}
