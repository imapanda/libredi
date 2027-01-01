import { randomUUID } from "node:crypto";
import { type Stats, writeSync } from "node:fs";
import { access, constants, lstat, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/*
 * What the commands write is read by other programs: an ERP that takes the files of a folder, a
 * script that looks at the exit status. Output is whole, or the command says that it is not.
 */

type Write = (fd: number, bytes: Uint8Array, offset: number, length: number) => number;

/**
 * Writes all of a text or of bytes to a file that is open. A write can take a part only, when the
 * disk fills up: Node.js writes to a standard output that is a file without looking at how much was
 * taken, and the rest was lost without an error.
 */
export function writeWhole(
  fd: number,
  content: string | Uint8Array,
  write: Write = writeSync,
): void {
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  for (let at = 0; at < bytes.length; ) {
    const taken = write(fd, bytes, at, bytes.length - at);
    if (taken === 0) throw new Error("nothing was written");
    at += taken;
  }
}

export interface OutputFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** A file that cannot be written; `cause` is the error of the system. */
export class WriteError extends Error {
  readonly path: string;

  constructor(path: string, cause: unknown, temporary?: string) {
    const message = cause instanceof Error ? cause.message : String(cause);
    // The name that the user gave, not the one that the file had for a moment.
    super(temporary === undefined ? message : message.replaceAll(temporary, path), { cause });
    this.name = "WriteError";
    this.path = path;
  }
}

const isRefused = (error: unknown): boolean =>
  ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");

/**
 * Writes the bytes under the temporary name, for the file to be replaced by them. Returns false,
 * and leaves nothing, when a new file would not be what was there: a device, a pipe, a link
 * (/dev/stdout is one), a file with a second name or another owner, or one whose folder takes no
 * new file.
 */
async function prepare(
  path: string,
  there: Stats | null,
  bytes: Uint8Array,
  temporary: string,
): Promise<boolean> {
  if (there !== null) {
    if (!there.isFile() || there.nlink > 1) return false;
    // A file that is read-only stays as it is: its folder would let us replace it.
    await access(path, constants.W_OK);
  }
  const file = await open(temporary, "wx").catch((error: unknown) => {
    if (there !== null && isRefused(error)) return null;
    throw error;
  });
  if (file === null) return false;
  let kept = false;
  try {
    if (there !== null) {
      const { uid, gid } = await file.stat();
      if (uid !== there.uid || gid !== there.gid) return false;
      await file.chmod(there.mode & 0o7777);
    }
    await file.writeFile(bytes);
    // On the disk before it takes its name: a power cut leaves the file whole, or not there.
    await file.sync();
    kept = true;
    return true;
  } finally {
    await file.close();
    if (!kept) await rm(temporary, { force: true });
  }
}

/**
 * Writes the files so that none is seen in part: each is written whole under a temporary name in
 * its folder, and they take their names once all of them are ready. What cannot be replaced by a
 * new file ({@link prepare}) is written in its place, then too.
 */
export async function writeFiles(
  files: readonly OutputFile[],
  move: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
  const inPlace: OutputFile[] = [];
  const ready: (OutputFile & { readonly temporary: string })[] = [];
  const named = async (path: string, work: Promise<void>, temporary?: string): Promise<void> => {
    try {
      await work;
    } catch (error) {
      throw new WriteError(path, error, temporary);
    }
  };
  const sort = async (file: OutputFile, temporary: string): Promise<void> => {
    const there = await lstat(file.path).catch(() => null);
    if (there?.isDirectory()) throw new Error("EISDIR: it is a folder");
    if (await prepare(file.path, there, file.bytes, temporary)) ready.push({ ...file, temporary });
    else inPlace.push(file);
  };
  try {
    for (const file of files) {
      const temporary = join(dirname(file.path), `.libredi-${randomUUID()}.tmp`);
      await named(file.path, sort(file, temporary), temporary);
    }
    for (const { path, bytes } of inPlace) await named(path, writeFile(path, bytes));
    for (const { path, bytes, temporary } of ready) {
      const replace = move(temporary, path).catch((error: NodeJS.ErrnoException) => {
        // A file mounted by itself in a container cannot be replaced, only written.
        if (error.code !== "EBUSY") throw error;
        return writeFile(path, bytes);
      });
      await named(path, replace, temporary);
    }
  } finally {
    // Those that took their names are not there any more.
    await Promise.all(ready.map(({ temporary }) => rm(temporary, { force: true })));
  }
}
