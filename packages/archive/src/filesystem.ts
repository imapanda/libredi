import { randomBytes } from "node:crypto";
import { link, mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { type Archive, ArchiveError, checkAddress, sha256Of, verified } from "./archive.ts";

/*
 * The archive on a filesystem (a Docker volume, a mounted disk): `<root>/ab/cd/abcd...`, two levels
 * of folders so that none holds millions of files.
 *
 * A file is written to a temporary name in `<root>/.incoming`, flushed to the disk, then linked to
 * its address: `link` fails when the address exists, so a file is never replaced, and a reader
 * never sees a file half written. Concurrent writers of the same bytes, in any process, end with
 * one file. The temporary folder must be on the same filesystem as the archive.
 */

const failed = (what: string, error: unknown, sha256: string | null = null) =>
  new ArchiveError(
    "STORAGE_FAILED",
    `${what}: ${error instanceof Error ? error.message : String(error)}`,
    sha256,
    {
      cause: error,
    },
  );

const isCode = (error: unknown, code: string) =>
  (error as NodeJS.ErrnoException | undefined)?.code === code;

/** Flushes a folder, so that a new name in it survives a crash. */
async function syncFolder(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export class FilesystemArchive implements Archive {
  readonly #root: string;

  constructor(root: string) {
    this.#root = root;
  }

  #path(sha256: string): string {
    return join(this.#root, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  }

  async put(bytes: Uint8Array) {
    const sha256 = sha256Of(bytes);
    const target = this.#path(sha256);
    const stored = { sha256, size: bytes.length };
    if (await this.has(sha256)) return { ...stored, created: false };
    const incoming = join(this.#root, ".incoming");
    const temporary = join(incoming, `${sha256}.${randomBytes(6).toString("hex")}`);
    try {
      await mkdir(incoming, { recursive: true });
      const handle = await open(temporary, "wx", 0o440);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await mkdir(join(this.#root, sha256.slice(0, 2), sha256.slice(2, 4)), { recursive: true });
      try {
        await link(temporary, target);
      } catch (error) {
        // Another writer stored the same bytes first.
        if (isCode(error, "EEXIST")) return { ...stored, created: false };
        throw error;
      }
      await syncFolder(join(this.#root, sha256.slice(0, 2), sha256.slice(2, 4)));
      return { ...stored, created: true };
    } catch (error) {
      throw failed(`cannot store ${sha256}`, error, sha256);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  async get(sha256: string) {
    checkAddress(sha256);
    let bytes: Buffer;
    try {
      bytes = await readFile(this.#path(sha256));
    } catch (error) {
      if (isCode(error, "ENOENT"))
        throw new ArchiveError("NOT_FOUND", `no file at ${sha256}`, sha256);
      throw failed(`cannot read ${sha256}`, error, sha256);
    }
    return verified(sha256, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }

  async has(sha256: string) {
    checkAddress(sha256);
    try {
      await stat(this.#path(sha256));
      return true;
    } catch (error) {
      if (isCode(error, "ENOENT")) return false;
      throw failed(`cannot look for ${sha256}`, error, sha256);
    }
  }
}
