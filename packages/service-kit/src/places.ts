import { AsyncResource } from "node:async_hooks";

/** What one class of work may take of a replica. */
export interface PlaceLimits {
  /** Pieces of work done at once. */
  readonly atOnce: number;
  /** Pieces of work that may wait for a place; one more is refused at once. */
  readonly waiting: number;
  /** Longest wait for a place, in milliseconds; past it, the work is refused. */
  readonly maxWaitMs: number;
}

/** Why work was refused: no room to wait, waited too long, or the service is stopping. */
export type Refusal = "full" | "waited" | "closing";

interface Waiter {
  readonly start: () => void;
  readonly refuse: (reason: Refusal) => void;
  readonly since: number;
  previous: Waiter | undefined;
  next: Waiter | undefined;
  queued: boolean;
}

/**
 * A fixed number of places, and a short queue for them. What a service does past its capacity is
 * decided here: the places stay full, a little work waits, and the rest is told no at once, for the
 * price of a comparison. Work that waits is taken in the order it came, and one that waited too
 * long is refused rather than started for a caller that has probably given up.
 *
 * Every operation takes the same time whatever the number that wait, and one timer serves them all:
 * they wait equally long, so the first in the queue is always the first to run out of time.
 */
export class Places {
  readonly limits: PlaceLimits;
  readonly #now: () => number;
  #taken = 0;
  #waiting = 0;
  #first: Waiter | undefined;
  #last: Waiter | undefined;
  #timer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(limits: PlaceLimits, now: () => number = () => performance.now()) {
    for (const [name, value, least] of [
      ["atOnce", limits.atOnce, 1],
      ["waiting", limits.waiting, 0],
      ["maxWaitMs", limits.maxWaitMs, 0],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < least) {
        throw new Error(`${name} must be a whole number of at least ${least}, got ${value}`);
      }
    }
    this.limits = limits;
    this.#now = now;
  }

  /** Places taken now. */
  get taken(): number {
    return this.#taken;
  }

  /** Pieces of work that wait for a place now. */
  get waiting(): number {
    return this.#waiting;
  }

  /**
   * Calls `start` once there is a place, at once when there is one, or `refuse`: exactly one of the
   * two, once. Work that was started gives its place back with {@link leave}, once. The function it
   * returns takes work that still waits out of the queue (its caller left): then neither is called.
   */
  enter(start: () => void, refuse: (reason: Refusal) => void): () => void {
    if (this.#closed) {
      refuse("closing");
      return () => {};
    }
    // Nobody waits while a place is free: leave() hands a place over before it frees it.
    if (this.#taken < this.limits.atOnce) {
      this.#taken += 1;
      start();
      return () => {};
    }
    if (this.#waiting >= this.limits.waiting || this.limits.maxWaitMs === 0) {
      refuse("full");
      return () => {};
    }
    const waiter: Waiter = {
      // It is called from whatever gave a place back: without this, it would go on in the trace
      // context of another request.
      start: AsyncResource.bind(start),
      refuse: AsyncResource.bind(refuse),
      since: this.#now(),
      previous: this.#last,
      next: undefined,
      queued: true,
    };
    if (this.#last === undefined) this.#first = waiter;
    else this.#last.next = waiter;
    this.#last = waiter;
    this.#waiting += 1;
    this.#arm();
    return () => {
      if (waiter.queued) this.#remove(waiter);
    };
  }

  /** Gives a place back: the first that waits takes it. */
  leave(): void {
    if (this.#taken === 0) throw new Error("no place is taken");
    const next = this.#first;
    if (next === undefined) {
      this.#taken -= 1;
      return;
    }
    // The place goes from one to the other: it is never free while work waits for it.
    this.#remove(next);
    next.start();
  }

  /** Refuses what waits, and whatever comes from now on. Work that was started goes on. */
  close(): void {
    this.#closed = true;
    for (let waiter = this.#first; waiter !== undefined; waiter = this.#first) {
      this.#remove(waiter);
      waiter.refuse("closing");
    }
  }

  #remove(waiter: Waiter): void {
    waiter.queued = false;
    if (waiter.previous === undefined) this.#first = waiter.next;
    else waiter.previous.next = waiter.next;
    if (waiter.next === undefined) this.#last = waiter.previous;
    else waiter.next.previous = waiter.previous;
    waiter.previous = undefined;
    waiter.next = undefined;
    this.#waiting -= 1;
  }

  /** One timer, for the first in the queue; it may fire early when the first has changed since. */
  #arm(): void {
    if (this.#timer !== undefined || this.#first === undefined) return;
    const left = this.#first.since + this.limits.maxWaitMs - this.#now();
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined;
        const late = this.#now() - this.limits.maxWaitMs;
        for (
          let waiter = this.#first;
          waiter !== undefined && waiter.since <= late;
          waiter = this.#first
        ) {
          this.#remove(waiter);
          waiter.refuse("waited");
        }
        this.#arm();
      },
      Math.max(1, Math.ceil(left)),
    );
    this.#timer.unref();
  }
}
