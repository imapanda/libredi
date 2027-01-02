import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  stat,
  unlink,
  utimes,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  ArchiveError,
  answering,
  type Content,
  checkAddress,
  chunksOf,
  concat,
  corrupted,
  damaged,
  isAddress,
  type ListableArchive,
  type ListedObject,
  type ListOptions,
  mismatch,
  notFound,
  type PutOptions,
  type PutResult,
  type RemovableArchive,
  type Sha256,
  sha256Of,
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

/**
 * Dates an object from now, since it was stored again: the clean-up of files that nothing refers to
 * goes by it. False when the object went meanwhile. A file system without dates, or a file that an
 * operator put there as another user, keeps the date it has: nothing that is referred to depends on
 * it.
 */
async function renew(path: string): Promise<boolean> {
  const now = new Date();
  try {
    await utimes(path, now, now);
  } catch (error) {
    if (isCode(error, "ENOENT")) return false;
    if (!isCode(error, "EPERM", "EACCES", "EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS")) throw error;
  }
  return true;
}

/** The files whose size a listing asks for at the same time. */
const STATS_AT_ONCE = 64;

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

/** Something at the address of an object that is not one: a link, a folder, a pipe, a device. */
class NotAFile extends Error {
  override readonly name = "NotAFile";
}

/**
 * Opens a file of the archive, which is a regular one or nothing: a link is not followed, a pipe is
 * not waited for. Gives its size too, which an object keeps for good.
 */
async function openFile(path: string): Promise<{ file: FileHandle; size: number }> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(path, flags).catch((error: unknown) => {
    throw isCode(error, "ELOOP") ? new NotAFile("it is a link") : error;
  });
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new NotAFile("it is not a file");
    return { file, size: info.size };
  } catch (error) {
    await file.close().catch(() => undefined);
    throw error;
  }
}

/** The SHA-256 of a file of the archive as the system reads it back, up to the size it has. */
async function hashFile(path: string): Promise<Sha256> {
  const hash = createHash("sha256");
  const { file, size } = await openFile(path);
  try {
    // One buffer for every read: nothing it holds is kept.
    const buffer = new Uint8Array(readLength(size));
    for (let left = size; left >= 0; ) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      left -= bytesRead;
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
export class FilesystemArchive implements RemovableArchive, ListableArchive {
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

  /**
   * Opens an archive that is there, to read it: makes nothing, so that it may be on a volume mounted
   * read-only. UNAVAILABLE without its folder of objects.
   */
  static async existing(root: string): Promise<FilesystemArchive> {
    const archive = new FilesystemArchive(root);
    await answering(`open ${root}`, null, () => stat(archive.#objects));
    return archive;
  }

  /** The file of an object. */
  pathOf(sha256: Sha256): string {
    checkAddress(sha256);
    return join(this.#objects, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  }

  async put(content: Content, options: PutOptions = {}): Promise<PutResult> {
    if (options.expectedSha256 !== undefined) checkAddress(options.expectedSha256);
    if (content instanceof Uint8Array) {
      // Bytes in memory have their address before anything is written. Services store the same ones
      // again on every retry: when the object is there and whole, reading it is all there is to do.
      const sha256 = sha256Of(content);
      if (options.expectedSha256 !== undefined && options.expectedSha256 !== sha256) {
        throw mismatch(options.expectedSha256, sha256);
      }
      if (await answering("store the object", sha256, () => this.#confirm(sha256))) {
        return { sha256, size: content.length, created: false };
      }
    }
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

  /** Whether an object is there, whole, and on the disk with every name that leads to it. */
  async #confirm(sha256: Sha256): Promise<boolean> {
    const path = this.pathOf(sha256);
    if ((await hashFile(path).catch(() => undefined)) !== sha256) return false;
    if (!this.#flushed.has(sha256.slice(0, 4))) await this.#prepareFolder(dirname(path), sha256);
    if (!(await renew(path))) return false;
    await flushFolder(dirname(path)); // whoever wrote it may have stopped before this
    return true;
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
      if (stored !== sha256 || !(await renew(target))) await rename(temporary, target);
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
    const { file, size } = await reading(async () => {
      try {
        return await openFile(path);
      } catch (error) {
        throw await this.#missing(error, sha256);
      }
    });
    try {
      const hash = createHash("sha256");
      // The last chunk waits until the address is checked, so that a damaged object never reads
      // to its end; earlier chunks go out as they are read.
      let pending: Uint8Array | undefined;
      let left = size;
      for (;;) {
        const length = readLength(left);
        const buffer = new Uint8Array(length);
        const { bytesRead } = await reading(() => file.read(buffer, 0, length, null));
        if (bytesRead === 0) break;
        left -= bytesRead;
        if (left < 0) throw damaged(sha256, "it grows while it is read");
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
        const info = await lstat(path);
        if (!info.isFile()) throw new NotAFile("it is not a file");
        return { size: info.size };
      } catch (error) {
        const answer = await this.#missing(error, sha256);
        if (answer instanceof ArchiveError && answer.code === "NOT_FOUND") return undefined;
        throw answer;
      }
    });
  }

  async claim(owner: string): Promise<string> {
    const path = join(this.root, "owner");
    return answering("read whose it is", null, async () => {
      const temporary = join(this.#tmp, `${randomBytes(16).toString("hex")}.part`);
      const file = await open(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o440,
      );
      try {
        try {
          await writeAll(file, new TextEncoder().encode(owner));
          await file.sync();
        } finally {
          await file.close();
        }
        // Whole or not at all, and never over another's, as an object.
        await link(temporary, path).catch((error: unknown) => {
          if (!isCode(error, "EEXIST")) throw error;
        });
        await flushFolder(this.root);
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
      const { file: written, size } = await openFile(path);
      try {
        const buffer = new Uint8Array(Math.min(size, 1024));
        const { bytesRead } = await written.read(buffer, 0, buffer.length, 0);
        return new TextDecoder().decode(buffer.subarray(0, bytesRead));
      } finally {
        await written.close();
      }
    });
  }

  async storedAt(sha256: Sha256): Promise<Date | undefined> {
    const path = this.pathOf(sha256);
    return answering("look for the object", sha256, async () => {
      const found = await this.#listed(sha256);
      if (found === "stray") throw damaged(sha256, "it is not a file");
      if (found === undefined && !(await this.#isThere())) await lstat(path);
      return found?.storedAt;
    });
  }

  async has(sha256: Sha256): Promise<boolean> {
    return (await this.stat(sha256)) !== undefined;
  }

  async *list(options: ListOptions = {}): AsyncIterable<ListedObject> {
    const after = options.after === undefined ? "" : checkAddress(options.after);
    const stray = (...path: string[]) => options.stray?.(["objects", ...path].join("/"));
    /** Goes on past a folder that fails, if it is told of; not without the archive itself. */
    const failed = async (path: string[], error: unknown) => {
      const { unlisted } = options;
      if (!(unlisted && error instanceof ArchiveError) || !(await this.#isThere())) throw error;
      unlisted(["objects", ...path].join("/"), error);
    };
    /** The names in a folder of objects from `first` on, in order; each must be `expected`. */
    const names = async (path: string[], first: string, expected: (name: string) => boolean) => {
      const found = await readdir(join(this.#objects, ...path)).catch(async (error: unknown) => {
        // A folder that went meanwhile; not the archive with it, or the rest would read as missing.
        if (path.length > 0 && isCode(error, "ENOENT") && (await this.#isThere())) return [];
        if (path.length > 0 && isCode(error, "ENOTDIR")) {
          stray(...path);
          return [];
        }
        throw error;
      });
      return found.sort().filter((name) => {
        if (!expected(name)) stray(...path, name);
        else return name >= first;
        return false;
      });
    };
    const listing = <T>(step: () => Promise<T>) => answering("list the objects", null, step);
    /** The names in a folder; none when it fails. */
    const inside = (path: string[], first: string, expected: (name: string) => boolean) =>
      listing(() => names(path, first, expected)).catch(async (error: unknown) => {
        await failed(path, error);
        return [];
      });
    const isPair = (name: string) => /^[0-9a-f]{2}$/.test(name);
    const [firstUpper, firstLower] = [after.slice(0, 2), after.slice(2, 4)];
    for (const upper of await listing(() => names([], firstUpper, isPair))) {
      const from = upper === firstUpper ? firstLower : "";
      for (const lower of await inside([upper], from, isPair)) {
        const isObject = (name: string) => isAddress(name) && name.startsWith(upper + lower);
        const found = await inside([upper, lower], after, isObject);
        let whole = true;
        for (let at = 0; at < found.length; at += STATS_AT_ONCE) {
          const batch = found.slice(at, at + STATS_AT_ONCE).filter((name) => name !== after);
          const objects = await Promise.allSettled(
            batch.map((name) => listing(() => this.#listed(name))),
          );
          // A disk that gives the name of an object and no more: told once, before the others.
          const refused = objects.find((object) => object.status === "rejected");
          if (refused && whole) await failed([upper, lower], refused.reason);
          whole &&= refused === undefined;
          for (const [i, object] of objects.entries()) {
            if (object.status === "rejected" || object.value === undefined) continue;
            if (object.value === "stray") stray(upper, lower, batch[i] ?? "");
            else yield object.value;
          }
        }
      }
    }
  }

  /** An object as a listing gives it; undefined when it went meanwhile. */
  async #listed(sha256: Sha256): Promise<ListedObject | "stray" | undefined> {
    try {
      const info = await lstat(this.pathOf(sha256));
      return info.isFile() ? { sha256, size: info.size, storedAt: info.mtime } : "stray";
    } catch (error) {
      if (isCode(error, "ENOENT")) return undefined;
      throw error;
    }
  }

  async remove(sha256: Sha256): Promise<boolean> {
    const path = this.pathOf(sha256);
    return answering("remove the object", sha256, async () => {
      let removed = true;
      try {
        await unlink(path);
      } catch (error) {
        if (!((await this.#missing(error, sha256)) instanceof ArchiveError)) throw error;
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
   * What an error on the file of an object says of it: NOT_FOUND when there is none, CORRUPTED when
   * something else has its place, `error` itself when it says nothing of it. Without its folder of
   * objects, the archive is not there (a volume that is not mounted): nothing can be said
   * of the object.
   */
  async #missing(error: unknown, sha256: Sha256): Promise<unknown> {
    if (error instanceof NotAFile) return damaged(sha256, error.message);
    if (!isCode(error, "ENOENT")) return error;
    return (await this.#isThere()) ? notFound(sha256) : error;
  }

  /** Whether the folder of objects is there: its volume is, if it is a link to one. */
  #isThere(): Promise<boolean> {
    return stat(this.#objects).then(
      () => true,
      () => false,
    );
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
          if ((await lstat(path)).mtimeMs >= limit) continue;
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
