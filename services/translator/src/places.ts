/** What a document is, as far as its turn goes. */
export interface Ask {
  /** Whose turn it takes: the documents of one key share one turn. */
  readonly key: string;
  /** What it is expected to cost, in milliseconds of a worker. */
  readonly cost: number;
  /** It may hold a worker for long: such documents never have every worker while small ones come. */
  readonly large: boolean;
}

/** Why a document has no place: it waited too long, or the service is stopping. */
export type Refusal = "waited" | "closing";

export class NoPlaceError extends Error {
  readonly reason: Refusal;

  constructor(reason: Refusal) {
    super(`no place: ${reason}`);
    this.name = "NoPlaceError";
    this.reason = reason;
  }
}

/** The caller left while its document was waiting: there is nobody to answer. */
export class CallerLeftError extends Error {
  constructor() {
    super("the caller left");
    this.name = "CallerLeftError";
  }
}

export interface PlacesOptions {
  /** Documents that have a place at once. */
  readonly places: number;
  /** How many of them may be large, while there are small ones too. */
  readonly large: number;
  /** How many may be large once no small one has come for `quietMs`. */
  readonly largeAlone: number;
  /**
   * How long after the last small document the next one is still expected, in milliseconds. A batch of
   * large files then has every worker, and the first small document to come waits for one of them to
   * end, once: the others find a worker kept for them again.
   */
  readonly quietMs: number;
  /** Longest wait, in milliseconds; past it, the document is refused. */
  readonly maxWaitMs: number;
}

interface Waiter {
  readonly ask: Ask;
  readonly order: number;
  readonly start: () => void;
  readonly refuse: (error: Error) => void;
}

/** The documents of one key that wait, and what the key has used. */
interface Line {
  readonly small: Waiter[];
  readonly large: Waiter[];
  /** Time of a worker used by the key, counted from where the others were when it came. */
  used: number;
  /** Documents of the key that have a place. */
  placed: number;
}

/**
 * The places of a replica, and who has the next one. The documents of a key wait behind each other,
 * and the keys share the time of the workers: the next place goes to the key that has used the
 * least. So a flow that sends ten thousand documents, or documents that each take as long as they
 * are allowed to, makes its own wait, and the others wait for a document or two. A flow is told by its
 * mapping: two versions of one are two keys.
 *
 * The cost of a document is guessed when it starts and corrected when it ends: a mapping that runs
 * to the time limit on a few bytes pays for what it took.
 */
export class FairPlaces {
  readonly #options: PlacesOptions;
  /** The keys that wait or have a place. The others are forgotten: a mapping version is for ever. */
  readonly #lines = new Map<string, Line>();
  #taken = 0;
  #large = 0;
  /** When the last small document came. */
  #lastSmall = Number.NEGATIVE_INFINITY;
  #quiet: ReturnType<typeof setTimeout> | undefined;
  #waiting = 0;
  #waitingLarge = 0;
  #order = 0;
  #closed = false;

  constructor(options: PlacesOptions) {
    this.#options = options;
  }

  /** Documents that have a place. */
  get taken(): number {
    return this.#taken;
  }

  /** Documents that wait for one. */
  get waiting(): number {
    return this.#waiting;
  }

  /** Keys that wait or have a place. */
  get keys(): number {
    return this.#lines.size;
  }

  /**
   * Waits for a place and gives the function that leaves it, to call once the work is over with the
   * time a worker spent on the document, in milliseconds, none when no worker had it. Fails
   * with {@link NoPlaceError}, or with {@link CallerLeftError} when `left` is aborted meanwhile.
   */
  async enter(ask: Ask, left: AbortSignal): Promise<(workerMs: number) => void> {
    if (left.aborted) throw new CallerLeftError();
    if (this.#closed) throw new NoPlaceError("closing");
    if (!ask.large) this.#lastSmall = performance.now();
    const line = this.#lineOf(ask.key);
    if (this.#taken >= this.#options.places || !this.#mayStart(ask)) {
      await this.#wait(ask, line, left);
    } else {
      this.#take(ask, line);
    }
    let here = true;
    return (workerMs) => {
      if (!here) return;
      here = false;
      // Not the time it had its place: some of that was spent behind another flow's document, or on a
      // slow archive. And never less than the guess: a document that fails at once was still read.
      line.used += Math.max(0, workerMs - ask.cost);
      line.placed -= 1;
      this.#taken -= 1;
      if (ask.large) this.#large -= 1;
      this.#forget(ask.key, line);
      this.#next();
    };
  }

  /** Refuses the documents that wait, and those that come from now on. */
  close(): void {
    this.#closed = true;
    clearTimeout(this.#quiet);
    for (const { small, large } of [...this.#lines.values()]) {
      for (const waiter of [...small, ...large]) waiter.refuse(new NoPlaceError("closing"));
    }
  }

  #wait(ask: Ask, line: Line, left: AbortSignal): Promise<void> {
    const queue = ask.large ? line.large : line.small;
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        left.removeEventListener("abort", leave);
        this.#waiting -= 1;
        if (ask.large) this.#waitingLarge -= 1;
      };
      const waiter: Waiter = {
        ask,
        order: this.#order++,
        start: () => {
          done();
          resolve();
        },
        refuse: (error) => {
          done();
          queue.splice(queue.indexOf(waiter), 1);
          this.#forget(ask.key, line);
          reject(error);
        },
      };
      const leave = () => waiter.refuse(new CallerLeftError());
      const timer = setTimeout(
        () => waiter.refuse(new NoPlaceError("waited")),
        this.#options.maxWaitMs,
      );
      left.addEventListener("abort", leave, { once: true });
      queue.push(waiter);
      this.#waiting += 1;
      if (ask.large) this.#waitingLarge += 1;
      this.#nextWhenQuiet();
    });
  }

  /** The line of a key; a new one starts level with the one that has used the least. */
  #lineOf(key: string): Line {
    let line = this.#lines.get(key);
    if (line === undefined) {
      let used = Number.POSITIVE_INFINITY;
      for (const other of this.#lines.values()) used = Math.min(used, other.used);
      line = { small: [], large: [], used: Number.isFinite(used) ? used : 0, placed: 0 };
      this.#lines.set(key, line);
    }
    return line;
  }

  #forget(key: string, line: Line): void {
    if (line.placed === 0 && line.small.length === 0 && line.large.length === 0) {
      this.#lines.delete(key);
    }
  }

  #mayStart(ask: Ask): boolean {
    return !ask.large || this.#roomForLarge();
  }

  #take(ask: Ask, line: Line): void {
    this.#taken += 1;
    if (ask.large) this.#large += 1;
    line.placed += 1;
    line.used += ask.cost;
  }

  #next(): void {
    this.#give();
    this.#nextWhenQuiet();
  }

  /** Gives the free places: to the key that has used the least, and within it to who came first. */
  #give(): void {
    while (this.#taken < this.#options.places) {
      let best: Line | undefined;
      for (const line of this.#lines.values()) {
        const ready = line.small.length > 0 || (line.large.length > 0 && this.#roomForLarge());
        if (ready && (best === undefined || line.used < best.used)) best = line;
      }
      if (best === undefined) return;
      const [small, large] = [best.small[0], this.#roomForLarge() ? best.large[0] : undefined];
      const first =
        large !== undefined && (small === undefined || large.order < small.order)
          ? best.large.shift()
          : best.small.shift();
      if (first === undefined) return;
      this.#take(first.ask, best);
      first.start();
    }
  }

  #roomForLarge(): boolean {
    const { large, largeAlone, quietMs } = this.#options;
    return this.#large < (performance.now() - this.#lastSmall < quietMs ? large : largeAlone);
  }

  /** Nothing else happens when the small documents stop coming: this gives the places then. */
  #nextWhenQuiet(): void {
    if (this.#waitingLarge === 0 || this.#quiet !== undefined) return;
    const left = this.#lastSmall + this.#options.quietMs - performance.now();
    if (left <= 0) return;
    this.#quiet = setTimeout(() => {
      this.#quiet = undefined;
      this.#next();
    }, Math.ceil(left));
    this.#quiet.unref();
  }
}
