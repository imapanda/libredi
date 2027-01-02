/*
 * Work on the documents of a file, a few at a time. One after the other, 10,000 documents wait for
 * 10,000 writes to a disk or calls to the translator; all at once, they hold as many files open and
 * as many documents in memory. Here both the time and the memory of a step are bounded.
 */

/** What became of some items: the results up to the first that failed, in the order of the items. */
export interface Progress<R> {
  readonly results: R[];
  /** Why the item after those results failed; null when none did. */
  readonly failure: { readonly error: unknown } | null;
}

/**
 * Works on `items`, at most `atOnce` at a time, each taken when there is a place for it. No other
 * is started once one has failed, or once `goOn`, given how many were, says to stop (the first is
 * started in any case); those started are waited for. Items start in order, so the failure given is always that of the
 * first item that fails, and every item before it has its result.
 */
export async function advance<T, R>(
  items: Iterable<T>,
  atOnce: number,
  work: (item: T, index: number) => Promise<R>,
  goOn: (started: number) => boolean = () => true,
): Promise<Progress<R>> {
  const source = items[Symbol.iterator]();
  const results: R[] = [];
  const failures: { index: number; error: unknown }[] = [];
  let started = 0;
  const lane = async (): Promise<void> => {
    while (failures.length === 0 && (started === 0 || goOn(started))) {
      const index = started;
      try {
        const item = source.next();
        if (item.done === true) return;
        started++;
        results[index] = await work(item.value, index);
      } catch (error) {
        failures.push({ index, error });
      }
    }
  };
  await Promise.all(Array.from({ length: atOnce }, lane));
  const [first] = failures.sort((a, b) => a.index - b.index);
  if (first === undefined) return { results, failure: null };
  return { results: results.slice(0, first.index), failure: { error: first.error } };
}

/** The results of every item, as {@link advance} gives them, or the error of the first that fails. */
export async function inParallel<T, R>(
  items: Iterable<T>,
  atOnce: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const { results, failure } = await advance(items, atOnce, work);
  if (failure !== null) throw failure.error;
  return results;
}

/**
 * The result of `work`, or the reason of `signal` once it is aborted, whichever comes first. The
 * work is not stopped: it is no longer waited for.
 */
export async function unlessAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal === undefined) return work;
  signal.throwIfAborted();
  const stopped = new AbortController();
  const aborted = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { signal: stopped.signal });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    stopped.abort();
  }
}

/**
 * Does `work` with a signal that is aborted after `ms` or with `signal`, and lets go of the time
 * limit once the work is over. `AbortSignal.timeout` would hold what listens to it until the time has
 * passed, however short the work: with a limit of two minutes, all that a busy worker did in them.
 */
export async function withinTime<T>(
  ms: number,
  signal: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const limit = new AbortController();
  const timer = setTimeout(
    () => limit.abort(new DOMException("The time limit has passed", "TimeoutError")),
    ms,
  );
  try {
    return await work(
      signal === undefined ? limit.signal : AbortSignal.any([limit.signal, signal]),
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Places shared by work that different jobs do at once: each waits for one, in the order they came,
 * until its `signal` is aborted. It bounds together what {@link advance} bounds for each.
 */
export function places(
  count: number,
): <T>(work: () => Promise<T>, signal?: AbortSignal) => Promise<T> {
  let free = count;
  const waiting: (() => void)[] = [];
  const giveBack = (): void => {
    const next = waiting.shift();
    if (next === undefined) free++;
    else next();
  };
  return async (work, signal) => {
    signal?.throwIfAborted();
    if (free > 0) free--;
    else {
      let enter = () => {};
      const place = new Promise<void>((resolve) => {
        enter = resolve;
      });
      waiting.push(enter);
      try {
        // The place of the one that ends, handed over without being free in between.
        await unlessAborted(place, signal);
      } catch (error) {
        // Out of the line, or the place it was just handed goes to the next.
        const at = waiting.indexOf(enter);
        if (at >= 0) waiting.splice(at, 1);
        else giveBack();
        throw error;
      }
    }
    try {
      return await work();
    } finally {
      giveBack();
    }
  };
}
