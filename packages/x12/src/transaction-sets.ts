import { X12ReadError, X12ReadErrorCode } from "./errors.ts";
import {
  type Interchange,
  type InterchangeNode,
  type ReadOptions,
  readSegments,
  type Segment,
  SegmentView,
  type Span,
} from "./segments.ts";

/** One transaction set of a file, from its ST segment to its SE. */
export interface TransactionSet extends Span {
  readonly kind: "transaction-set";
  readonly interchange: Interchange;
  /** The GS segment of the group it is in; null when it is in none. */
  readonly gs: Segment | null;
  readonly st: Segment;
  /** Null when the transaction set runs into the next envelope segment, or the end of the file. */
  readonly se: Segment | null;
  /** From ST to SE, both included. */
  readonly segmentCount: number;
  /** Segment `index`, from 0 (ST): made when it is asked for, and not kept. */
  segment(index: number): Segment | undefined;
  /**
   * Every segment, ST and SE included, as a list made on each call: an object for each segment, which
   * for a transaction set of millions is a lot. Loop over {@link segment} to hold one at a time.
   */
  readonly segments: readonly Segment[];
}

export interface TransactionSetOptions extends ReadOptions {
  /**
   * Most memory, in bytes, for the list of the segments of one transaction set: 8 bytes each.
   * Default 64 MiB, from 4096 to 2 GiB. The list grows by doubling, and a transaction set that is
   * given has a copy of its own, so the peak is about twice as much.
   */
  readonly memoryBudget?: number;
}

const DEFAULT_BUDGET = 64 * 1024 * 1024;
const MIN_BUDGET = 4096;
const MAX_BUDGET = 2 ** 31;
const BYTES_PER_SEGMENT = 8;
const FIRST_CAPACITY = 64;

/** The tags that end a transaction set when it has no SE. */
const ENVELOPE: ReadonlySet<string> = new Set(["ISA", "GS", "ST", "GE", "IEA"]);

class TransactionSetNode implements TransactionSet {
  readonly kind = "transaction-set";
  readonly interchange: Interchange;
  readonly gs: Segment | null;
  readonly st: Segment;
  readonly se: Segment | null;
  readonly segmentCount: number;
  /** Where each segment starts and ends, two entries each. */
  readonly #bounds: Int32Array;

  constructor(gs: Segment | null, st: Segment, se: Segment | null, bounds: Int32Array) {
    this.interchange = st.interchange;
    this.gs = gs;
    this.st = st;
    this.se = se;
    this.segmentCount = bounds.length / 2;
    this.#bounds = bounds;
  }

  get start(): number {
    return this.#bounds[0] as number;
  }

  get end(): number {
    return this.#bounds[this.#bounds.length - 1] as number;
  }

  segment(index: number): Segment | undefined {
    if (!Number.isInteger(index) || index < 0 || index >= this.segmentCount) {
      return undefined;
    }
    return new SegmentView(
      this.interchange as InterchangeNode,
      this.#bounds[index * 2] as number,
      this.#bounds[index * 2 + 1] as number,
      this.st.number + index,
    );
  }

  get segments(): Segment[] {
    return Array.from({ length: this.segmentCount }, (_none, i) => this.segment(i) as Segment);
  }
}

/** The bounds of the segments of the transaction set being read: one array, used for all of them. */
class Bounds {
  readonly #budget: number;
  #bounds: Int32Array = new Int32Array(FIRST_CAPACITY * 2);
  #count = 0;

  constructor(budget: number) {
    this.#budget = budget;
  }

  reset(): void {
    this.#count = 0;
  }

  /** False when there is no room for one more within the budget. */
  add(segment: Segment): boolean {
    if (this.#count * 2 === this.#bounds.length) {
      const capacity = Math.min(this.#count * 2, Math.floor(this.#budget / BYTES_PER_SEGMENT));
      if (capacity <= this.#count) {
        return false;
      }
      const grown = new Int32Array(capacity * 2);
      grown.set(this.#bounds);
      this.#bounds = grown;
    }
    this.#bounds[this.#count * 2] = segment.start;
    this.#bounds[this.#count * 2 + 1] = segment.end;
    this.#count++;
    return true;
  }

  copy(): Int32Array {
    return this.#bounds.slice(0, this.#count * 2);
  }
}

/**
 * The transaction sets of a file, one at a time, with the memory of the largest one. The structure of
 * the file is not judged: a transaction set without SE ends at the next envelope segment (`se` is
 * then null), one outside a group has no `gs`, and segments outside transaction sets are passed over.
 * {@link validate} reports all of these. Errors are those of {@link readSegments}, and
 * `TRANSACTION_SET_TOO_LARGE`.
 */
export function readTransactionSets(
  bytes: Uint8Array,
  options: TransactionSetOptions = {},
): Generator<TransactionSet, void, undefined> {
  const budget = options.memoryBudget ?? DEFAULT_BUDGET;
  if (!Number.isInteger(budget) || budget < MIN_BUDGET || budget > MAX_BUDGET) {
    throw new RangeError(
      `memoryBudget must be an integer from ${MIN_BUDGET} to ${MAX_BUDGET}, not ${budget}`,
    );
  }
  // Asked for now, so that an option that is not valid is refused by the call and not by the loop.
  return split(readSegments(bytes, options), budget);
}

function* split(
  segments: Generator<Segment, void, undefined>,
  budget: number,
): Generator<TransactionSet, void, undefined> {
  const bounds = new Bounds(budget);
  let gs: Segment | null = null;
  let st: Segment | null = null;
  for (const segment of segments) {
    const tag = segment.tag;
    if (st !== null && ENVELOPE.has(tag)) {
      yield new TransactionSetNode(gs, st, null, bounds.copy());
      st = null;
    }
    if (tag === "GS") {
      gs = segment;
    } else if (tag === "GE" || tag === "ISA" || tag === "IEA") {
      gs = null;
    } else if (tag === "ST") {
      st = segment;
      bounds.reset();
    }
    if (st === null) {
      continue;
    }
    if (!bounds.add(segment)) {
      throw new X12ReadError(
        X12ReadErrorCode.TransactionSetTooLarge,
        `The transaction set that starts here has too many segments for the memory budget of ${budget} bytes: raise memoryBudget, or check that its SE segment is not missing`,
        {
          offset: st.start,
          ...st.interchange.locate(st.start),
          interchange: st.interchange.index,
          segment: st.number,
          tag: "ST",
          element: null,
        },
      );
    }
    if (tag === "SE") {
      yield new TransactionSetNode(gs, st, segment, bounds.copy());
      st = null;
    }
  }
  if (st !== null) {
    yield new TransactionSetNode(gs, st, null, bounds.copy());
  }
}
