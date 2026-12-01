import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

/** A file of the archive, named by the SHA-256 of its bytes. */
export interface ArchiveReference {
  readonly sha256: string;
  readonly size: number;
}

/** The archive does not answer: the disk, the volume or the network failed. */
export class ArchiveUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`The archive does not answer: ${String(cause)}`, { cause });
    this.name = "ArchiveUnavailableError";
  }
}

/** The bytes of a file do not hash to its name: the archive is damaged. */
export class ArchiveCorruptedError extends Error {
  constructor(sha256: string) {
    super(`The archive file ${sha256} does not match its SHA-256.`);
    this.name = "ArchiveCorruptedError";
  }
}

/** The file is larger than the caller accepts. */
export class ArchiveTooLargeError extends Error {
  readonly size: number;
  readonly limit: number;

  constructor(size: number, limit: number) {
    super(`The archive file is ${size} bytes, more than the ${limit} accepted.`);
    this.name = "ArchiveTooLargeError";
    this.size = size;
    this.limit = limit;
  }
}

/**
 * What the translator needs of the content-addressed archive: files are read and written by the
 * SHA-256 of their bytes, never changed (the same bytes again give the same file), and checked
 * when they are read. The shared drivers of the archive (filesystem and S3) will implement this;
 * until then {@link createFileArchive} does, in the same layout.
 */
export interface Archive {
  /**
   * The bytes of the file, or undefined when there is none. Throws {@link ArchiveTooLargeError}
   * above `maxBytes`, {@link ArchiveCorruptedError} when the bytes are not those of the name, and
   * {@link ArchiveUnavailableError} when the archive fails.
   */
  get(sha256: string, maxBytes: number): Promise<Uint8Array | undefined>;
  /** Stores the bytes, unless the archive has them, and returns their reference. */
  put(bytes: Uint8Array): Promise<ArchiveReference>;
}

export const sha256Of = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Flushes a folder's list of names to disk, so that a new name survives a crash. */
async function syncDirectory(path: string): Promise<void> {
  const folder = await open(path, "r").catch(() => undefined);
  if (!folder) return;
  try {
    await folder.sync();
  } catch {
    // Some filesystems cannot flush a folder; the file itself is already on disk.
  } finally {
    await folder.close();
  }
}

const isCode = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;

/**
 * The archive as a directory, laid out as the shared archive of `@libredi/archive` and of the Go
 * connectors lay it out, so that all services can use one volume: an object is the read-only file
 * `<root>/objects/<digits 1-2>/<digits 3-4>/<sha256>`. A write goes to `<root>/tmp/<random>.part`,
 * is flushed, then published with a hard link that fails when the object is there, so a reader sees
 * all of a file or none of it. The temporary name is always removed afterwards.
 */
export function createFileArchive(root: string): Archive {
  const objects = join(root, "objects");
  const temporaries = join(root, "tmp");
  const pathOf = (sha256: string): string =>
    join(objects, sha256.slice(0, 2), sha256.slice(2, 4), sha256);

  return {
    async get(sha256, maxBytes) {
      const path = pathOf(sha256);
      let bytes: Uint8Array;
      try {
        // The size is asked of the file that is open, not of its name: what is checked is what is read.
        const file = await open(path, "r");
        try {
          const { size } = await file.stat();
          if (size > maxBytes) {
            throw new ArchiveTooLargeError(size, maxBytes);
          }
          const buffer = await file.readFile();
          bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        } finally {
          await file.close();
        }
      } catch (error) {
        if (error instanceof ArchiveTooLargeError) throw error;
        if (isCode(error, "ENOENT")) return undefined;
        throw new ArchiveUnavailableError(error);
      }
      if (sha256Of(bytes) !== sha256) {
        throw new ArchiveCorruptedError(sha256);
      }
      return bytes;
    },

    async put(bytes) {
      const sha256 = sha256Of(bytes);
      const target = pathOf(sha256);
      const folder = dirname(target);
      const temporary = join(temporaries, `${randomBytes(16).toString("hex")}.part`);
      try {
        await mkdir(temporaries, { recursive: true, mode: 0o750 });
        await mkdir(folder, { recursive: true, mode: 0o750 });
        const file = await open(
          temporary,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
          0o440,
        );
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
        try {
          await link(temporary, target);
          await syncDirectory(folder);
        } catch (error) {
          if (!isCode(error, "EEXIST")) throw error;
          // Already there: the same bytes, unless the stored copy was cut short or damaged, in
          // which case the good copy just written replaces it, atomically.
          const stored = await readFile(target).catch(() => undefined);
          if (stored === undefined || sha256Of(stored) !== sha256) {
            await rename(temporary, target);
            await syncDirectory(folder);
          }
        }
        return { sha256, size: bytes.byteLength };
      } catch (error) {
        throw new ArchiveUnavailableError(error);
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined);
      }
    },
  };
}
