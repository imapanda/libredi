import { ArchiveError, type ListableArchive, type ListedObject, type Sha256 } from "./archive.ts";

/*
 * The check of an archive against what refers to it (docs/operations.md, "The check of the
 * archive"). Both sides come in the order of the addresses and are read side by side, so that the
 * check holds a page of each, whatever their number. It changes nothing.
 *
 * Both go on changing meanwhile: a file is stored before its row, and its row goes before the file.
 * So whatever does not match is asked again on both sides before it is told.
 */

/** A file that something refers to, with the size it was recorded with. */
export interface Reference {
  readonly sha256: Sha256;
  readonly size: number;
}

/** What is known of an address now. */
export type Standing =
  /** Something refers to it. */
  | Reference
  /** Retention has let it go, and its removal from the archive is planned. */
  | "planned"
  /** Nothing knows it. */
  | undefined;

export type Finding =
  /** Something refers to it, and the archive does not have it. */
  | { readonly kind: "missing"; readonly sha256: Sha256; readonly size: number }
  /** Its bytes are not those of its address, or are not as many as recorded. */
  | { readonly kind: "damaged"; readonly sha256: Sha256; readonly detail: string }
  /** The archive has it and could not give its bytes: nothing is known of them. */
  | { readonly kind: "unreadable"; readonly sha256: Sha256; readonly detail: string }
  /**
   * A folder that could not be listed, or not whole: what the references do not name in it is not
   * known. What they name is asked for one by one all the same.
   */
  | { readonly kind: "unlisted"; readonly path: string; readonly detail: string }
  /** Nothing refers to it, and it is not new. */
  | {
      readonly kind: "orphan";
      readonly sha256: Sha256;
      readonly size: number;
      readonly storedAt: Date;
    }
  /** A file among the objects that is not one. */
  | { readonly kind: "stray"; readonly path: string };

export interface CheckCounts {
  /** Objects seen in the archive, and their bytes. */
  objects: number;
  bytes: number;
  /** Files that something refers to. */
  references: number;
  /** Objects whose bytes were read and checked. */
  read: number;
  missing: number;
  damaged: number;
  /** Objects that could not be read, and folders that could not be listed. */
  unreadable: number;
  orphans: number;
  orphanBytes: number;
  /** Objects that nothing refers to yet: stored a moment ago. */
  recent: number;
  /** Objects that retention is about to remove. */
  planned: number;
  strays: number;
}

export interface CheckOptions {
  /** Every reference after `after`, by address. */
  readonly references: AsyncIterable<Reference>;
  /** What is known of an address now: asked before anything is told of it. */
  readonly standing: (sha256: Sha256) => Promise<Standing>;
  readonly onFinding: (finding: Finding) => void | Promise<void>;
  /**
   * Told of the last address that is checked, every so often and when the check stops before its
   * end, to go on from there.
   */
  readonly onProgress?: (reached: Sha256, counts: CheckCounts) => void;
  /** The addresses to check: after `after`, up to `until`. */
  readonly after?: Sha256 | undefined;
  readonly until?: Sha256 | undefined;
  /** Read every object, and check that its bytes are those of its address. */
  readonly read?: boolean;
  /** The pace of the reading, in bytes per second; as fast as it goes by default. */
  readonly bytesPerSecond?: number | undefined;
  /** An object younger than this may not be recorded yet. Default one day. */
  readonly recentMs?: number;
  readonly signal?: AbortSignal;
}

const DAY = 24 * 60 * 60 * 1000;
/**
 * Objects in a row that cannot be read, or folders that cannot be listed: past this, it is the
 * archive that fails, not them.
 */
const UNREADABLE_IN_A_ROW = 20;
/** Progress is told every so many addresses. */
const PROGRESS = 1_000;

/** The parts of the address space: part `k` of `n`, as the addresses it is after and up to. */
export function addressesOfPart(k: number, n: number): { after?: Sha256; until?: Sha256 } {
  if (!(Number.isInteger(k) && Number.isInteger(n) && k >= 1 && k <= n && n <= 65_536)) {
    throw new RangeError(`part ${k}/${n}: expected k/n with 1 <= k <= n <= 65536`);
  }
  const bound = (part: number) => {
    const prefix = Math.floor((part * 65_536) / n) - 1;
    return `${prefix.toString(16).padStart(4, "0")}${"f".repeat(60)}`;
  };
  return {
    ...(k === 1 ? {} : { after: bound(k - 1) }),
    ...(k === n ? {} : { until: bound(k) }),
  };
}

/**
 * Sleeps so that what is read keeps to a pace, in any second: what a slow stretch did not use is not
 * caught up afterwards.
 */
function pacer(bytesPerSecond: number | undefined, signal: AbortSignal | undefined) {
  /** When what was read so far is paid for. */
  let due = performance.now();
  return async (bytes: number): Promise<void> => {
    if (bytesPerSecond === undefined) return;
    due = Math.max(due, performance.now() - 1000) + (bytes / bytesPerSecond) * 1000;
    const wait = due - performance.now();
    if (wait < 5) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, wait);
      function done() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      }
      signal?.addEventListener("abort", done, { once: true });
    });
  };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Checks an archive against its references, and tells each thing that is wrong as it finds it. It
 * throws when either side cannot be read (ArchiveError UNAVAILABLE for the archive), or when it is
 * aborted: what it told is then true, and the rest is not known.
 */
export async function checkArchive(
  archive: ListableArchive,
  options: CheckOptions,
): Promise<CheckCounts> {
  const { standing, onFinding, signal } = options;
  const counts: CheckCounts = {
    objects: 0,
    bytes: 0,
    references: 0,
    read: 0,
    missing: 0,
    damaged: 0,
    unreadable: 0,
    orphans: 0,
    orphanBytes: 0,
    recent: 0,
    planned: 0,
    strays: 0,
  };
  const recentAfter = Date.now() - (options.recentMs ?? DAY);
  const until = options.until ?? "f".repeat(64);
  if (options.after !== undefined && options.after >= until) {
    // Nothing would be looked at, and nothing wrong would be found.
    throw new RangeError("no address is after the first bound and up to the last");
  }
  const pace = pacer(options.bytesPerSecond, signal);
  /** What the listing told of since its last object. */
  const strays: string[] = [];
  const unlisted: { path: string; detail: string }[] = [];
  /** How the addresses of the folders that could not be listed start. */
  const failing = new Set<string>();
  let unreadable = 0;
  let foldersInARow = 0;

  const damaged = async (sha256: Sha256, detail: string) => {
    counts.damaged++;
    await onFinding({ kind: "damaged", sha256, detail });
  };

  /** Tells what the archive said of an object instead of giving it; throws when it fails itself. */
  const refused = async (sha256: Sha256, error: unknown) => {
    if (!(error instanceof ArchiveError)) throw error;
    if (error.code === "CORRUPTED") {
      unreadable = 0;
      await damaged(sha256, message(error));
    } else {
      counts.unreadable++;
      await onFinding({ kind: "unreadable", sha256, detail: message(error) });
      // The objects of a folder that fails are as many as they are: it was counted as one.
      if (failing.has(sha256.slice(0, 2)) || failing.has(sha256.slice(0, 4))) return;
      if (++unreadable >= UNREADABLE_IN_A_ROW) throw error;
    }
  };

  /** Checks an object of the archive that something refers to. */
  const compare = async (object: { sha256: Sha256; size: number }, reference: Reference) => {
    if (object.size !== reference.size) {
      await damaged(object.sha256, `${object.size} bytes, recorded with ${reference.size}`);
    } else if (options.read) {
      await readWhole(object.sha256, reference);
    }
  };

  /** Reads an object to its end, where the archive checks its bytes. */
  const readWhole = async (sha256: Sha256, reference: Reference) => {
    try {
      for await (const chunk of archive.read(sha256)) {
        await pace(chunk.length);
        signal?.throwIfAborted();
      }
      counts.read++;
      unreadable = 0;
    } catch (error) {
      if (error instanceof ArchiveError && error.code === "NOT_FOUND") {
        await notThere(reference); // went since it was listed: as if it had not been there
      } else {
        await refused(sha256, error);
      }
    }
  };

  /** A reference whose object the listing does not have. */
  const notThere = async (reference: Reference) => {
    const now = await standing(reference.sha256);
    if (now === undefined || now === "planned") return; // let go since
    let size: number | undefined;
    try {
      size = (await archive.stat(reference.sha256))?.size;
    } catch (error) {
      await refused(reference.sha256, error);
      return;
    }
    if (size === undefined) {
      counts.missing++;
      await onFinding({ kind: "missing", ...now });
    } else {
      await compare({ sha256: reference.sha256, size }, now); // stored since
    }
  };

  /** An object that the references do not have. */
  const notReferred = async (object: ListedObject) => {
    const now = await standing(object.sha256);
    if (now === "planned") counts.planned++;
    else if (now !== undefined) await compare(object, now);
    else if (object.storedAt.getTime() > recentAfter) counts.recent++;
    else {
      counts.orphans++;
      counts.orphanBytes += object.size;
      const { sha256, size, storedAt } = object;
      await onFinding({ kind: "orphan", sha256, size, storedAt });
    }
  };

  const listing = archive.list({
    ...(options.after === undefined ? {} : { after: options.after }),
    stray: (path) => strays.push(path),
    unlisted: (path, error) => {
      const start = path.replace(/^objects/, "").replaceAll("/", "");
      if (start > until.slice(0, start.length)) return; // of another part
      failing.add(start);
      unlisted.push({ path, detail: message(error) });
      if (++foldersInARow >= UNREADABLE_IN_A_ROW) throw error;
    },
  });
  const objects = listing[Symbol.asyncIterator]();
  const references = options.references[Symbol.asyncIterator]();
  let reached = options.after;
  try {
    const nextObject = async () => {
      try {
        const { value, done } = await objects.next();
        foldersInARow = 0;
        return done || value.sha256 > until ? undefined : value;
      } finally {
        for (const path of strays.splice(0)) {
          counts.strays++;
          await onFinding({ kind: "stray", path });
        }
        for (const folder of unlisted.splice(0)) {
          counts.unreadable++;
          await onFinding({ kind: "unlisted", ...folder });
        }
      }
    };
    const nextReference = async () => {
      const { value, done } = await references.next();
      return done || value.sha256 > until ? undefined : value;
    };
    let object = await nextObject();
    let reference = await nextReference();
    for (let seen = 1; object !== undefined || reference !== undefined; seen++) {
      signal?.throwIfAborted();
      const first: Sha256 =
        reference === undefined || (object !== undefined && object.sha256 <= reference.sha256)
          ? (object?.sha256 as Sha256)
          : reference.sha256;
      const [there, referred] = [object?.sha256 === first, reference?.sha256 === first];
      if (object && there) {
        counts.objects++;
        counts.bytes += object.size;
      }
      if (reference && referred) counts.references++;
      if (object && reference && there && referred) await compare(object, reference);
      else if (reference && referred) await notThere(reference);
      else if (object) await notReferred(object);
      reached = first;
      if (seen % PROGRESS === 0) options.onProgress?.(first, counts);
      if (there) object = await nextObject();
      if (referred) reference = await nextReference();
    }
  } catch (error) {
    if (reached !== undefined) options.onProgress?.(reached, counts);
    throw error;
  } finally {
    await objects.return?.();
    await references.return?.();
  }
  return counts;
}
