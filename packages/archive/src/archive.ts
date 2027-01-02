import { createHash } from "node:crypto";

/** A SHA-256 digest as 64 lowercase hexadecimal characters: the address of an object. */
export type Sha256 = string;

const ADDRESS = /^[0-9a-f]{64}$/;

export type ArchiveErrorCode =
  /** The text given as an address is not 64 lowercase hexadecimal characters. */
  | "INVALID_ADDRESS"
  /** No object has this address. */
  | "NOT_FOUND"
  /** The stored bytes no longer hash to their address: the object is damaged. */
  | "CORRUPTED"
  /** The bytes given to `put` do not hash to the address the caller expected. */
  | "HASH_MISMATCH"
  /** The content given to `put` is larger than the store takes: nothing was stored. */
  | "TOO_LARGE"
  /**
   * The store could not be read or written: a full disk, a volume that went, a connection cut. It
   * says nothing against the object or the bytes: the same call may work later. `cause` is the
   * system's own error.
   */
  | "UNAVAILABLE";

/** The one error of an archive, with a code to switch on and a message for people. */
export class ArchiveError extends Error {
  override readonly name = "ArchiveError";
  readonly code: ArchiveErrorCode;
  /** The address concerned, when there is one. */
  readonly address: string | null;

  constructor(
    code: ArchiveErrorCode,
    message: string,
    address: string | null = null,
    options?: { cause: unknown },
  ) {
    super(message, options);
    this.code = code;
    this.address = address;
  }
}

/** What `put` did. */
export interface PutResult {
  sha256: Sha256;
  size: number;
  /**
   * False when an object with these bytes was already there (deduplication), or may have been: a
   * store whose answer to a first try was lost finds the object there at the next one.
   */
  created: boolean;
}

export interface PutOptions {
  /**
   * The address the caller computed: when the bytes hash to something else, nothing is stored and
   * `put` throws HASH_MISMATCH. For an intake that already knows the hash of what it received.
   */
  expectedSha256?: Sha256;
}

/** The bytes to store: all at once, or as a stream of chunks (a Node.js `Readable` is one). */
export type Content = Uint8Array | AsyncIterable<Uint8Array>;

/** An object of the archive, as a listing gives it: without reading its bytes. */
export interface ListedObject {
  sha256: Sha256;
  size: number;
  /** When its bytes were last given to the archive; in S3, when they first were. */
  storedAt: Date;
}

export interface ListOptions {
  /** Only the objects after this address, which need not exist: to go on with a listing. */
  after?: Sha256;
  /**
   * Told of each file or key among the objects that is not one (its name is not the address of its
   * place), by its path in the archive. A listing passes over them by default.
   */
  stray?: (path: string) => void;
  /**
   * Told of each folder that could not be listed, or not whole, by its path in the archive: the
   * listing then goes on after it. It throws to stop the listing. Without it, the first one does;
   * a store without folders tells of none.
   */
  unlisted?: (path: string, error: ArchiveError) => void;
}

/**
 * A content-addressed archive: an object is stored once under the SHA-256 of its bytes and never
 * changes. Every backend (filesystem, S3) passes the same conformance suite
 * (`@libredi/archive/testing`).
 */
export interface Archive {
  /**
   * Stores bytes and returns their address, once they would survive a power cut. Atomic: a reader
   * sees the whole object or nothing, whenever a write is interrupted. An object already there stays
   * as it is, unless it is damaged. An error thrown by `content` itself comes back as it is.
   */
  put(content: Content, options?: PutOptions): Promise<PutResult>;
  /** The bytes of an object, checked against their address: CORRUPTED when they do not match. */
  get(sha256: Sha256): Promise<Uint8Array>;
  /**
   * The bytes of an object as a stream, for a large one. The address is checked at the end: the
   * stream throws CORRUPTED instead of finishing when the bytes do not match, so a consumer must
   * not act on what it read before the stream ends.
   */
  read(sha256: Sha256): AsyncIterable<Uint8Array>;
  /** The size of an object, or undefined when there is none. Does not read the bytes. */
  stat(sha256: Sha256): Promise<{ size: number } | undefined>;
  has(sha256: Sha256): Promise<boolean>;
}

/** An archive whose objects can be listed: for what looks after all of them, never for a job. */
export interface ListableArchive extends Archive {
  /**
   * Every object, by address, a few thousand at most in memory whatever their number. What is
   * stored or removed while the listing goes on may be in it or not.
   */
  list(options?: ListOptions): AsyncIterable<ListedObject>;
  /** When an object was stored, as a listing says it; undefined when there is none. */
  storedAt(sha256: Sha256): Promise<Date | undefined>;
  /**
   * Leaves the id of a database (a UUID) in the archive that holds its files, for good, and gives the
   * ids there, in order. Who removes files has to be alone: two databases on one archive do not
   * know each other's.
   */
  claim(database: string): Promise<string[]>;
  /** The ids of the databases that claimed the archive, in order. */
  claims(): Promise<string[]>;
}

/**
 * An archive whose objects can be removed: only for retention (`applyRetention`), which decides
 * when no record needs an object any more. Nothing else removes or changes an object.
 */
export interface RemovableArchive extends Archive {
  /** Removes an object; false when there was none. */
  remove(sha256: Sha256): Promise<boolean>;
}

/** Whether a name is the id of a database that claims an archive. */
export const isClaim = (name: string): boolean =>
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(name);

/** Throws a RangeError unless `database` is the id of one, before it is part of a path. */
export function checkClaim(database: string): string {
  if (!isClaim(database)) throw new RangeError("the id of a database is a UUID, in lower case");
  return database;
}

/** Whether a text is an address: 64 lowercase hexadecimal characters. */
export const isAddress = (text: string): boolean => ADDRESS.test(text);

/** Throws INVALID_ADDRESS unless `sha256` is 64 lowercase hexadecimal characters. */
export function checkAddress(sha256: string): Sha256 {
  if (typeof sha256 !== "string" || !ADDRESS.test(sha256)) {
    const shown = typeof sha256 === "string" ? JSON.stringify(sha256.slice(0, 80)) : typeof sha256;
    throw new ArchiveError(
      "INVALID_ADDRESS",
      `${shown} is not an archive address: expected 64 lowercase hexadecimal characters (a SHA-256)`,
    );
  }
  return sha256;
}

/** The SHA-256 address of bytes. */
export function sha256Of(bytes: Uint8Array): Sha256 {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The chunks of a content, one array or a stream. */
export async function* chunksOf(content: Content): AsyncIterable<Uint8Array> {
  if (content instanceof Uint8Array) {
    yield content;
    return;
  }
  for await (const chunk of content) {
    if (!(chunk instanceof Uint8Array)) {
      throw new TypeError("an archive stores bytes: each chunk must be a Uint8Array");
    }
    yield chunk;
  }
}

export const notFound = (sha256: Sha256): ArchiveError =>
  new ArchiveError("NOT_FOUND", `No object ${sha256} in the archive`, sha256);

export const damaged = (sha256: Sha256, how: string): ArchiveError =>
  new ArchiveError(
    "CORRUPTED",
    `Object ${sha256} is damaged: ${how}. Restore it from a backup or from its source.`,
    sha256,
  );

export const corrupted = (sha256: Sha256, actual: Sha256): ArchiveError =>
  damaged(sha256, `its bytes hash to ${actual}`);

export const mismatch = (expected: Sha256, actual: Sha256): ArchiveError =>
  new ArchiveError(
    "HASH_MISMATCH",
    `The bytes hash to ${actual}, not to the expected ${expected}: nothing was stored`,
    expected,
  );

export const unavailable = (what: string, cause: unknown, address: string | null = null) =>
  new ArchiveError(
    "UNAVAILABLE",
    `The archive could not ${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
    address,
    { cause },
  );

/** Runs a step of a store: what it throws that is not an answer of the archive is UNAVAILABLE. */
export async function answering<T>(
  what: string,
  address: string | null,
  step: () => Promise<T>,
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    throw error instanceof ArchiveError ? error : unavailable(what, error, address);
  }
}

/**
 * Joins chunks into one array. The only chunk is given as it is, unless it is a Buffer: that one may
 * be a view of a pool that others write to, and its `slice` is not that of a Uint8Array.
 */
export function concat(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const [only] = chunks;
  if (only && chunks.length === 1 && !Buffer.isBuffer(only)) return only;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
