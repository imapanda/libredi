import type { ErpFormat } from "./formats.ts";
import type { RecordFile } from "./layout.ts";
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
}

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
    const sources = record.source === undefined ? [] : [record.source];
    for (const { name, field, documentField, required } of record.columns) {
      const column = file.records.length > 1 ? `${record.name}.${name}` : name;
      const place = several ? `${file.name}, ${column}` : column;
      if (field !== undefined) add({ sources, field, required, place });
      if (documentField !== undefined) add({ sources: [], field: documentField, required, place });
    }
  }
}

type Fields = Pick<TreeLayout, "fields" | "records">;

function addFields(tree: TreeLayout, add: (value: FormatValue) => void): void {
  const one = (fields: readonly TreeField[], sources: readonly string[], at: string) => {
    for (const { path, field, required } of fields) {
      const place = path === "." ? at || "/" : `${at}/${path}`;
      if (field !== undefined) add({ sources, field, required, place });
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

/** Looks, in the documents of one file after the other, for the values that none of them has. */
export class Unfilled {
  #left: readonly FormatValue[];

  constructor(format: ErpFormat) {
    this.#left = valuesOf(format) ?? [];
  }

  /** The values that no document had, in the order of the format. */
  get values(): readonly FormatValue[] {
    return this.#left;
  }

  add(document: JsonObject): void {
    this.#left = this.#left.filter((value) => !holds(document, value, 0));
  }
}

function holds(item: unknown, value: FormatValue, depth: number): boolean {
  const source = value.sources[depth];
  const found = getPath(item, source ?? value.field, {});
  if (source === undefined) return found !== undefined && found !== null && found !== "";
  return Array.isArray(found) && found.some((each) => holds(each, value, depth + 1));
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
