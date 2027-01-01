import { randomUUID } from "node:crypto";
import { type Stats, writeSync } from "node:fs";
import {
  access,
  constants,
  type FileHandle,
  lstat,
  open,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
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

/** The file at the end of the links, and what is known of it; null when nothing is there. */
async function existing(path: string): Promise<{ path: string; stats: Stats } | null> {
  try {
    const real = await realpath(path);
    return { path: real, stats: await stat(real) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // A link to a file that is not there yet: writing makes that file, and keeps the link.
    const link = await lstat(path).catch(() => null);
    return link === null ? null : { path, stats: link };
  }
}

const isRefused = (error: unknown): boolean =>
  ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");

/**
 * Writes the bytes under the temporary name, for the file to be replaced by them. Returns false,
 * and leaves nothing, when the file must be written in its place instead: it is a device, a pipe
 * or a link to nothing, it has a second name or another owner, which the new file would not have,
 * or its folder takes no new file.
 */
async function prepare(
  path: string,
  there: Stats | null,
  bytes: Uint8Array,
  temporary: string,
): Promise<boolean> {
  if (there !== null && (!there.isFile() || there.nlink > 1)) return false;
  // A file that is read-only stays as it is: its folder would let us replace it.
  if (there !== null) await access(path, constants.W_OK);
  let file: FileHandle;
  try {
    file = await open(temporary, "wx");
  } catch (error) {
    if (there !== null && isRefused(error)) return false;
    throw new WriteError(path, error, temporary);
  }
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
  } catch (error) {
    throw new WriteError(path, error, temporary);
  } finally {
    await file.close();
    if (!kept) await rm(temporary, { force: true });
  }
}

/**
 * Writes the files so that none is seen in part: each is written whole under a temporary name
 * in its folder, then they all take their names, in order. When one cannot be written, the files
 * are left as they were.
 */
export async function writeFiles(
  files: readonly OutputFile[],
  move: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
  const ready: (OutputFile & { to: string; temporary: string })[] = [];
  try {
    for (const { path, bytes } of files) {
      try {
        const there = await existing(path);
        const to = there?.path ?? path;
        const temporary = join(dirname(to), `.libredi-${randomUUID()}.tmp`);
        if (await prepare(path, there?.stats ?? null, bytes, temporary)) {
          ready.push({ path, bytes, to, temporary });
        } else {
          await writeFile(to, bytes);
        }
      } catch (error) {
        throw error instanceof WriteError ? error : new WriteError(path, error);
      }
    }
    for (const { path, bytes, to, temporary } of ready) {
      try {
        await move(temporary, to).catch(async (error: NodeJS.ErrnoException) => {
          // A file mounted by itself in a container cannot be replaced, only written.
          if (error.code !== "EBUSY") throw error;
          await writeFile(to, bytes);
        });
      } catch (error) {
        throw new WriteError(path, error, temporary);
      }
    }
  } finally {
    // Those that took their names are not there any more.
    await Promise.all(ready.map(({ temporary }) => rm(temporary, { force: true })));
  }
}
