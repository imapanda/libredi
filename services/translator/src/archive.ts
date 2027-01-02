import { type Archive, ArchiveError, FilesystemArchive } from "@libredi/archive";

/**
 * What the translator asks of the shared archive (`@libredi/archive`): it reads an input file by its
 * SHA-256, within a size limit, and writes an output file. The archive throws `ArchiveError` with a
 * code for what is wrong with an object; `UNAVAILABLE` (a disk, a volume, a network that fails), and
 * anything else it throws, means that the archive does not answer.
 */

/** The archive does not answer: the disk, the volume or the network failed. */
export class ArchiveUnavailableError extends Error {
  constructor(cause?: unknown) {
    super(
      cause === undefined
        ? "The archive does not answer in time."
        : `The archive does not answer: ${String(cause)}`,
      { cause },
    );
    this.name = "ArchiveUnavailableError";
  }
}

/** The input file is larger than the translator accepts. */
export class InputTooLargeError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`The input file is larger than the ${limit} bytes accepted.`);
    this.name = "InputTooLargeError";
    this.limit = limit;
  }
}

/**
 * The size of a file, or the error that reading it would give: not in the archive, or larger than
 * `maxBytes`.
 */
export async function sizeOf(archive: Archive, sha256: string, maxBytes: number): Promise<number> {
  let found: { size: number } | undefined;
  try {
    found = await archive.stat(sha256);
  } catch (error) {
    throw failure(error);
  }
  if (found === undefined) {
    throw new ArchiveError("NOT_FOUND", `The archive has no object ${sha256}`, sha256);
  }
  if (found.size > maxBytes) throw new InputTooLargeError(maxBytes);
  return found.size;
}

/** What went wrong in the archive, as an error the service knows how to answer. */
function failure(error: unknown): unknown {
  const answered = error instanceof ArchiveError && error.code !== "UNAVAILABLE";
  return answered ||
    error instanceof InputTooLargeError ||
    error instanceof ArchiveUnavailableError
    ? error
    : new ArchiveUnavailableError(error);
}

/**
 * The bytes of a file, read as a stream and refused once they exceed `maxBytes`, so that a huge file
 * is never held in memory. A file that is missing is `ArchiveError` NOT_FOUND, a damaged one is
 * CORRUPTED (the archive checks the address when the stream ends), a file that is too large is
 * {@link InputTooLargeError}, and a failing archive is {@link ArchiveUnavailableError}. It reads no
 * further once `signal` is aborted.
 */
export async function readInput(
  archive: Archive,
  sha256: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of archive.read(sha256)) {
      if (signal?.aborted) throw new ArchiveUnavailableError();
      size += chunk.byteLength;
      if (size > maxBytes) {
        throw new InputTooLargeError(maxBytes);
      }
      chunks.push(chunk);
    }
  } catch (error) {
    throw failure(error);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * What `work` gives, or {@link ArchiveUnavailableError} once it has taken `ms`. A call to a disk or to
 * a network volume that hangs cannot be stopped: `held` receives the promise of the work, for the
 * caller to count it until it ends.
 */
export async function withinTime<T>(
  ms: number,
  held: Promise<unknown>[],
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const late = new AbortController();
  const doing = work(late.signal);
  held.push(doing);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      doing,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          late.abort();
          reject(new ArchiveUnavailableError());
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Writes an output file and returns its reference. The same bytes again are not written twice. */
export async function storeOutput(
  archive: Archive,
  bytes: Uint8Array,
): Promise<{ sha256: string; size: number }> {
  try {
    const { sha256, size } = await archive.put(bytes);
    return { sha256, size };
  } catch (error) {
    throw failure(error);
  }
}

/**
 * The archive in a directory (`FilesystemArchive`), opened at the first call and again at the next
 * one after a failure to open it. A replica whose volume is not there yet or not writable starts,
 * answers its health check and says 503 to the mappings, as in the other cases of an archive that
 * does not answer, instead of refusing to start.
 */
export function directoryArchive(root: string): Archive {
  let opened: Promise<FilesystemArchive> | undefined;
  const open = (): Promise<FilesystemArchive> => {
    opened ??= FilesystemArchive.open(root).catch((error: unknown) => {
      opened = undefined;
      throw error;
    });
    return opened;
  };
  return {
    put: async (content, options) => (await open()).put(content, options),
    get: async (sha256) => (await open()).get(sha256),
    read: async function* (sha256) {
      yield* (await open()).read(sha256);
    },
    stat: async (sha256) => (await open()).stat(sha256),
    has: async (sha256) => (await open()).has(sha256),
  };
}
