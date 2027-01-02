/*
 * Randomness by name. Each decision of a run (how long an answer takes, whether a statement
 * fails) has an address, such as `worker-1 COMMIT #14`, and is drawn from the seed and that
 * address alone, not from one stream of numbers. So a run is the same each time for one seed, and
 * removing one fault from it leaves the other decisions as they were: a failing run can be made
 * smaller without becoming another run.
 */

/** 32 bits from a text and a seed: FNV-1a, then the finalizer of MurmurHash3, which spreads them. */
function hash(seed: number, text: string): number {
  let h = 0x811c9dc5 ^ seed;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export class Dice {
  readonly #seed: number;

  constructor(seed: number) {
    // Seeds 1, 2, 3... differ by a bit or two: mixed once, so that their runs have nothing in common.
    this.#seed = hash(0x9e3779b9, `seed ${seed}`);
  }

  /** From 0 (included) to 1 (excluded), the same for the same address. */
  roll(address: string): number {
    return hash(this.#seed, address) / 2 ** 32;
  }

  chance(address: string, probability: number): boolean {
    return this.roll(address) < probability;
  }

  /** A whole number from `from` to `to`, both included. */
  between(address: string, from: number, to: number): number {
    return from + Math.floor(this.roll(address) * (to - from + 1));
  }

  pick<T>(address: string, among: readonly T[]): T {
    if (among.length === 0) throw new Error(`nothing to pick from, for ${address}`);
    return among[this.between(address, 0, among.length - 1)] as T;
  }

  /** A stream of numbers of its own, for code that takes a `Math.random`. */
  stream(address: string): () => number {
    let n = 0;
    return () => this.roll(`${address} ${n++}`);
  }
}
