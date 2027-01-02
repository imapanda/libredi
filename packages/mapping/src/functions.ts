import jsonata from "jsonata";
import { overLimit } from "./errors.ts";
import type { Limits } from "./limits.ts";
import { isFunction, longerThan, type Scale } from "./weigh.ts";

/*
 * The functions of JSONata that build or read a value of any size in one step, which the time limit
 * cannot interrupt: the same results, bounded before the work is done. Each is checked against the
 * built-in one in functions.test.ts.
 *
 * JSONata reads the names of the parameters in the text of a function when it applies one in part
 * (`$join(?, ",")`): a parameter here has neither a default value nor a pattern.
 */

/** What a function of JSONata is called on: more than jsonata.d.ts says. */
export interface Focus {
  readonly environment: {
    /** That of the whole evaluation. `depth` is how many of its steps have begun and not ended. */
    readonly base: { lookup(name: string): unknown; readonly depth: number };
  };
  createSequence(...items: unknown[]): unknown[];
}

/** A function of JSONata, as it calls it. */
type Native = (this: Focus, ...parameters: unknown[]) => unknown;

/** The functions whose second argument is a picture, which JSONata reads in quadratic time. */
const WITH_PICTURE: ReadonlySet<string> = new Set([
  "formatInteger",
  "parseInteger",
  "formatNumber",
  "fromMillis",
  "toMillis",
]);

/**
 * A function that first asks whether the document may go on. The time is checked after each step
 * of an evaluation, and a function given to another one, as in `$reduce(list, $append)`, is called
 * a million times within one step.
 */
export function guarded(
  name: string,
  implementation: Native,
  parameters: number,
  limits: Limits,
  check: (focus: Focus) => void,
): Native {
  const picture = WITH_PICTURE.has(name);
  const call: Native = function (...given) {
    check(this);
    if (picture) {
      const text = given[1];
      if (typeof text === "string" && text.length > limits.maxPictureLength) {
        throw overLimit("maxPictureLength", limits);
      }
    }
    return implementation.apply(this, given);
  };
  // JSONata gives a function as many arguments as it has parameters, `$map(list, $string)` the item
  // alone, and reads their names in its text: the number is that of its own function.
  return Object.defineProperties(call, {
    length: { value: parameters },
    toString: { value: () => implementation.toString() },
  });
}

/** An error as JSONata throws it, which writes its message from the code. */
const jsonataError = (code: string, value: unknown) => ({ code, value, stack: new Error().stack });

/**
 * `$join()` as JSONata writes it, but refusing a result longer than the limit before building it:
 * joining the same long string many times would allocate it in one step.
 */
export function boundedJoin(limits: Limits) {
  return (strings: string[] | undefined, separator: string | undefined): string | undefined => {
    if (strings === undefined) return undefined;
    const between = separator ?? "";
    let length = Math.max(0, strings.length - 1) * between.length;
    for (const text of strings) length += text.length;
    if (length > limits.maxStringLength) throw overLimit("maxStringLength", limits);
    return strings.join(between);
  };
}

/**
 * `$pad()` as JSONata writes it, counting in code points, but refusing a padding longer than the
 * limit: `$pad("", 500000000)` would allocate it in one step, which the memory limit of a worker
 * cannot stop (V8 then aborts the whole process).
 */
export function boundedPad(limits: Limits) {
  return (text: string | undefined, width: number, char?: string): string | undefined => {
    if (text === undefined) return undefined;
    const fill = char === undefined || char.length === 0 ? [" "] : [...char];
    const target = Math.trunc(width);
    const padLength = Math.abs(target) - [...text].length;
    if (padLength <= 0) return text;
    if (padLength > limits.maxPadLength) throw overLimit("maxPadLength", limits);
    const padding = Array.from({ length: padLength }, (_, i) => fill[i % fill.length]).join("");
    return target > 0 ? text + padding : padding + text;
  };
}

/** `$string()` as JSONata writes it, but refusing a text longer than the limit before writing it. */
export function boundedString(limits: Limits) {
  return (value: unknown, prettify: boolean | undefined): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value === "string") return value;
    if (isFunction(value)) return "";
    if (typeof value === "number" && !Number.isFinite(value)) throw jsonataError("D3001", value);
    // The input of a mapping, when it is a list, is wrapped by JSONata in a list of its own.
    const wrapped = Array.isArray(value) && (value as { outerWrapper?: boolean }).outerWrapper;
    const data: unknown = wrapped ? value[0] : value;
    const indent = prettify ? 2 : 0;
    if (typeof data === "object" && longerThan(data, limits.maxStringLength, indent)) {
      throw overLimit("maxStringLength", limits);
    }
    const write = (_key: string, item: unknown): unknown => {
      if (typeof item === "number") {
        if (!Number.isNaN(item) && !Number.isFinite(item)) throw jsonataError("D1001", item);
        return Number.isInteger(item) ? item : Number(item.toPrecision(15));
      }
      return isFunction(item) ? "" : item;
    };
    return JSON.stringify(data, write, indent);
  };
}

/** What JSONata gives a replacement function for each match. */
interface Match {
  readonly match: string;
  readonly groups: readonly (string | undefined)[];
}

/** The replacement text for one match: `$0` is the match, `$1`... its groups, `$$` a dollar. */
function substitute(replacement: string, { match, groups }: Match): string {
  let text = "";
  let position = 0;
  for (
    let dollar = replacement.indexOf("$");
    dollar !== -1;
    dollar = replacement.indexOf("$", position)
  ) {
    text += replacement.slice(position, dollar);
    position = dollar + 1;
    const next = replacement.charAt(position);
    if (next === "$") {
      text += "$";
      position++;
    } else if (next === "0") {
      text += match;
      position++;
    } else {
      // As many digits as the number of groups has, one fewer when that is no group.
      const width = groups.length === 0 ? 1 : Math.floor(Math.log(groups.length) * Math.LOG10E) + 1;
      let group = Number.parseInt(replacement.slice(position, position + width), 10);
      if (width > 1 && group > groups.length) {
        group = Number.parseInt(replacement.slice(position, position + width - 1), 10);
      }
      if (Number.isNaN(group)) text += "$";
      else {
        text += groups[group - 1] ?? "";
        position += String(group).length;
      }
    }
  }
  return text + replacement.slice(position);
}

/** A text, or a function: one of JavaScript, or a lambda of JSONata, which has an `apply` too. */
type Replacement = string | { apply(self: unknown, args: [Match]): string | Promise<string> };

/** JSONata's own `$replace`, for the patterns that are not a text. */
const builtinReplace = jsonata("$replace($text, $pattern, $replacement, $limit)");

/** Every occurrence of a text replaced, `most` of them at most. */
function replaceText(
  text: string,
  pattern: string,
  replacement: string,
  most: number,
  limits: Limits,
): string {
  const pieces: string[] = [];
  let length = 0;
  let from = 0;
  const add = (piece: string): void => {
    length += piece.length;
    if (length > limits.maxStringLength) throw overLimit("maxStringLength", limits);
    pieces.push(piece);
  };
  for (let found = 0; found < most; found++) {
    const at = text.indexOf(pattern, from);
    if (at === -1) break;
    add(text.slice(from, at));
    add(replacement);
    from = at + pattern.length;
  }
  add(text.slice(from));
  return pieces.join("");
}

/**
 * `$replace()` as JSONata writes it, but refusing a result longer than the limit before building
 * it: each of a million matches may be replaced by a million characters.
 */
export function boundedReplace(limits: Limits) {
  return (
    text: string | undefined,
    pattern: unknown,
    replacement: Replacement,
    limit: number | undefined,
  ): string | undefined | Promise<string | undefined> => {
    if (text === undefined || pattern === undefined) return undefined;
    // An empty pattern and a negative limit are refused by the built-in one, below.
    if (typeof pattern === "string" && pattern !== "" && !(limit !== undefined && limit < 0)) {
      // JSONata would write the code of the function into the text.
      if (typeof replacement !== "string") throw jsonataError("D3012", "a function");
      if (!text.includes(pattern)) return text;
      const most = limit ?? Number.POSITIVE_INFINITY;
      return replaceText(text, pattern, replacement, most, limits);
    }
    let length = 0;
    const counted = async (match: Match): Promise<string> => {
      const piece =
        typeof replacement === "string"
          ? substitute(replacement, match)
          : await replacement.apply(undefined, [match]);
      if (typeof piece === "string") length += piece.length;
      if (length > limits.maxStringLength) throw overLimit("maxStringLength", limits);
      return piece;
    };
    return builtinReplace.evaluate({}, { text, pattern, replacement: counted, limit }) as Promise<
      string | undefined
    >;
  };
}

/** `$clone()`, which the transform operator calls: a deep copy of data, of a bounded size. */
export function boundedClone(scaleOf: (focus: Focus) => Scale) {
  return function (this: Focus, value: unknown): unknown {
    if (value === undefined) return undefined;
    if (typeof value === "object" && value !== null) scaleOf(this).check(value);
    const text = boundedStringOf(value, false);
    return text === undefined ? undefined : JSON.parse(text);
  };
}

/** The text of `$clone`: that of `$string`, whose size the scale has already bounded. */
const boundedStringOf = boundedString({ maxStringLength: Number.MAX_SAFE_INTEGER } as Limits);

/**
 * A text that two values share when JSONata finds them equal: the order of the keys of an object
 * does not count. A function is only equal to itself.
 */
function identity(value: unknown, functions: Map<unknown, number>): string {
  if (typeof value !== "object" || value === null) {
    if (typeof value !== "function") return JSON.stringify(value) ?? "u";
  } else if (!isFunction(value)) {
    if (Array.isArray(value)) return `[${value.map((item) => identity(item, functions)).join()}]`;
    const entries = Object.keys(value).sort();
    return `{${entries
      .map(
        (key) =>
          `${JSON.stringify(key)}:${identity((value as Record<string, unknown>)[key], functions)}`,
      )
      .join()}}`;
  }
  const known = functions.get(value) ?? functions.size;
  functions.set(value, known);
  return `f${known}`;
}

/**
 * `$distinct()` as JSONata gives it, in one pass: the built-in one compares each item with every
 * item kept, eleven seconds for 300,000 numbers.
 */
export function linearDistinct(scaleOf: (focus: Focus) => Scale) {
  return function (this: Focus, values: unknown): unknown {
    if (!Array.isArray(values) || values.length <= 1) return values;
    scaleOf(this).check(values);
    const kept: unknown[] =
      (values as { sequence?: boolean }).sequence === true ? this.createSequence() : [];
    const seen = new Set<unknown>();
    const seenData = new Set<string>();
    const functions = new Map<unknown, number>();
    for (const value of values) {
      const plain = typeof value !== "object" || value === null;
      const key = plain ? value : identity(value, functions);
      const before: Set<unknown> = plain ? seen : seenData;
      if (before.has(key)) continue;
      before.add(key);
      kept.push(value);
    }
    return kept;
  };
}

/** `$merge()` as JSONata gives it, weighed as it is built. */
export function weighedMerge(scaleOf: (focus: Focus) => Scale) {
  return function (this: Focus, objects: Record<string, unknown>[] | undefined): unknown {
    return objects === undefined ? undefined : scaleOf(this).merge(objects);
  };
}

/**
 * `$spread()` as JSONata gives it, in one pass: the built-in one copies the whole result for each
 * item of a list.
 */
export function linearSpread(limits: Limits, scaleOf: (focus: Focus) => Scale) {
  return function (this: Focus, value: unknown): unknown {
    if (typeof value !== "object" || value === null || isFunction(value)) return value;
    scaleOf(this).check(value);
    const pairs: unknown[] = [];
    const add = (item: unknown): void => {
      if (pairs.length >= limits.maxSequence) throw overLimit("maxSequence", limits);
      pairs.push(item);
    };
    const spread = (item: unknown): void => {
      if (Array.isArray(item)) for (const child of item) spread(child);
      else if (typeof item === "object" && item !== null && !isFunction(item)) {
        for (const [key, child] of Object.entries(item)) add(Object.fromEntries([[key, child]]));
      } else if (item !== undefined) add(item);
    };
    spread(value);
    // A list of the input gives a list; an object, or a list of nothing, a sequence: one pair
    // is then the pair itself, and none is nothing.
    if (Array.isArray(value) && value.some((item) => item !== undefined)) return pairs;
    const sequence = this.createSequence();
    for (const pair of pairs) sequence.push(pair);
    return sequence;
  };
}

/** JSONata's own `$sort`, with a function that compares, or for its error on a mixed list. */
const builtinSort = jsonata("$sort($values, $comparator)");

/**
 * `$sort()` of numbers or of texts as JSONata gives it, by the sort of JavaScript: the built-in one
 * waits for a promise at each comparison, in one step of two seconds for a million numbers.
 */
export function nativeSort() {
  return (values: unknown, comparator: unknown): unknown => {
    if (values === undefined || (Array.isArray(values) && values.length <= 1)) return values;
    const all = (type: string) =>
      Array.isArray(values) && values.every((value) => typeof value === type);
    if (comparator !== undefined || !(all("number") || all("string"))) {
      return builtinSort.evaluate({}, { values, comparator });
    }
    return [...(values as (number | string)[])].sort((a, b) => (a > b ? 1 : a < b ? -1 : 0));
  };
}
