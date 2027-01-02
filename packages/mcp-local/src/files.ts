import { constants } from "node:fs";
import { type FileHandle, open, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type Said, say, visible } from "@libredi/mcp-text";

/**
 * A problem to report to the assistant: a sentence of the server, which says what to do, and the
 * name or the text it is about, given as data: a partner may have chosen it.
 */
export class ToolProblem extends Error {
  override readonly name = "ToolProblem";
  readonly said: Said;
  readonly about: string | undefined;
  constructor(said: Said, about = "") {
    // A person reads this one, in a terminal: nothing of it writes over the line.
    super(about === "" ? String(said) : `${said} (${visible(about)})`);
    this.said = said;
    this.about = about === "" ? undefined : about;
  }
}

/** The largest file a tool reads, in bytes. */
export const MAX_FILE_BYTES = 64 * 1024 * 1024;

/**
 * The bytes of a regular file, read through one handle that is checked once it is open. The path
 * was resolved a moment ago, but a link or a pipe may have taken its place since: O_NOFOLLOW
 * refuses a link, O_NONBLOCK keeps a pipe from making the server wait, and the size checked is the
 * one of the file that is read. `what` starts the messages: "The specification"; `about` is its name,
 * when it says more.
 */
export async function readRegularFile(
  path: string,
  maxBytes: number,
  what: Said,
  about = "",
): Promise<Buffer> {
  let handle: FileHandle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new ToolProblem(say`${what} is a link, not a file: it is left alone.`, about);
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ToolProblem(say`${what} is not a regular file.`, about);
    if (info.size > maxBytes) {
      throw new ToolProblem(say`${what} is larger than ${maxBytes / 1024 / 1024} MB.`, about);
    }
    const bytes = await handle.readFile();
    if (bytes.length > maxBytes) {
      throw new ToolProblem(say`${what} is larger than ${maxBytes / 1024 / 1024} MB.`, about);
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

/**
 * The folders the server may read, resolved once: a tool can only name a file inside one of them,
 * links followed, so that an assistant led astray by a file cannot read the rest of the disk.
 */
export class Folders {
  readonly #roots: readonly string[];

  private constructor(roots: readonly string[]) {
    this.#roots = roots;
  }

  static async open(paths: readonly string[], cwd: string): Promise<Folders> {
    const roots: string[] = [];
    for (const path of paths) {
      const real = await realpath(resolve(cwd, path)).catch(() => {
        throw new ToolProblem(say`This folder does not exist or cannot be read.`, path);
      });
      if (!(await stat(real)).isDirectory())
        throw new ToolProblem(say`This is not a folder.`, path);
      roots.push(real);
    }
    if (roots.length === 0)
      throw new ToolProblem(say`The server needs at least one folder to read.`);
    return new Folders(roots);
  }

  get roots(): readonly string[] {
    return this.#roots;
  }

  /** These folders and `root` (a real path that exists), such as the files taken in. */
  with(root: string): Folders {
    return this.#roots.includes(root) ? this : new Folders([...this.#roots, root]);
  }

  /**
   * The real path of an existing path inside the folders. A relative path is looked for in each
   * folder in turn. A path outside the folders and one that does not exist are refused alike: which
   * of them it is would say what the rest of the disk holds.
   */
  async #resolve(path: string): Promise<string> {
    const candidates = isAbsolute(path) ? [path] : this.#roots.map((root) => resolve(root, path));
    for (const candidate of candidates) {
      const real = await realpath(candidate).catch(() => undefined);
      if (real !== undefined && this.#inside(real)) return real;
    }
    throw new ToolProblem(
      say`This path is not in the folders this server may read, or cannot be read. Check it; a file that is elsewhere is copied into one of them, or the server started with its folder.`,
      path,
    );
  }

  /** The real path of a regular file inside the folders, no larger than MAX_FILE_BYTES. */
  async file(path: string): Promise<string> {
    const real = await this.#resolve(path);
    const info = await stat(real);
    if (!info.isFile()) throw new ToolProblem(say`This is not a file.`, path);
    if (info.size > MAX_FILE_BYTES) {
      throw new ToolProblem(
        say`This file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`,
        path,
      );
    }
    return real;
  }

  /**
   * The registry files a path names: the file itself, or the `.json` files of a folder (hidden ones
   * left out), as `libredi inspect --registry` reads them. Each is checked like `file`, so a link
   * in the folder cannot lead outside the folders of the server.
   */
  async registries(path: string): Promise<string[]> {
    const real = await this.#resolve(path);
    if (!(await stat(real)).isDirectory()) return [await this.file(real)];
    const names = (await readdir(real))
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort();
    const files: string[] = [];
    for (const name of names) files.push(await this.file(join(real, name)));
    if (files.length === 0)
      throw new ToolProblem(say`This folder holds no registry (.json file).`, path);
    return files;
  }

  #inside(real: string): boolean {
    return this.#roots.some((root) => {
      const rest = relative(root, real);
      return rest === "" || (!rest.startsWith(`..${sep}`) && rest !== ".." && !isAbsolute(rest));
    });
  }
}

/** Whether a folder is the root of the disk, or holds the user's home folder. */
export function holdsHome(folder: string, home: string): boolean {
  const rest = relative(folder, home);
  const inside = !isAbsolute(rest) && rest !== ".." && !rest.startsWith(`..${sep}`);
  return inside || dirname(folder) === folder;
}

/**
 * The folder read when none is given: the working directory, which is the client's choice. A client
 * that starts its servers in the root of the disk or in a folder that holds the user's own would open
 * all of it: the folder must then be named.
 */
export function defaultFolder(cwd: string, home: string): string {
  if (holdsHome(cwd, home)) {
    throw new ToolProblem(
      say`No folder is given, and the working directory is the root of the disk or holds your home folder: name the folder of your EDIFACT files.`,
      cwd,
    );
  }
  return cwd;
}
