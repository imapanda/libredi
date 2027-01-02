/*
 * Whether the cost of some work grows as fast as its input, or faster.
 *
 * The cost is the processor time of this thread, which a loaded machine does not count against it, as
 * it would the time on the clock. The input is made four times larger until the work costs enough to
 * be measured: it then costs about 4 times more than the input before when it is in proportion, 16
 * when it is quadratic, and less than 16 while the square is still a part of the cost. What costs more
 * than the limit gets a second look, on four times as much again: a square then shows more, where a
 * step, such as more than the processor's cache holds, does not come twice.
 *
 * A function may have a limit past which it refuses its input at once, which costs little and says
 * nothing of the growth: what it refuses is not measured, and the largest inputs it takes are.
 */

/** Makes the input of a size, and gives the work on it, which may be a promise. The making is not measured. */
export type Work = (size: number) => () => unknown;

export interface Growth {
  /** The cost of four times the input over that of the input; null when it is too cheap to tell. */
  readonly ratio: number | null;
  /** The size that was enlarged, and the cost of it and of four times as much, in milliseconds. */
  readonly size: number;
  readonly cost: readonly [number, number];
}

/**
 * A cost that grows more than this twice in a row, each time for four times the input, is not in
 * proportion to it. Between 3 and 5 is what the functions here measure. A square is seen from about a
 * sixth of the cost: one that is less, at the largest size measured, is not.
 */
export const LIMIT = 6;

/** A growth that needs no larger input to be believed, which a square would spend minutes on. */
const CLEAR = 12;

const ENLARGED = 4;
/** Milliseconds that the work must cost on the larger input for its growth to be told from noise. */
const ENOUGH_MS = 80;

/** The sizes to measure at, `most` the largest but for a second look, and what is enough to measure. */
export interface Range {
  readonly from?: number;
  readonly most?: number;
  readonly enough?: number;
}

/** Whether the work refused its input: it gave an error, or a report that stops before the end. */
const isRefusal = (result: unknown): boolean =>
  result instanceof Error ||
  (typeof result === "object" &&
    result !== null &&
    "complete" in result &&
    result.complete === false);

/** The least of some runs: what disturbs a measure only adds to it. */
async function costOf(work: () => unknown, runs = 2): Promise<{ ms: number; refused: boolean }> {
  let ms = Number.POSITIVE_INFINITY;
  let refused = false;
  for (let i = 0; i < runs; i++) {
    const start = process.threadCpuUsage();
    const result = await work();
    const { user, system } = process.threadCpuUsage(start);
    ms = Math.min(ms, (user + system) / 1000);
    refused = isRefusal(result);
  }
  return { ms, refused };
}

/**
 * Measures how the cost of `work` grows, from inputs of `from` up to `most`. Work that is still too
 * cheap to measure on the largest input it takes is fine whatever its growth.
 */
export async function growthOf(
  work: Work,
  { from = 250, most = 64_000, enough = ENOUGH_MS }: Range = {},
): Promise<Growth> {
  const first = await costOf(work(from));
  let size = from;
  let [small, large] = [first.ms, 0];
  for (let next = from * ENLARGED; next <= most && large < enough; next *= ENLARGED) {
    const { ms, refused } = await costOf(work(next));
    // Past a limit of the function: what it took before is the most it may cost.
    if (refused && !first.refused) break;
    size = next / ENLARGED;
    small = large === 0 ? first.ms : large;
    large = ms;
  }
  // A quarter of it, for the last input: nothing larger was there to measure.
  if (large < enough / ENLARGED) return { ratio: null, size, cost: [small, large] };
  const ratio = large / small;
  if (ratio < LIMIT) return { ratio, size, cost: [small, large] };

  // What is uncertain is taken in favour of the work, so that a test does not fail by chance.
  const twice = ratio >= CLEAR ? undefined : await costOf(work(size * ENLARGED ** 2), 1);
  if (twice !== undefined && (!twice.refused || first.refused)) {
    return twice.ms / large < ratio
      ? { ratio: twice.ms / large, size: size * ENLARGED, cost: [large, twice.ms] }
      : { ratio, size, cost: [small, large] };
  }
  const again = [await costOf(work(size)), await costOf(work(size * ENLARGED))] as const;
  const cost = [Math.max(small, again[0].ms), Math.min(large, again[1].ms)] as const;
  return { ratio: cost[1] / cost[0], size, cost };
}

/**
 * What is wrong with the growth of each piece of work, by name: empty when all are in proportion.
 * The names of those that cost enough to be measured are added to `measured`, for a test to check
 * that it did measure: work that is refused at once, by mistake, costs nothing and grows like it.
 */
export async function tooFast(
  works: Readonly<Record<string, Work>>,
  options?: Range & { readonly measured?: Set<string> },
): Promise<string[]> {
  const found: string[] = [];
  for (const [name, work] of Object.entries(works)) {
    const { ratio, size, cost } = await growthOf(work, options);
    if (ratio !== null) options?.measured?.add(name);
    if (ratio === null || ratio < LIMIT) continue;
    const [small, large] = cost.map((ms) => ms.toFixed(1));
    found.push(
      `${name}: ${size} cost ${small} ms and ${size * ENLARGED} ${large} ms, ${ratio.toFixed(1)} times more for ${ENLARGED} times the input`,
    );
  }
  return found;
}

/** `count` parts of a text, each made from its number, from 1. */
export function repeat(count: number, part: (number: number) => string): string {
  const parts: string[] = [];
  for (let number = 1; number <= count; number++) parts.push(part(number));
  return parts.join("");
}

const encoder = new TextEncoder();

/** The files of a shape, each made once for all the functions that read it. */
export function filesOf(text: (size: number) => string): (size: number) => Uint8Array {
  const made = new Map<number, Uint8Array>();
  return (size) => {
    const bytes = made.get(size) ?? encoder.encode(text(size));
    made.set(size, bytes);
    return bytes;
  };
}

/** The work of a reader on the file of each size. */
export const reading =
  (file: (size: number) => Uint8Array, read: (bytes: Uint8Array) => unknown): Work =>
  (size) => {
    const bytes = file(size);
    return () => read(bytes);
  };
