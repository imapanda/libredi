/*
 * Whether the cost of some work grows as fast as its input, or faster.
 *
 * The cost is the processor time of this thread, which a loaded machine does not count against it, as
 * it would the time on the clock. The input is enlarged until the work costs enough to be measured,
 * then the same work is done on four times as much: it costs about 4 times more when it is in
 * proportion, 16 when it is quadratic. The limit is half-way, each cost is the least of several, and
 * a growth that looks too fast is measured again before it is believed.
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

/** A cost that grows more than this, for four times the input, is not in proportion to it. */
export const LIMIT = 9;

const ENLARGED = 4;
/** Milliseconds that the work must cost for its growth to be told from noise. */
const ENOUGH_MS = 5;

async function costOf(work: () => unknown, times: number): Promise<number> {
  let least = Number.POSITIVE_INFINITY;
  for (let i = 0; i < times; i++) {
    const start = process.threadCpuUsage();
    await work();
    const { user, system } = process.threadCpuUsage(start);
    least = Math.min(least, (user + system) / 1000);
  }
  return least;
}

/**
 * Measures how the cost of `work` grows, from inputs of `from` up to `most`. Work that is still too
 * cheap to measure at `most` is fine whatever its growth: no file is larger than that by much.
 */
export async function growthOf(work: Work, { from = 250, most = 64_000 } = {}): Promise<Growth> {
  let size = from;
  let small = await costOf(work(size), 3);
  while (small < ENOUGH_MS && size * ENLARGED < most) {
    size *= ENLARGED;
    small = await costOf(work(size), 3);
  }
  if (small < ENOUGH_MS) return { ratio: null, size, cost: [small, small] };
  let large = Number.POSITIVE_INFINITY;
  // Looks too fast: measured again, and believed if it is each time. What is uncertain is taken in
  // favour of the work, so that a test does not fail by chance.
  for (let attempt = 0; attempt < 3; attempt++) {
    large = Math.min(large, await costOf(work(size * ENLARGED), 2));
    if (large / small < LIMIT) break;
    small = Math.max(small, await costOf(work(size), 2));
  }
  return { ratio: large / small, size, cost: [small, large] };
}

/**
 * What is wrong with the growth of each piece of work, by name: empty when all are in proportion.
 * The names of those that cost enough to be measured are added to `measured`, for a test to check
 * that it did measure: work that is refused at once, by mistake, costs nothing and grows like it.
 */
export async function tooFast(
  works: Readonly<Record<string, Work>>,
  options?: { readonly from?: number; readonly most?: number; readonly measured?: Set<string> },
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

/** The work of a reader on the file of each size. */
export const reading =
  (text: (size: number) => string, read: (bytes: Uint8Array) => unknown): Work =>
  (size) => {
    const bytes = encoder.encode(text(size));
    return () => read(bytes);
  };
