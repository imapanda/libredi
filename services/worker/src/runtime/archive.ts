import { open, opendir } from "node:fs/promises";
import { join } from "node:path";
import { ArchiveError, FilesystemArchive } from "@libredi/archive";
import { ArchiveUnavailable } from "../pipeline/job-archive.ts";
import type { Archive } from "../pipeline/ports.ts";

/** How many other files are tried, when one cannot be read. */
const OTHERS = 3;

/** What can be found in the archive of `root`: nothing, files that cannot be read, or one that can. */
async function others(root: string, except: string): Promise<"none" | "unreadable" | "readable"> {
  let tried = 0;
  try {
    for await (const entry of await opendir(join(root, "objects"), { recursive: true })) {
      if (!entry.isFile() || entry.name === except) continue;
      tried += 1;
      try {
        const file = await open(join(entry.parentPath, entry.name), "r");
        try {
          await file.read(new Uint8Array(1), 0, 1, 0);
          return "readable";
        } finally {
          await file.close();
        }
      } catch {
        if (tried === OTHERS) break;
      }
    }
  } catch {
    // The folder itself cannot be listed: nothing of it can be read.
  }
  return tried === 0 ? "none" : "unreadable";
}

/** The system's code of an error of the archive, its own or that of its cause. */
function systemCode(error: unknown): string | undefined {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  const found = error instanceof ArchiveError ? cause?.code : code;
  return typeof found === "string" ? found : undefined;
}

/** Codes that a read gives for one bad sector, or for one file restored with another owner, too. */
const OF_ONE_FILE = new Set(["EIO", "EACCES", "EPERM"]);

/**
 * The archive of #229 on the shared folder, as the pipeline's port, with two things only the folder
 * can tell, when a file cannot be read:
 *
 * - **An archive that holds no other file** has not lost this one: a job asks for files that were
 *   stored before it was sent, so its folder is not the one (a volume that is not mounted). The jobs
 *   wait (`ARCHIVE_EMPTY`), rather than fail each message.
 * - **A file that cannot be read while another can** is damaged, as one whose bytes changed: its
 *   message fails and says to restore it, rather than wait for days for a disk that works.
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
        const code = systemCode(error);
        const missing =
          code === "ENOENT" || (error instanceof ArchiveError && error.code === "NOT_FOUND");
        if (missing && (await others(root, sha256)) === "none") {
          throw new ArchiveUnavailable("ARCHIVE_EMPTY", error);
        }
        if (
          code !== undefined &&
          OF_ONE_FILE.has(code) &&
          (await others(root, sha256)) === "readable"
        ) {
          throw new ArchiveError(
            "CORRUPTED",
            `Object ${sha256} cannot be read (${code}), while others can`,
            sha256,
          );
        }
        throw error;
      }
    },
    has: (sha256) => archive.has(sha256),
    size: async (sha256) => (await archive.stat(sha256))?.size,
  };
}
