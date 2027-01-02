import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  type FileHandle,
  link,
  mkdir,
  open,
  readdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  answering,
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
  unavailable,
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

const isCode = (error: unknown, ...codes: string[]) =>
  codes.includes((error as NodeJS.ErrnoException | undefined)?.code ?? "");

/**
 * Flushes a folder's list of names to disk, so that a name in it survives a power cut. Some file
 * systems cannot flush a folder and say so, with one of the errors that contracts/archive lists: they
 * are taken as they are. Any other error means that the name may not be on the disk.
 */
async function flushFolder(path: string): Promise<void> {
  const folder = await open(path, "r");
  try {
    await folder.sync();
  } catch (error) {
    if (!isCode(error, "EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS")) throw error;
  } finally {
    await folder.close();
  }
}

/** Writes every byte of a chunk: one write may take only a part of them. */
async function writeAll(file: FileHandle, chunk: Uint8Array): Promise<void> {
  let written = 0;
  while (written < chunk.length) {
    const { bytesWritten } = await file.write(chunk, written);
    if (bytesWritten === 0) throw new Error("the disk takes no more bytes");
    written += bytesWritten;
  }
}

/** The SHA-256 of a file as the system reads it back. */
async function hashFile(path: string): Promise<Sha256> {
  const hash = createHash("sha256");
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
  return hash.digest("hex");
}

/**
 * The archive in a folder of the filesystem: one file per object, at
 * `objects/<2 hex>/<2 hex>/<64 hex>`, read-only once written (contracts/archive, which the
 * connectors write and read in Go).
 *
 * A write goes to a temporary file in `tmp/`, hashed as it is written, flushed to disk and read
 * back, then is published with a hard link to its address: the link either creates the object whole
 * or fails because it exists, so a reader never sees a partial file and an object is never
 * replaced. `put` returns once the object and every name that leads to it are on the disk. The
 * folder must be on one filesystem that supports hard links (any local one; not every network
 * share).
 */
export class FilesystemArchive implements RemovableArchive {
  readonly root: string;
  readonly #objects: string;
  readonly #tmp: string;
  /**
   * The folders of objects whose names this process has flushed to disk, by the 2 or 4 hexadecimal
   * characters they stand for (65,792 at most): each costs its flush once.
   */
  readonly #flushed = new Set<string>();

  private constructor(root: string) {
    this.root = root;
    this.#objects = join(root, "objects");
    this.#tmp = join(root, "tmp");
  }

  /**
   * Opens the archive in `root`, creating its folders when needed. They are flushed to disk by the
   * first write; `root` itself is there from the installation.
   */
  static async open(root: string): Promise<FilesystemArchive> {
    const archive = new FilesystemArchive(root);
    await answering(`open ${root}`, null, async () => {
      await mkdir(archive.#objects, { recursive: true, mode: 0o750 });
      await mkdir(archive.#tmp, { recursive: true, mode: 0o750 });
    });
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
    const file = await answering("create a file", null, () =>
      open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o440),
    );
    try {
      const hash = createHash("sha256");
      let size = 0;
      try {
        for await (const chunk of chunksOf(content)) {
          hash.update(chunk);
          await answering("write a file", null, () => writeAll(file, chunk));
          size += chunk.length;
        }
        await answering("flush a file to disk", null, () => file.sync());
      } catch (error) {
        await file.close().catch(() => undefined); // the first error is the one to tell
        throw error;
      }
      await answering("close a file", null, () => file.close());

      const sha256 = hash.digest("hex");
      if (options.expectedSha256 !== undefined && options.expectedSha256 !== sha256) {
        throw mismatch(options.expectedSha256, sha256);
      }
      const created = await answering("store the object", sha256, () =>
        this.#publish(temporary, sha256),
      );
      return { sha256, size, created };
    } finally {
      // Published or not, the temporary name goes: the object keeps its own link to the bytes. One
      // that cannot go is left to removeLeftovers.
      await unlink(temporary).catch(() => undefined);
    }
  }

  /** Gives a flushed temporary file its address; false when the object was there. */
  async #publish(temporary: string, sha256: Sha256): Promise<boolean> {
    // Read back before it has an address: bytes that changed in memory while they were written, or
    // that the file system did not take though it said so, are never an object.
    const actual = await hashFile(temporary);
    if (actual !== sha256) {
      throw unavailable("keep the bytes", `they hash to ${actual} once written`, sha256);
    }
    const target = this.pathOf(sha256);
    const created = await this.#link(temporary, target, sha256);
    if (!created) {
      // Already there: the bytes are the same unless the stored copy is damaged, or cannot be
      // read, in which case the good copy just written replaces it.
      const stored = await hashFile(target).catch(() => undefined);
      if (stored !== sha256) await rename(temporary, target);
    }
    // For an object that was there too: whoever wrote it may have stopped before this.
    await flushFolder(dirname(target));
    return created;
  }

  /** Gives a temporary file its name; false when there is an object already. */
  async #link(temporary: string, target: string, sha256: Sha256): Promise<boolean> {
    for (;;) {
      const known = this.#flushed.has(sha256.slice(0, 4));
      if (!known) await this.#prepareFolder(dirname(target), sha256);
      try {
        await link(temporary, target);
        return true;
      } catch (error) {
        if (isCode(error, "EEXIST")) return false;
        if (!known || !isCode(error, "ENOENT")) throw error;
        this.#flushed.clear(); // the folder went, emptied by hand: made again
      }
    }
  }

  /**
   * Makes the folder of an object, and flushes the names that lead to it. One that is already there
   * may come from a process that stopped before flushing its name, or that is about to: each process
   * flushes it, once.
   */
  async #prepareFolder(folder: string, sha256: Sha256): Promise<void> {
    const [upper, lower] = [sha256.slice(0, 2), sha256.slice(0, 4)];
    const made = await mkdir(folder, { recursive: true, mode: 0o750 });
    const madeUpper = made !== undefined && made !== folder;
    if (madeUpper || !this.#flushed.has(upper)) {
      await flushFolder(this.root);
      await flushFolder(this.#objects);
      this.#flushed.add(upper);
    }
    await flushFolder(dirname(folder));
    this.#flushed.add(lower);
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
    const reading = <T>(step: () => Promise<T>) => answering("read the object", sha256, step);
    const file = await reading(async () => {
      try {
        return await open(path, "r");
      } catch (error) {
        throw await this.#missing(error, sha256);
      }
    });
    try {
      const hash = createHash("sha256");
      // The last chunk waits until the address is checked, so that a damaged object never reads
      // to its end; earlier chunks go out as they are read.
      let pending: Uint8Array | undefined;
      let left = (await reading(() => file.stat())).size;
      for (;;) {
        const length = readLength(left);
        const buffer = new Uint8Array(length);
        const { bytesRead } = await reading(() => file.read(buffer, 0, length, null));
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
      // Nothing was written: a close that fails takes nothing from what was read and checked, and
      // must not hide the error of a damaged object.
      await file.close().catch(() => undefined);
    }
  }

  async stat(sha256: Sha256): Promise<{ size: number } | undefined> {
    const path = this.pathOf(sha256);
    return answering("look for the object", sha256, async () => {
      try {
        return { size: (await stat(path)).size };
      } catch (error) {
        if ((await this.#missing(error, sha256)) !== error) return undefined;
        throw error;
      }
    });
  }

  async has(sha256: Sha256): Promise<boolean> {
    return (await this.stat(sha256)) !== undefined;
  }

  async remove(sha256: Sha256): Promise<boolean> {
    const path = this.pathOf(sha256);
    return answering("remove the object", sha256, async () => {
      let removed = true;
      try {
        await unlink(path);
      } catch (error) {
        if ((await this.#missing(error, sha256)) === error) throw error;
        removed = false;
      }
      // Gone for good: what retention removed does not come back after a power cut, even when the
      // process that removed it stopped here.
      await flushFolder(dirname(path)).catch((error: unknown) => {
        if (!isCode(error, "ENOENT")) throw error;
      });
      return removed;
    });
  }

  /**
   * NOT_FOUND when `error` says that an object has no file, `error` itself otherwise. Without its
   * folder of objects, the archive is not there (a volume that is not mounted): nothing can be said
   * of the object.
   */
  async #missing(error: unknown, sha256: Sha256): Promise<unknown> {
    if (!isCode(error, "ENOENT")) return error;
    const there = await stat(this.#objects).then(
      () => true,
      () => false,
    );
    return there ? notFound(sha256) : error;
  }

  /**
   * Removes the temporary files that a process stopped in the middle of a write left behind, when
   * they are older than `olderThanMs`. Returns how many were removed. Never touches objects. A file
   * that cannot be removed does not keep the others, and its error is thrown at the end.
   */
  async removeLeftovers(olderThanMs = 60 * 60 * 1000): Promise<number> {
    const limit = Date.now() - olderThanMs;
    let removed = 0;
    const failures: unknown[] = [];
    await answering("clean its temporary files", null, async () => {
      for (const name of await readdir(this.#tmp)) {
        if (!name.endsWith(".part")) continue;
        const path = join(this.#tmp, name);
        try {
          if ((await stat(path)).mtimeMs >= limit) continue;
          await unlink(path);
          removed++;
        } catch (error) {
          // Gone meanwhile: its writer ended, or another replica cleans too.
          if (!isCode(error, "ENOENT")) failures.push(error);
        }
      }
      if (failures.length > 0) throw failures[0];
    });
    return removed;
  }
}
