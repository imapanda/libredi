import { AsyncLocalStorage } from "node:async_hooks";
import type { Archive } from "./ports.ts";

/**
 * The files a job stores or reads, stored again before its transaction commits when they are no
 * longer in the archive. Retention (packages/db 0021) may remove a file whose bytes a job is
 * storing again: the archive sees them there and skips the write, then the file goes before the
 * job records its row. The row cancels a removal still planned, and is refused while one is under
 * way; this covers a removal that ended in between. Storing bytes that are there is a no-op.
 */
export function guardArchive(archive: Archive): {
  readonly archive: Archive;
  run<T>(work: () => Promise<T>): Promise<T>;
} {
  const files = new AsyncLocalStorage<Map<string, Uint8Array>>();
  return {
    archive: {
      async put(bytes) {
        const sha256 = await archive.put(bytes);
        files.getStore()?.set(sha256, bytes);
        return sha256;
      },
      async get(sha256) {
        const bytes = await archive.get(sha256);
        files.getStore()?.set(sha256, bytes);
        return bytes;
      },
      ...(archive.has === undefined ? {} : { has: archive.has.bind(archive) }),
    },
    async run(work) {
      const touched = new Map<string, Uint8Array>();
      const result = await files.run(touched, work);
      for (const [sha256, bytes] of touched) {
        if (!((await archive.has?.(sha256)) ?? false)) await archive.put(bytes);
      }
      return result;
    },
  };
}
