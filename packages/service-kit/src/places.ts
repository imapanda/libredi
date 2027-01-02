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
  readonly lane: Lane;
  readonly start: () => void;
  readonly refuse: (reason: Refusal) => void;
  readonly since: number;
  previous: Waiter | undefined;
  next: Waiter | undefined;
  queued: boolean;
}

/** A line of waiters, in the order they came: a linked list, to leave it from anywhere at no cost. */
interface Lane {
  first: Waiter | undefined;
  last: Waiter | undefined;
}

/**
 * A fixed number of places, and a short queue for them. What a service does past its capacity is
 * decided here: the places stay full, a little work waits, and the rest is told no at once, for the
 * price of a comparison. Work that waits is taken in the order it came, and one that waited too
 * long is refused rather than started for a caller that has probably given up.
 *
 * Work that had a place and gave it back for a while (its client was slow to send) comes back ahead
 * of the work that never had one: what was already spent on it is not thrown away.
 *
 * Every operation takes the same time whatever the number that wait, and one timer serves them all:
 * they wait equally long, so the first of each line is always its first to run out of time.
 */
export class Places {
  readonly limits: PlaceLimits;
  readonly #now: () => number;
  readonly #returning: Lane = { first: undefined, last: undefined };
  readonly #arriving: Lane = { first: undefined, last: undefined };
  #taken = 0;
  #waiting = 0;
  #timer: NodeJS.Timeout | undefined;
  #closed = false;
  #filling = false;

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
   *
   * `returning`: this work had a place before. It goes ahead of the others and always has room to
   * wait, so its caller bounds how many there are.
   */
  enter(
    start: () => void,
    refuse: (reason: Refusal) => void,
    options: { readonly returning?: boolean } = {},
  ): () => void {
    const returning = options.returning === true;
    // Work that was started goes on, and that is what comes back.
    if (this.#closed && !returning) {
      refuse("closing");
      return () => {};
    }
    // Nobody waits while a place is free, but for the moment in which #fill hands them out.
    if (this.#taken < this.limits.atOnce && this.#waiting === 0) {
      this.#taken += 1;
      start();
      return () => {};
    }
    if (this.limits.maxWaitMs === 0 || (!returning && this.#waiting >= this.limits.waiting)) {
      refuse("full");
      return () => {};
    }
    const lane = returning ? this.#returning : this.#arriving;
    const waiter: Waiter = {
      lane,
      // It is called from whatever gave a place back: without this, it would go on in the trace
      // context of another request.
      start: AsyncResource.bind(start),
      refuse: AsyncResource.bind(refuse),
      since: this.#now(),
      previous: lane.last,
      next: undefined,
      queued: true,
    };
    if (lane.last === undefined) lane.first = waiter;
    else lane.last.next = waiter;
    lane.last = waiter;
    this.#waiting += 1;
    this.#arm();
    return () => {
      if (waiter.queued) this.#remove(waiter);
    };
  }

  /** Gives a place back: the next that waits takes it. */
  leave(): void {
    if (this.#taken === 0) throw new Error("no place is taken");
    this.#taken -= 1;
    this.#fill();
  }

  /**
   * Refuses what waits for its first place, and whatever comes from now on. Work that was started
   * goes on, and takes its place again if it gave it back for a while.
   */
  close(): void {
    this.#closed = true;
    const lane = this.#arriving;
    for (let waiter = lane.first; waiter !== undefined; waiter = lane.first) {
      this.#remove(waiter);
      waiter.refuse("closing");
    }
  }

  #next(): Waiter | undefined {
    return this.#returning.first ?? this.#arriving.first;
  }

  /** A loop, not a recursion: work that ends as it starts gives its place back from inside it. */
  #fill(): void {
    if (this.#filling) return;
    this.#filling = true;
    try {
      while (this.#taken < this.limits.atOnce) {
        const next = this.#next();
        if (next === undefined) break;
        this.#remove(next);
        this.#taken += 1;
        next.start();
      }
    } finally {
      this.#filling = false;
    }
  }

  #remove(waiter: Waiter): void {
    waiter.queued = false;
    if (waiter.previous === undefined) waiter.lane.first = waiter.next;
    else waiter.previous.next = waiter.next;
    if (waiter.next === undefined) waiter.lane.last = waiter.previous;
    else waiter.next.previous = waiter.previous;
    waiter.previous = undefined;
    waiter.next = undefined;
    this.#waiting -= 1;
  }

  /** One timer, for the one that came first; it may fire early when that one has gone since. */
  #arm(): void {
    if (this.#timer !== undefined) return;
    const since = Math.min(
      this.#returning.first?.since ?? Number.POSITIVE_INFINITY,
      this.#arriving.first?.since ?? Number.POSITIVE_INFINITY,
    );
    if (since === Number.POSITIVE_INFINITY) return;
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined;
        const late = this.#now() - this.limits.maxWaitMs;
        for (const lane of [this.#returning, this.#arriving]) {
          for (
            let waiter = lane.first;
            waiter !== undefined && waiter.since <= late;
            waiter = lane.first
          ) {
            this.#remove(waiter);
            waiter.refuse("waited");
          }
        }
        this.#arm();
      },
      Math.max(1, Math.ceil(since + this.limits.maxWaitMs - this.#now())),
    );
    this.#timer.unref();
  }
}
