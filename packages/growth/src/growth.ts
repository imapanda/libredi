/*
 * Whether the cost of some work grows as fast as its input, or faster.
 *
 * The cost is the processor time of this thread, which a loaded machine does not count against it, as
 * it would the time on the clock. The input is enlarged until the work costs enough to be measured,
 * then the same work is done on four times as much: it costs about 4 times more when it is in
 * proportion, 16 when it is quadratic, and less than 16 while the square is still a part of the cost.
 * What costs more than the limit is done once more, on four times as much again: a square then shows
 * more, where a step, such as more than the processor's cache holds, does not come twice.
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
 * proportion to it. Between 3 and 5 is what the functions here measure; a square that is a fifth of
 * the cost at the first size is over it.
 */
export const LIMIT = 6;

/** A growth that needs no second look: no step is that high, and a square costs minutes past it. */
const CLEAR = 12;

const ENLARGED = 4;
/** Milliseconds that the work must cost for its growth to be told from noise. */
const ENOUGH_MS = 20;

/** The least of some runs: what disturbs a measure only adds to it. */
async function costOf(work: () => unknown, runs = 2): Promise<number> {
  let least = Number.POSITIVE_INFINITY;
  for (let i = 0; i < runs; i++) {
    const start = process.threadCpuUsage();
    await work();
    const { user, system } = process.threadCpuUsage(start);
    least = Math.min(least, (user + system) / 1000);
  }
  return least;
}

/** The sizes to measure at, and the milliseconds that are enough to. */
export interface Range {
  readonly from?: number;
  readonly most?: number;
  readonly enough?: number;
}

/**
 * Measures how the cost of `work` grows, from inputs of `from` up to `most`. Work that is still too
 * cheap to measure at `most` is fine whatever its growth: no file is larger than that by much.
 */
export async function growthOf(
  work: Work,
  { from = 250, most = 64_000, enough = ENOUGH_MS }: Range = {},
): Promise<Growth> {
  let size = from;
  let small = await costOf(work(size));
  while (small < enough && size * ENLARGED < most) {
    size *= ENLARGED;
    small = await costOf(work(size));
  }
  if (small < enough) return { ratio: null, size, cost: [small, small] };
  const large = await costOf(work(size * ENLARGED));
  const ratio = large / small;
  if (ratio < LIMIT || ratio >= CLEAR) return { ratio, size, cost: [small, large] };
  // What is uncertain is taken in favour of the work, so that a test does not fail by chance.
  const larger = await costOf(work(size * ENLARGED ** 2), 1);
  return larger / large < ratio
    ? { ratio: larger / large, size: size * ENLARGED, cost: [large, larger] }
    : { ratio, size, cost: [small, large] };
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
