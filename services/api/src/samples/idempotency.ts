import { createHash } from "node:crypto";

/** A key used again for another request (HTTP 409): a key names one request. */
export class IdempotencyKeyReused extends Error {
  override readonly name = "IdempotencyKeyReused";
  readonly statusCode = 409;
  constructor() {
    super("This Idempotency-Key was used for another request: choose a new key for a new request.");
  }
}

interface Entry {
  readonly fingerprint: string;
  readonly result: Promise<unknown>;
  readonly at: number;
  /** The size of the result as JSON, once it is known; 0 while the work runs. */
  bytes: number;
}

/**
 * The size of a result as the api sends it: its JSON, in UTF-8. Infinity for one that JSON cannot
 * write (it is then answered, never kept).
 */
function sizeOf(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** What identifies a request for its key: its parameters and its body, in a stable order. */
export function fingerprintOf(value: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v as object)
              .sort()
              .map((key) => [key, canonical((v as Record<string, unknown>)[key])]),
          )
        : v;
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

/**
 * Results of the operations that try things in test (#141), by Idempotency-Key: a request repeated
 * with the same key, by the same token, answers the first result without doing the work again, even
 * while the first is still running. A key is kept 24 hours, the most recent 1 000 at most, and the
 * results kept are bounded in bytes (#531): 32 MiB of JSON in all (several times that in the heap,
 * of an api limited to 512 MiB), the oldest dropped first, and a result
 * over 512 KiB is answered but not kept (a mapping run gives back its whole output). An error is
 * not kept either. A retry whose result was not kept does the work again, as does one that reaches
 * another replica (they are in memory, per replica), which these operations allow (they change
 * nothing).
 */
export class IdempotentResults {
  readonly #entries = new Map<string, Entry>();
  readonly #ttlMs: number;
  readonly #max: number;
  readonly #maxBytes: number;
  readonly #maxEntryBytes: number;
  readonly #now: () => number;
  #bytes = 0;

  constructor(
    options: {
      ttlMs?: number;
      max?: number;
      maxBytes?: number;
      maxEntryBytes?: number;
      now?: () => number;
    } = {},
  ) {
    this.#ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
    this.#max = options.max ?? 1000;
    this.#maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
    this.#maxEntryBytes = options.maxEntryBytes ?? 512 * 1024;
    this.#now = options.now ?? Date.now;
  }

  /** The bytes of the results kept now. */
  get bytes(): number {
    return this.#bytes;
  }

  get size(): number {
    return this.#entries.size;
  }

  #remove(id: string): void {
    const entry = this.#entries.get(id);
    if (entry === undefined) return;
    this.#bytes -= entry.bytes;
    this.#entries.delete(id);
  }

  /** The oldest first, until the count and the bytes are within their bounds. */
  #evict(): void {
    while (this.#entries.size > this.#max || this.#bytes > this.#maxBytes) {
      this.#remove(this.#entries.keys().next().value as string);
    }
  }

  /** The result of `work` for this key, done once; `replayed` says it was done before. */
  async run<T>(
    scope: string,
    key: string | undefined,
    request: unknown,
    work: () => Promise<T>,
  ): Promise<{ result: T; replayed: boolean }> {
    if (key === undefined) return { result: await work(), replayed: false };
    const now = this.#now();
    const id = `${scope}\u0000${key}`;
    const fingerprint = fingerprintOf(request);
    const known = this.#entries.get(id);
    if (known !== undefined && now - known.at < this.#ttlMs) {
      if (known.fingerprint !== fingerprint) throw new IdempotencyKeyReused();
      return { result: (await known.result) as T, replayed: true };
    }
    const result = work();
    const entry: Entry = { fingerprint, result, at: now, bytes: 0 };
    this.#remove(id);
    this.#entries.set(id, entry);
    this.#evict();
    let value: T;
    try {
      value = await result;
    } catch (error) {
      if (this.#entries.get(id) === entry) this.#remove(id);
      throw error;
    }
    if (this.#entries.get(id) === entry) {
      const bytes = sizeOf(value);
      if (bytes > this.#maxEntryBytes) {
        this.#remove(id);
      } else {
        entry.bytes = bytes;
        this.#bytes += bytes;
        this.#evict();
      }
    }
    return { result: value, replayed: false };
  }
}
