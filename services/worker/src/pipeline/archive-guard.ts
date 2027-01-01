import { AsyncLocalStorage } from "node:async_hooks";
import type { Archive } from "./ports.ts";

/** Bytes of files a job keeps to store them again. */
const KEPT_BYTES = 32 * 1024 * 1024;

/** A file the job stored or read is gone, and its bytes were not kept: the job is tried again. */
export class ArchiveFileGone extends Error {
  override readonly name = "ArchiveFileGone";
}

/**
 * The files a job stores or reads, stored again before its transaction commits when they are no
 * longer in the archive. Retention (packages/db 0021) may remove a file whose bytes a job is
 * storing again: the archive sees them there and skips the write, then the file goes before the
 * job records its row. The row cancels a removal still planned, and is refused while one is under
 * way; this covers a removal that ended in between. Storing bytes that are there is a no-op.
 *
 * A job keeps the first `keptBytes` of them, not all: one that writes thousands of files would
 * hold them all in memory until it ends. Of the others it keeps the address; if one of those is
 * gone, which takes a removal of the same content during the job, the job fails with
 * {@link ArchiveFileGone}, its transaction rolls back, and the next attempt stores it again.
 */
export function guardArchive(
  archive: Archive,
  keptBytes = KEPT_BYTES,
): {
  readonly archive: Archive;
  run<T>(work: () => Promise<T>): Promise<T>;
} {
  interface Touched {
    readonly files: Map<string, Uint8Array | null>;
    left: number;
  }
  const jobs = new AsyncLocalStorage<Touched>();
  const has = archive.has?.bind(archive);
  const touch = (sha256: string, bytes: Uint8Array) => {
    const job = jobs.getStore();
    if (job === undefined || job.files.has(sha256)) return;
    // An archive that cannot say what it holds is given every file again: they are all kept.
    const keep = has === undefined || bytes.byteLength <= job.left;
    if (keep) job.left -= bytes.byteLength;
    job.files.set(sha256, keep ? bytes : null);
  };
  return {
    archive: {
      async put(bytes) {
        const sha256 = await archive.put(bytes);
        touch(sha256, bytes);
        return sha256;
      },
      async get(sha256) {
        const bytes = await archive.get(sha256);
        touch(sha256, bytes);
        return bytes;
      },
      ...(has === undefined ? {} : { has }),
    },
    async run(work) {
      const job: Touched = { files: new Map(), left: keptBytes };
      const result = await jobs.run(job, work);
      for (const [sha256, bytes] of job.files) {
        if ((await has?.(sha256)) ?? false) continue;
        if (bytes === null) {
          throw new ArchiveFileGone(
            `a file the job stored or read is no longer in the archive (${sha256.slice(0, 12)}...)`,
          );
        }
        await archive.put(bytes);
      }
      return result;
    },
  };
}
