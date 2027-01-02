import { AsyncLocalStorage } from "node:async_hooks";
import { inParallel } from "./in-parallel.ts";
import type { Archive } from "./ports.ts";

/** Files looked for at the same time, at the end of a job. */
const LOOKS_AT_ONCE = 16;

/** Files of a job left the archive before it ended: the job fails, and is tried again. */
export class ArchiveFilesGone extends Error {
  override readonly name = "ArchiveFilesGone";
}

/**
 * Checks, before the transaction of a job commits, that the files it stored or read are still in
 * the archive. Retention (packages/db 0021) may remove a file whose bytes a job is storing again:
 * the archive sees them there and skips the write, then the file goes before the job records its
 * row. The row cancels a removal still planned, and is refused while one is under way; this covers
 * a removal that ended in between. The job then fails with {@link ArchiveFilesGone}: nothing of it
 * is kept, and its next attempt stores the bytes, which are no longer there. Only the addresses of
 * the files are kept while the job runs: with their bytes, a job would hold several times the file
 * it is about, 10,000 documents and what the mappings made of them included.
 */
export function guardArchive(archive: Archive): {
  readonly archive: Archive;
  run<T>(work: () => Promise<T>): Promise<T>;
} {
  const files = new AsyncLocalStorage<Set<string>>();
  const { has, size } = archive;
  return {
    archive: {
      async put(bytes) {
        const sha256 = await archive.put(bytes);
        files.getStore()?.add(sha256);
        return sha256;
      },
      async get(sha256) {
        const bytes = await archive.get(sha256);
        files.getStore()?.add(sha256);
        return bytes;
      },
      ...(has === undefined ? {} : { has: has.bind(archive) }),
      ...(size === undefined
        ? {}
        : {
            async size(sha256: string) {
              const bytes = await size.call(archive, sha256);
              if (bytes !== undefined) files.getStore()?.add(sha256);
              return bytes;
            },
          }),
    },
    async run(work) {
      const touched = new Set<string>();
      const result = await files.run(touched, work);
      if (has === undefined) return result;
      const there = await inParallel(touched, LOOKS_AT_ONCE, (sha256) => has.call(archive, sha256));
      const gone = there.filter((found) => !found).length;
      if (gone > 0) {
        throw new ArchiveFilesGone(
          `${gone} of the ${touched.size} files of the job left the archive before it ended: it is tried again`,
        );
      }
      return result;
    },
  };
}
