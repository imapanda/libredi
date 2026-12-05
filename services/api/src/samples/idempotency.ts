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
 * while the first is still running. A key is kept 24 hours, the most recent 1 000 at most; an
 * error is not kept, so a retry after one does the work. In memory, per replica: a retry that
 * reaches another replica does the work again, which these operations allow (they change nothing).
 */
export class IdempotentResults {
  readonly #entries = new Map<string, Entry>();
  readonly #ttlMs: number;
  readonly #max: number;
  readonly #now: () => number;

  constructor(options: { ttlMs?: number; max?: number; now?: () => number } = {}) {
    this.#ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
    this.#max = options.max ?? 1000;
    this.#now = options.now ?? Date.now;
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
    this.#entries.delete(id);
    this.#entries.set(id, { fingerprint, result, at: now });
    while (this.#entries.size > this.#max) {
      this.#entries.delete(this.#entries.keys().next().value as string);
    }
    try {
      return { result: await result, replayed: false };
    } catch (error) {
      if (this.#entries.get(id)?.result === result) this.#entries.delete(id);
      throw error;
    }
  }
}
