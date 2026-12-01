import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";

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
 * SHA-256 of their bytes, never changed (the same bytes again give the same file), and checked when they are read. The shared drivers of the
 * archive (filesystem and S3) will implement this; until then {@link createFileArchive} does.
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

const isMissing = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";

/**
 * The archive as a directory, in the layout of @libredi/archive (#229) and of the Go connectors,
 * which share it: `<root>/objects/<2 hex>/<2 hex>/<sha256>`. A file is written to a
 * temporary name in its directory, then renamed, so a reader sees all of a file or none of it.
 */
export function createFileArchive(root: string): Archive {
  const folderOf = (sha256: string): string =>
    join(root, "objects", sha256.slice(0, 2), sha256.slice(2, 4));
  const pathOf = (sha256: string): string => join(folderOf(sha256), sha256);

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
        if (isMissing(error)) return undefined;
        throw new ArchiveUnavailableError(error);
      }
      if (sha256Of(bytes) !== sha256) {
        throw new ArchiveCorruptedError(sha256);
      }
      return bytes;
    },

    async put(bytes) {
      const sha256 = sha256Of(bytes);
      const path = pathOf(sha256);
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        // Always written, then renamed over the name: a file that is there is replaced by the same
        // bytes, atomically, which also repairs one that was cut short. Asking first whether it is
        // there would leave a gap between the question and the write.
        await mkdir(folderOf(sha256), { recursive: true });
        const file = await open(temporary, "wx", 0o644);
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, path);
        return { sha256, size: bytes.byteLength };
      } catch (error) {
        throw new ArchiveUnavailableError(error);
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined);
      }
    },
  };
}
