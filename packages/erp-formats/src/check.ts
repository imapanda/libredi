import type { ErpFormat } from "./formats.ts";
import { type Column, type RecordFile, sourcesOf } from "./layout.ts";
import type { TreeField, TreeLayout } from "./tree.ts";
import { getPath, type JsonObject } from "./values.ts";

/*
 * What the checks of a format are made of: the values that it reads or writes, those that no
 * document has, and where a file written again differs. A format may name a value that nobody ever
 * gives, which is no error when one file is read or written.
 */

/** A value that a format reads or writes. */
export interface FormatValue {
  /** The lists it repeats in, from the document: `pallets`, then `contents`; often one, or none. */
  readonly sources: readonly string[];
  /** Its path in the item of the last list, or in the document: `product.gtin`. */
  readonly field: string;
  readonly required: boolean;
  /** Its place in the file, for a person: `line.GTIN`, or `/Lines/Line/Gtin`. */
  readonly place: string;
  readonly type: Column["type"];
  /** How the file writes its dates. */
  readonly datePattern?: string;
}

type Described = Pick<Column, "required" | "type" | "date">;
const describe = ({ required, type, date }: Described) => ({
  required,
  type,
  ...(date === undefined ? {} : { datePattern: date.text }),
});

/** The path of a value from the document, for a person: `lines[].product.gtin`. */
export const pathOf = ({ sources, field }: FormatValue): string =>
  [...sources.map((source) => `${source}[]`), field].join(".");

/**
 * The values that a format reads or writes, each once. Undefined for an XML or JSON format that
 * writes documents as they are, and says nothing of them.
 */
export function valuesOf(format: ErpFormat): readonly FormatValue[] | undefined {
  const values = new Map<string, FormatValue>();
  const add = (value: FormatValue) => {
    const key = pathOf(value);
    const known = values.get(key);
    if (known === undefined || (value.required && !known.required)) values.set(key, value);
  };
  if ("files" in format) {
    for (const file of format.files) addColumns(file, format.files.length > 1, add);
  } else {
    if (format.tree === undefined) return undefined;
    addFields(format.tree, add);
  }
  return [...values.values()];
}

function addColumns(file: RecordFile, several: boolean, add: (value: FormatValue) => void): void {
  for (const record of file.records) {
    const sources = sourcesOf(file, record);
    for (const column of record.columns) {
      const { name, field, documentField } = column;
      const named = file.records.length > 1 ? `${record.name}.${name}` : name;
      const place = several ? `${file.name}, ${named}` : named;
      const about = { ...describe(column), place };
      if (field !== undefined) add({ sources, field, ...about });
      if (documentField !== undefined) add({ sources: [], field: documentField, ...about });
    }
  }
}

type Fields = Pick<TreeLayout, "fields" | "records">;

function addFields(tree: TreeLayout, add: (value: FormatValue) => void): void {
  const one = (fields: readonly TreeField[], sources: readonly string[], at: string) => {
    for (const column of fields) {
      const { path, field } = column;
      const place = path === "." ? at || "/" : `${at}/${path}`;
      if (field !== undefined) add({ sources, field, ...describe(column), place });
    }
  };
  const all = ({ fields, records }: Fields, sources: readonly string[], at: string) => {
    one(fields, sources, at);
    for (const record of records) {
      all(record, [...sources, record.source], `${at}/${record.path}`);
    }
  };
  one(tree.file, [], "");
  all(tree, tree.rows === undefined ? [] : [tree.rows.source], "");
}

const compareTexts = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Compares two decimal numbers as a document writes them, whatever their length. */
function compareDecimals(a: string, b: string): number {
  const negative = a.startsWith("-");
  if (negative !== b.startsWith("-")) return negative ? -1 : 1;
  const [x, y] = negative ? [b.slice(1), a.slice(1)] : [a, b];
  const [wholeX = "", decimalsX = ""] = x.split(".");
  const [wholeY = "", decimalsY = ""] = y.split(".");
  if (wholeX.length !== wholeY.length) return wholeX.length - wholeY.length;
  const length = Math.max(decimalsX.length, decimalsY.length);
  return compareTexts(
    wholeX + decimalsX.padEnd(length, "0"),
    wholeY + decimalsY.padEnd(length, "0"),
  );
}

/** What the documents hold at one value of a format. */
export interface SeenValue extends FormatValue {
  /** How many times there is one. */
  readonly count: number;
  /** The first one, for a text; the smallest and the largest, for a number or a date. */
  readonly from?: string;
  readonly to?: string;
  /** Dates whose day could be their month: every day is 12 or less, and the pattern says which. */
  readonly monthOrDay?: boolean;
}

/** What was seen of a value so far. */
interface Seen {
  readonly value: FormatValue;
  /** Whether its dates have a day that may be a month. */
  readonly day: boolean;
  count: number;
  from?: string;
  to?: string;
  /** Whether a day is over 12, and whether one differs from its month. */
  beyond12: boolean;
  swapped: boolean;
}

/** Goes through the documents of one file after the other, and says what each value was. */
export class SeenValues {
  readonly #values: readonly Seen[];

  constructor(format: ErpFormat) {
    this.#values = (valuesOf(format) ?? []).map((value) => ({
      value,
      // yyyyMMdd leaves no doubt: nobody writes the day before the month after the year.
      day: value.datePattern !== undefined && !value.datePattern.startsWith("y"),
      count: 0,
      beyond12: false,
      swapped: false,
    }));
  }

  add(document: JsonObject): void {
    for (const seen of this.#values) this.#look(document, seen, 0);
  }

  /** In the order of the format. */
  get values(): readonly SeenValue[] {
    return this.#values.map(({ value, count, from, to, day, beyond12, swapped }) => ({
      ...value,
      count,
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
      ...(day && swapped && !beyond12 ? { monthOrDay: true } : {}),
    }));
  }

  #look(item: unknown, seen: Seen, depth: number): void {
    const { value } = seen;
    const source = value.sources[depth];
    const found = getPath(item, source ?? value.field, {});
    if (source !== undefined) {
      if (Array.isArray(found)) for (const each of found) this.#look(each, seen, depth + 1);
      return;
    }
    if (found === undefined || found === null || found === "") return;
    seen.count++;
    const text = String(found);
    if (value.type === "string" || value.type === "boolean") {
      seen.from ??= text;
      return;
    }
    const compare = value.type === "date" ? compareTexts : compareDecimals;
    if (seen.from === undefined || compare(text, seen.from) < 0) seen.from = text;
    if (seen.to === undefined || compare(text, seen.to) > 0) seen.to = text;
    if (!seen.day) return;
    const [month, day] = [Number(text.slice(5, 7)), Number(text.slice(8, 10))];
    if (day > 12) seen.beyond12 = true;
    if (day !== month) seen.swapped = true;
  }
}

/** The line where two files first differ, from 1. A line end after the last line does not count. */
export function firstDifference(a: Uint8Array, b: Uint8Array): number | undefined {
  const end = (bytes: Uint8Array) => {
    let length = bytes.length;
    if (bytes[length - 1] === 0x0a) length--;
    if (length < bytes.length && bytes[length - 1] === 0x0d) length--;
    return length;
  };
  const [endOfA, endOfB] = [end(a), end(b)];
  let line = 1;
  for (let index = 0; index < Math.min(endOfA, endOfB); index++) {
    if (a[index] !== b[index]) return line;
    if (a[index] === 0x0a) line++;
  }
  if (endOfA === endOfB) return undefined;
  // One is the start of the other: what it lacks is on this line, or starts on the next one.
  const next = (endOfA > endOfB ? a : b)[Math.min(endOfA, endOfB)];
  return next === 0x0a || next === 0x0d ? line + 1 : line;
}
