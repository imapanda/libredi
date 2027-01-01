import { opendir } from "node:fs/promises";
import { join } from "node:path";
import { ArchiveError, FilesystemArchive } from "@libredi/archive";
import { ArchiveUnavailable } from "../pipeline/job-archive.ts";
import type { Archive } from "../pipeline/ports.ts";

/** Whether the archive in `root` holds no object at all, or is no longer there. */
async function holdsNothing(root: string): Promise<boolean> {
  try {
    for await (const _folder of await opendir(join(root, "objects"))) return false;
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

/**
 * The archive of #229 on the shared folder, as the pipeline's port. A job asks for files that were
 * stored before it was sent: an archive that holds nothing at all has not lost one of them, its folder
 * is not the one (a volume that is not mounted). The jobs then wait, rather than fail each message.
 */
export async function folderArchive(root: string): Promise<Archive> {
  const archive = await FilesystemArchive.open(root);
  return {
    async put(bytes) {
      return (await archive.put(bytes)).sha256;
    },
    async get(sha256) {
      try {
        return await archive.get(sha256);
      } catch (error) {
        if (
          error instanceof ArchiveError &&
          error.code === "NOT_FOUND" &&
          (await holdsNothing(root))
        ) {
          throw new ArchiveUnavailable("ARCHIVE_EMPTY", error);
        }
        throw error;
      }
    },
    has: (sha256) => archive.has(sha256),
  };
}
