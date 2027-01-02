// A file system in memory that forgets, when the power goes, what was not flushed to disk. Tests
// put it in the place of `node:fs/promises` to stop the archive between any two of its steps, and
// inside a write, where a real disk would need the plug pulled at the right microsecond.
//
// It is as harsh as POSIX allows: the bytes of a file are safe once the file is flushed, a name once
// the folder that holds it is flushed, and everything else may or may not be there afterwards, each
// on its own. Real file systems do better; the archive must not count on it.
import { constants } from "node:fs";

class FileNode {
  bytes: Buffer = Buffer.alloc(0);
  /** What a power cut cannot take. */
  flushed: Buffer = Buffer.alloc(0);
  mtimeMs = Date.now();
}

class FolderNode {
  names = new Map<string, FileNode | FolderNode>();
  flushed = new Map<string, FileNode | FolderNode>();
}

/** What is thrown at the step where the process stops, and at every step it tries after that. */
export class Stopped extends Error {
  override readonly name = "Stopped";
}

function errno(code: string, path: string): Error {
  return Object.assign(new Error(`${code}: made up for a test, '${path}'`), { code });
}

/** Decides the fate of one thing that was not flushed: kept as written, or lost. */
export type Fate = () => boolean;

/** A deterministic source of fates: the same seed gives the same power cut. */
export function fates(seed: number): Fate {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state & 0x10000) !== 0;
  };
}

export type Fault =
  /** The step fails with this error, and the process goes on. */
  | { step: number; code: string }
  /** A write that says it took every byte, and took half of them, as a network share may. */
  | { step: number; lies: true };

export class CrashDisk {
  #root = new FolderNode();
  #stopped = false;
  /** Every step asked of the disk, by name, since the last `restart`. */
  readonly steps: string[] = [];
  /** The step (from 1) at which the process stops, before it has any effect; half-way in a write. */
  stopAt: number | undefined;
  fault: Fault | undefined;
  /** Called before each step takes effect. */
  onStep: (name: string) => void = () => {};
  /** False for a file system that cannot flush a folder (EINVAL). */
  flushesFolders = true;
  /** The most bytes one write takes, as a pipe or a nearly full disk would. */
  largestWrite = Number.POSITIVE_INFINITY;

  /** Starts a process again on this disk as it is: the system did not stop, nothing is lost. */
  restart(): void {
    this.#stopped = false;
    this.stopAt = undefined;
    this.fault = undefined;
    this.steps.length = 0;
  }

  /** The disk as the system finds it after a power cut. */
  afterPowerCut(kept: Fate): CrashDisk {
    const nodes = new Map<FileNode | FolderNode, FileNode | FolderNode>();
    const survive = (node: FileNode | FolderNode): FileNode | FolderNode => {
      const known = nodes.get(node);
      if (known) return known;
      if (node instanceof FileNode) {
        const file = new FileNode();
        // Bytes that were not flushed: none of them, a part, or all.
        const written = node.bytes.equals(node.flushed) || !kept() ? node.flushed : node.bytes;
        const part = written !== node.flushed && !kept();
        const least = Math.max(node.flushed.length, written.length >> 1);
        file.bytes = part ? written.subarray(0, least) : written;
        file.flushed = file.bytes;
        nodes.set(node, file);
        return file;
      }
      const folder = new FolderNode();
      nodes.set(node, folder);
      for (const name of new Set([...node.flushed.keys(), ...node.names.keys()])) {
        const before = node.flushed.get(name);
        const after = node.names.get(name);
        const found = before === after || kept() ? after : before;
        if (found) folder.names.set(name, survive(found));
      }
      folder.flushed = new Map(folder.names);
      return folder;
    };
    const disk = new CrashDisk();
    disk.#root = survive(this.#root) as FolderNode;
    return disk;
  }

  /** The files under a folder, by path: what any process sees now. */
  files(path: string): Map<string, Buffer> {
    const found = new Map<string, Buffer>();
    const walk = (node: FileNode | FolderNode | undefined, at: string) => {
      if (node instanceof FileNode) found.set(at, node.bytes);
      else for (const [name, child] of node?.names ?? []) walk(child, `${at}/${name}`);
    };
    walk(this.#find(path), path);
    return found;
  }

  /** Puts bytes at a path behind the archive's back, flushed: a fault of the disk. */
  damage(path: string, bytes: Uint8Array): void {
    const file = this.#find(path);
    if (!(file instanceof FileNode)) throw errno("ENOENT", path);
    file.bytes = Buffer.from(bytes);
    file.flushed = file.bytes;
  }

  // The functions of node:fs/promises that the archive calls.

  async mkdir(path: string, options: { recursive: boolean }): Promise<string | undefined> {
    if (!options.recursive) throw new Error("only recursive folders are made here");
    let folder = this.#root;
    let first: string | undefined;
    let at = "";
    for (const name of path.split("/").filter(Boolean)) {
      at += `/${name}`;
      let next = folder.names.get(name);
      if (next === undefined) {
        this.#step(`mkdir ${at}`, at);
        next = new FolderNode();
        folder.names.set(name, next);
        first ??= at;
      }
      if (next instanceof FileNode) throw errno("ENOTDIR", at);
      folder = next;
    }
    return first;
  }

  async open(path: string, flags: string | number) {
    const creates = typeof flags === "number" && (flags & constants.O_CREAT) !== 0;
    this.#step(`${creates ? "create" : "open"} ${path}`, path);
    let node = this.#find(path);
    if (creates) {
      if (node) throw errno("EEXIST", path);
      node = new FileNode();
      this.#folder(path).names.set(this.#name(path), node);
    }
    if (!node) throw errno("ENOENT", path);
    return this.#handle(path, node);
  }

  async link(from: string, to: string): Promise<void> {
    this.#step(`link ${to}`, to);
    const node = this.#find(from);
    if (!node) throw errno("ENOENT", from);
    if (this.#find(to)) throw errno("EEXIST", to);
    this.#folder(to).names.set(this.#name(to), node);
  }

  async rename(from: string, to: string): Promise<void> {
    this.#step(`rename ${to}`, to);
    const node = this.#find(from);
    if (!node) throw errno("ENOENT", from);
    this.#folder(to).names.set(this.#name(to), node);
    this.#folder(from).names.delete(this.#name(from));
  }

  async unlink(path: string): Promise<void> {
    this.#step(`unlink ${path}`, path);
    if (!this.#folder(path).names.delete(this.#name(path))) throw errno("ENOENT", path);
  }

  async utimes(path: string, _accessed: Date, modified: Date): Promise<void> {
    this.#step(`utimes ${path}`, path);
    const node = this.#find(path);
    if (!(node instanceof FileNode)) throw errno("ENOENT", path);
    node.mtimeMs = modified.getTime();
  }

  /** There are no links here: `stat` and `lstat` are the same. */
  stat(path: string) {
    return this.lstat(path);
  }

  async lstat(path: string) {
    this.#step(`stat ${path}`, path);
    const node = this.#find(path);
    if (!node) throw errno("ENOENT", path);
    const { size, mtimeMs } =
      node instanceof FileNode
        ? { size: node.bytes.length, mtimeMs: node.mtimeMs }
        : { size: 0, mtimeMs: 0 };
    return { size, mtimeMs, mtime: new Date(mtimeMs), isFile: () => node instanceof FileNode };
  }

  async readdir(path: string): Promise<string[]> {
    this.#step(`readdir ${path}`, path);
    const node = this.#find(path);
    if (!node) throw errno("ENOENT", path);
    if (node instanceof FileNode) throw errno("ENOTDIR", path);
    return [...node.names.keys()];
  }

  #handle(path: string, node: FileNode | FolderNode) {
    const file = () => {
      if (node instanceof FolderNode) throw errno("EISDIR", path);
      return node;
    };
    let position = 0;
    return {
      stat: async () => this.lstat(path),
      write: async (bytes: Uint8Array, offset = 0) => {
        const target = file();
        const wanted = Math.min(bytes.length - offset, this.largestWrite);
        const take = (count: number) => {
          target.bytes = Buffer.concat([target.bytes, bytes.subarray(offset, offset + count)]);
        };
        try {
          this.#step(`write ${path}`, path);
        } catch (error) {
          take(wanted >> 1); // the disk took a part before the process, or the disk, stopped
          throw error;
        }
        const lies = this.fault?.step === this.steps.length && "lies" in this.fault;
        take(lies ? wanted >> 1 : wanted);
        return { bytesWritten: wanted };
      },
      read: async (buffer: Uint8Array, offset: number, length: number) => {
        this.#step(`read ${path}`, path);
        const chunk = file().bytes.subarray(position, position + length);
        buffer.set(chunk, offset);
        position += chunk.length;
        return { bytesRead: chunk.length };
      },
      sync: async () => {
        this.#step(`flush ${path}`, path);
        if (node instanceof FileNode) node.flushed = node.bytes;
        else if (this.flushesFolders) node.flushed = new Map(node.names);
        else throw errno("EINVAL", path);
      },
      close: async () => this.#step(`close ${path}`, path),
    };
  }

  #step(name: string, path: string): void {
    if (this.#stopped) throw new Stopped();
    this.steps.push(name);
    this.onStep(name);
    if (this.steps.length === this.stopAt) {
      this.#stopped = true;
      throw new Stopped();
    }
    if (this.fault?.step === this.steps.length && "code" in this.fault) {
      throw errno(this.fault.code, path);
    }
  }

  #find(path: string): FileNode | FolderNode | undefined {
    let node: FileNode | FolderNode | undefined = this.#root;
    for (const name of path.split("/").filter(Boolean)) {
      node = node instanceof FolderNode ? node.names.get(name) : undefined;
    }
    return node;
  }

  #folder(path: string): FolderNode {
    const folder = this.#find(path.slice(0, path.lastIndexOf("/")));
    if (!(folder instanceof FolderNode)) throw errno("ENOENT", path);
    return folder;
  }

  #name(path: string): string {
    return path.slice(path.lastIndexOf("/") + 1);
  }
}
