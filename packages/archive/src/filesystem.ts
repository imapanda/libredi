import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  type Content,
  checkAddress,
  chunksOf,
  concat,
  corrupted,
  mismatch,
  notFound,
  type PutOptions,
  type PutResult,
  type RemovableArchive,
  type Sha256,
} from "./archive.ts";

const READ_CHUNK = 1024 * 1024;

/**
 * The size of the next read of a file that has `left` bytes to come: what is left and one byte
 * more (to see the end), up to READ_CHUNK; READ_CHUNK past the size the file had when it was
 * opened. A buffer of READ_CHUNK for each read cost more than the read itself: archived files are
 * mostly a few KiB, and the worker and the translator read several for each message
 * (docs/performance.md).
 */
const readLength = (left: number): number =>
  left >= 0 ? Math.min(READ_CHUNK, left + 1) : READ_CHUNK;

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

const isCode = (error: unknown, code: string) =>
  (error as NodeJS.ErrnoException | undefined)?.code === code;

/**
 * The archive in a folder of the filesystem: one file per object, at
 * `objects/<2 hex>/<2 hex>/<64 hex>`, read-only once written.
 *
 * A write goes to a temporary file in `tmp/`, hashed as it is written and flushed to disk, then is
 * published with a hard link to its address: the link either creates the object whole or fails
 * because it exists, so a reader never sees a partial file and an object is never replaced. The
 * folder must be on one filesystem that supports hard links (any local one; not every network
 * share).
 */
export class FilesystemArchive implements RemovableArchive {
  readonly root: string;
  readonly #objects: string;
  readonly #tmp: string;

  private constructor(root: string) {
    this.root = root;
    this.#objects = join(root, "objects");
    this.#tmp = join(root, "tmp");
  }

  /** Opens the archive in `root`, creating its folders when needed. */
  static async open(root: string): Promise<FilesystemArchive> {
    const archive = new FilesystemArchive(root);
    await mkdir(archive.#objects, { recursive: true, mode: 0o750 });
    await mkdir(archive.#tmp, { recursive: true, mode: 0o750 });
    return archive;
  }

  /** The file of an object. */
  pathOf(sha256: Sha256): string {
    checkAddress(sha256);
    return join(this.#objects, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  }

  async put(content: Content, options: PutOptions = {}): Promise<PutResult> {
    if (options.expectedSha256 !== undefined) checkAddress(options.expectedSha256);
    const temporary = join(this.#tmp, `${randomBytes(16).toString("hex")}.part`);
    const file = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o440,
    );
    try {
      const hash = createHash("sha256");
      let size = 0;
      try {
        for await (const chunk of chunksOf(content)) {
          hash.update(chunk);
          let written = 0;
          while (written < chunk.length) {
            written += (await file.write(chunk, written)).bytesWritten;
          }
          size += chunk.length;
        }
        await file.sync();
      } finally {
        await file.close();
      }
      const sha256 = hash.digest("hex");
      if (options.expectedSha256 !== undefined && options.expectedSha256 !== sha256) {
        throw mismatch(options.expectedSha256, sha256);
      }

      const target = this.pathOf(sha256);
      await mkdir(join(target, ".."), { recursive: true, mode: 0o750 });
      try {
        await link(temporary, target);
        await syncDirectory(join(target, ".."));
        return { sha256, size, created: true };
      } catch (error) {
        if (!isCode(error, "EEXIST")) throw error;
      }
      // Already there: the bytes are the same unless the stored copy is damaged, in which case the
      // good copy just written replaces it.
      const existing = await this.#hashFile(target);
      if (existing !== sha256) {
        await rename(temporary, target);
        await syncDirectory(join(target, ".."));
      }
      return { sha256, size, created: false };
    } finally {
      // Published or not, the temporary name goes: the object keeps its own link to the bytes.
      await unlink(temporary).catch(() => undefined);
    }
  }

  async get(sha256: Sha256): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of this.read(sha256)) {
      chunks.push(chunk);
      size += chunk.length;
    }
    return concat(chunks, size);
  }

  async *read(sha256: Sha256): AsyncIterable<Uint8Array> {
    const path = this.pathOf(sha256);
    let file: Awaited<ReturnType<typeof open>>;
    try {
      file = await open(path, "r");
    } catch (error) {
      if (isCode(error, "ENOENT")) throw notFound(sha256);
      throw error;
    }
    try {
      const hash = createHash("sha256");
      // The last chunk waits until the address is checked, so that a damaged object never reads
      // to its end; earlier chunks go out as they are read.
      let pending: Uint8Array | undefined;
      let left = (await file.stat()).size;
      for (;;) {
        const length = readLength(left);
        const buffer = new Uint8Array(length);
        const { bytesRead } = await file.read(buffer, 0, length, null);
        if (bytesRead === 0) break;
        left -= bytesRead;
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        if (pending) yield pending;
        pending = chunk;
      }
      const actual = hash.digest("hex");
      if (actual !== sha256) throw corrupted(sha256, actual);
      if (pending) yield pending;
    } finally {
      await file.close();
    }
  }

  async stat(sha256: Sha256): Promise<{ size: number } | undefined> {
    try {
      const info = await stat(this.pathOf(sha256));
      return { size: info.size };
    } catch (error) {
      if (isCode(error, "ENOENT")) return undefined;
      throw error;
    }
  }

  async has(sha256: Sha256): Promise<boolean> {
    return (await this.stat(sha256)) !== undefined;
  }

  async remove(sha256: Sha256): Promise<boolean> {
    try {
      await unlink(this.pathOf(sha256));
      return true;
    } catch (error) {
      if (isCode(error, "ENOENT")) return false;
      throw error;
    }
  }

  /**
   * Removes the temporary files that a process stopped in the middle of a write left behind, when
   * they are older than `olderThanMs`. Returns how many were removed. Never touches objects.
   */
  async removeLeftovers(olderThanMs = 60 * 60 * 1000): Promise<number> {
    const limit = Date.now() - olderThanMs;
    let removed = 0;
    for (const name of await readdir(this.#tmp)) {
      if (!name.endsWith(".part")) continue;
      const path = join(this.#tmp, name);
      const info = await stat(path).catch(() => undefined);
      if (info && info.mtimeMs < limit) {
        await unlink(path).catch(() => undefined);
        removed++;
      }
    }
    return removed;
  }

  async #hashFile(path: string): Promise<Sha256 | undefined> {
    const hash = createHash("sha256");
    try {
      const file = await open(path, "r");
      try {
        // One buffer for every read: nothing it holds is kept.
        const buffer = new Uint8Array(readLength((await file.stat()).size));
        for (;;) {
          const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
          if (bytesRead === 0) break;
          hash.update(buffer.subarray(0, bytesRead));
        }
      } finally {
        await file.close();
      }
    } catch {
      return undefined;
    }
    return hash.digest("hex");
  }
}
