import { ArchiveError, storageFault } from "@libredi/archive";
import { Outage, PermanentError, UnavailableError } from "@libredi/queue";
import type { Archive } from "./ports.ts";

/*
 * What a failure of the archive means for the job that met it (docs/failure-modes.md):
 *
 * - the archive itself does not take or give files (a full disk, a folder that went): the job waits
 *   for it, without spending its attempts (ArchiveUnavailable);
 * - one file is missing or damaged: no retry brings it back. The job is tried until its third
 *   attempt, in case a shared folder shows it late, then its message fails, and says to restore the
 *   file;
 * - anything else is a failure as any other, whose attempts count.
 */

/** The archive cannot be read or written now. Its code is the system's: ENOSPC, EROFS, EIO... */
export class ArchiveUnavailable extends UnavailableError {
  override readonly name = "ArchiveUnavailable";
  readonly code: string;

  constructor(code: string, cause?: unknown, downForSeconds?: number) {
    super(
      `the archive cannot be used (${code})${cause instanceof Error ? `: ${cause.message}` : ""}`,
      { cause, ...(downForSeconds === undefined ? {} : { downForSeconds }) },
    );
    this.code = code;
  }
}

/** A file of the message that the archive has lost, or holds damaged. */
export class ArchiveFileLost extends Error {
  override readonly name = "ArchiveFileLost";
  readonly code: "ARCHIVE_FILE_MISSING" | "ARCHIVE_FILE_DAMAGED";

  constructor(cause: ArchiveError) {
    super(cause.message, { cause });
    this.code = cause.code === "CORRUPTED" ? "ARCHIVE_FILE_DAMAGED" : "ARCHIVE_FILE_MISSING";
  }
}

/** The names of the permanent failures of a lost file, which open the reason of their letter. */
export const LOST_FILES = {
  ArchiveFileMissing: "ARCHIVE_FILE_MISSING",
  ArchiveFileDamaged: "ARCHIVE_FILE_DAMAGED",
} as const;

class FileGivenUp extends PermanentError {
  override readonly name: keyof typeof LOST_FILES;
  readonly code: string;

  constructor(lost: ArchiveFileLost) {
    super(lost.message, { cause: lost });
    this.name = lost.code === "ARCHIVE_FILE_DAMAGED" ? "ArchiveFileDamaged" : "ArchiveFileMissing";
    this.code = lost.code;
  }
}

/** The attempt of a job at which a file the archive does not have is given up. */
export const LOST_FILE_ATTEMPT = 3;

/** What a job throws for `error` at this attempt: a file still lost at the third is given up. */
export const afterTries = (error: unknown, attempt: number): unknown =>
  error instanceof ArchiveFileLost && attempt >= LOST_FILE_ATTEMPT ? new FileGivenUp(error) : error;

function meaningOf(error: unknown, outage: Outage): unknown {
  const fault = error instanceof ArchiveUnavailable ? error.code : storageFault(error);
  if (fault !== undefined) return new ArchiveUnavailable(fault, error, outage.lasts());
  outage.over(); // it answered: about this file
  return error instanceof ArchiveError && (error.code === "NOT_FOUND" || error.code === "CORRUPTED")
    ? new ArchiveFileLost(error)
    : error;
}

/**
 * The archive as the jobs use it: its failures say what becomes of the job. Reading and storing first
 * ask whether the job must stop (its time limit, a lost lease), so that a job of many files stops
 * between two of them; looking for a file does not, since a job that leaves its next step to another
 * job looks for what it stored before it commits.
 */
export function jobArchive(archive: Archive, signal: () => AbortSignal | undefined): Archive {
  // Of writing and of reading apart: a full disk still gives its files.
  const outages = { write: new Outage(), read: new Outage() };
  const step = async <T>(call: () => Promise<T>, outage = outages.read): Promise<T> => {
    try {
      const result = await call();
      outage.over();
      return result;
    } catch (error) {
      throw meaningOf(error, outage);
    }
  };
  const { has, size } = archive;
  return {
    put: async (bytes) => {
      signal()?.throwIfAborted();
      return step(() => archive.put(bytes), outages.write);
    },
    get: async (sha256) => {
      signal()?.throwIfAborted();
      return step(() => archive.get(sha256));
    },
    ...(has === undefined ? {} : { has: (sha256) => step(() => has.call(archive, sha256)) }),
    ...(size === undefined ? {} : { size: (sha256) => step(() => size.call(archive, sha256)) }),
  };
}
