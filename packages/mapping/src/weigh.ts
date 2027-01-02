import { overLimit } from "./errors.ts";
import type { Limits } from "./limits.ts";

/** A function of JSONata, built in or written in the expression: it is not data. */
export const isFunction = (value: unknown): boolean =>
  typeof value === "function" ||
  (typeof value === "object" &&
    value !== null &&
    ("_jsonata_function" in value || "_jsonata_lambda" in value));

/** A value under this weight is weighed again each time; only a heavier one is remembered. */
const LIGHT = 1_000;

/** What is known of a value: its size in characters of JSON, and how many levels it nests. */
interface Weight {
  readonly size: number;
  readonly levels: number;
}

/**
 * The weight of the values of one document: their size in characters of JSON, a part shared in
 * memory counted each time it appears. An expression can build in a few steps a value that is small
 * in memory and endless to read, `{"l": $a, "r": $a}` forty times over, and JSONata reads a value
 * whole, in one step that no time limit interrupts, whenever it compares it, writes it as text or
 * looks for a name in it. Refusing to build such a value bounds all of those steps at once.
 */
export class Scale {
  readonly #limits: Limits;
  /** The heavy values already weighed: each shared part is read once. */
  readonly #known = new WeakMap<object, Weight>();
  /** The levels of the value weighed last. */
  #levels = 0;

  constructor(limits: Limits) {
    this.#limits = limits;
  }

  /** Refuses a value larger than `maxValueSize`, or nested deeper than `maxNesting`. */
  check(value: object): void {
    this.#weigh(value, 1);
  }

  /** The size of a value found `depth` levels down; its own levels are left in `#levels`. */
  #weigh(value: unknown, depth: number): number {
    this.#levels = 0;
    if (typeof value === "string") return value.length + 2;
    if (typeof value !== "object" || value === null) return 8;
    const { maxNesting, maxValueSize } = this.#limits;
    const known = this.#known.get(value);
    if (known !== undefined) {
      if (depth + known.levels - 1 > maxNesting) throw overLimit("maxNesting", this.#limits);
      this.#levels = known.levels;
      return known.size;
    }
    if (isFunction(value)) return 2;
    // Before reading on, so that a value that holds itself ends here.
    if (depth > maxNesting) throw overLimit("maxNesting", this.#limits);
    let size = 2;
    let levels = 0;
    // No closure and no list of keys: this runs for every list and object of every line.
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        size += this.#weigh(value[i], depth + 1) + 1;
        if (this.#levels > levels) levels = this.#levels;
        if (size > maxValueSize) throw overLimit("maxValueSize", this.#limits);
      }
    } else {
      // Data has no inherited property: JSONata builds its objects without a prototype, and the
      // input and the lookup tables are JSON.
      for (const key in value) {
        size += this.#weigh((value as Record<string, unknown>)[key], depth + 1) + key.length + 4;
        if (this.#levels > levels) levels = this.#levels;
        if (size > maxValueSize) throw overLimit("maxValueSize", this.#limits);
      }
    }
    levels += 1;
    if (size > LIGHT) this.#known.set(value, { size, levels });
    this.#levels = levels;
    return size;
  }
}

/**
 * The fewest characters a number takes as text: JSONata writes 15 significant digits, so a fraction
 * can come out as short as `0.3`.
 */
const digits = (value: number): number =>
  !Number.isInteger(value) ? 3 : value >= 0 && value < 10 ? 1 : String(value).length;

/**
 * Whether a value written as JSON, `indent` spaces a level, has more than `most` characters. It
 * does not say so of a value that has fewer, and it stops reading as soon as it knows.
 */
export function longerThan(value: unknown, most: number, indent = 0): boolean {
  let left = most;
  const read = (item: unknown, depth: number): void => {
    if (typeof item === "string") left -= item.length + 2;
    else if (typeof item === "number") left -= digits(item);
    else if (typeof item !== "object" || item === null) left -= 4;
    else if (isFunction(item)) left -= 2;
    else {
      const line = indent === 0 ? 0 : 1 + indent * depth;
      left -= 2;
      if (Array.isArray(item)) {
        for (let i = 0; i < item.length && left >= 0; i++) {
          left -= line + (i === 0 ? 0 : 1);
          read(item[i], depth + 1);
        }
      } else {
        let first = true;
        for (const key of Object.keys(item)) {
          const child = (item as Record<string, unknown>)[key];
          // Left out of the text, as JSON.stringify does.
          if (child === undefined) continue;
          left -= line + key.length + (first ? 3 : 4);
          first = false;
          read(child, depth + 1);
          if (left < 0) return;
        }
      }
    }
  };
  read(value, 1);
  return left < 0;
}
