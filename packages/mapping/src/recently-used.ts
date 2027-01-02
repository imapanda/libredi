/**
 * The values used last, up to a weight in all: a new one takes the place of those that have been
 * left alone the longest. One that is heavier than all of it together is kept by itself.
 */
export class RecentlyUsed<V> {
  readonly #most: number;
  readonly #weigh: (key: string) => number;
  readonly #entries = new Map<string, { readonly value: V; readonly weight: number }>();
  #weight = 0;

  /** `weigh` gives the weight of a value from its key, for those put without theirs. */
  constructor(most: number, weigh: (key: string) => number = () => 1) {
    this.#most = most;
    this.#weigh = weigh;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(key: string): V | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    // A Map gives its entries in the order they were put in: the first is the one to go.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, weight = this.#weigh(key)): void {
    this.#drop(key);
    for (const oldest of this.#entries.keys()) {
      if (this.#weight + weight <= this.#most) break;
      this.#drop(oldest);
    }
    this.#entries.set(key, { value, weight });
    this.#weight += weight;
  }

  #drop(key: string): void {
    const entry = this.#entries.get(key);
    if (entry === undefined) return;
    this.#entries.delete(key);
    this.#weight -= entry.weight;
  }
}
