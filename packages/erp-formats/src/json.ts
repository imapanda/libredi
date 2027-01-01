import { describeCharacter, encode, firstUnencodable } from "./encoding.ts";
import { FormatError, type LayoutProblem, type Position } from "./errors.ts";
import { throwIfAny, validateSchema } from "./layout.ts";
import { toFileText } from "./records.ts";
import {
  descend,
  emptyNode,
  fileValues,
  itemsToWrite,
  type ParsedPath,
  type Plan,
  type PlanNode,
  planFields,
  planRecord,
  type TreeConfig,
  type TreeField,
  type TreeLayout,
  treeLayout,
  type WrittenItem,
  writtenCell,
  writtenItems,
} from "./tree.ts";
import { trimSpace } from "./values.ts";

/** A value of a JSON file, and what it is there. */
export interface JsonField extends TreeField {
  /** What JSON has in the file: 12.50, "12,50", or true. */
  kind: "string" | "number" | "boolean";
}

/** A JSON format, checked and with its defaults filled in: see contracts/erp-formats. */
export interface JsonFormat {
  format: "json";
  name?: string;
  layout: "document" | "array" | "lines";
  indent: number;
  bom: boolean;
  lineEnding: "crlf" | "lf";
  /** Where the array of the documents is in an object around it, as the format writes it. */
  wrapper?: string;
  /** Whether a missing value leaves its property out, or writes null. */
  missingValues: "omit" | "null";
  /** Whether spaces around a text are padding. */
  trimValues: boolean;
  /** Whether a reader of JSON Lines refuses an empty line, or reads on. */
  blankLines: "error" | "skip";
  /** What the documents are made of; without it, the format writes any document and reads none. */
  tree?: TreeLayout<JsonField>;
  plan?: Plan<JsonField>;
}

/** The part of a format that describes its documents, which a reader needs. */
export type DescribedJson = Required<Pick<JsonFormat, "tree" | "plan">>;

interface JsonConfig extends Partial<Omit<JsonFormat, "tree" | "plan">>, TreeConfig {
  name?: string;
  numbers?: "number" | "string";
}

/** Checks a JSON format configuration and fills in the defaults. Throws a LayoutError. */
export function loadJsonFormat(config: unknown): JsonFormat {
  throwIfAny(validateSchema("json", config));
  const raw = config as JsonConfig;
  const format: JsonFormat = {
    format: "json",
    ...(raw.name === undefined ? {} : { name: raw.name }),
    layout: raw.layout ?? "document",
    indent: raw.indent ?? 2,
    bom: raw.bom ?? false,
    lineEnding: raw.lineEnding ?? "lf",
    ...(raw.wrapper === undefined ? {} : { wrapper: raw.wrapper }),
    missingValues: raw.missingValues ?? "omit",
    trimValues: raw.trimValues ?? false,
    blankLines: raw.blankLines ?? "error",
  };
  const problems: LayoutProblem[] = [];
  if (raw.fields !== undefined || raw.records !== undefined) {
    Object.assign(format, describe(format, raw, problems));
  } else {
    for (const key of DESCRIBED_ONLY) {
      if (raw[key] === undefined) continue;
      problems.push({
        path: `/${key}`,
        message: "needs the fields or records that describe a document",
      });
    }
  }
  throwIfAny(problems);
  return format;
}

const DESCRIBED_ONLY = [
  "wrapper",
  "file",
  "rows",
  "unknown",
  "numbers",
  "missingValues",
  "trimValues",
  "blankLines",
  "decimalMark",
  "thousandsSeparator",
  "sign",
  "datePattern",
  "twoDigitYearsFrom",
] as const;

const WRITTEN_IN_TEXT = ["decimalMark", "thousandsSeparator", "sign"] as const;

/** The layout of a format that describes its documents, and its plan of the file. */
function describe(format: JsonFormat, raw: JsonConfig, problems: LayoutProblem[]): DescribedJson {
  const at = (path: string, message: string) => problems.push({ path, message });
  const numbers = raw.numbers ?? "number";
  const tree = treeLayout<JsonField>(raw, problems, (field, config, place) => {
    const { numbers: own, ...column } = field as TreeField & { numbers?: "number" | "string" };
    const isNumber = column.type === "decimal" || column.type === "integer";
    if (own !== undefined && !isNumber) {
      at(`${place}/numbers`, "applies to decimal and integer fields only");
    }
    for (const key of ["value", "emptyAs"] as const) {
      const text = column[key];
      if (format.trimValues && text !== undefined && trimSpace(text) !== text) {
        at(`${place}/${key}`, "starts or ends with a space, which a reader drops (trimValues)");
      }
    }
    if (config.value !== undefined) {
      const kind = typeof config.value;
      return { ...column, kind: kind === "number" || kind === "boolean" ? kind : "string" };
    }
    if (column.type === "boolean") {
      if (column.emptyAs !== undefined) {
        at(`${place}/emptyAs`, "does not apply to true and false: null stands for no value");
      }
      return { ...column, kind: "boolean" };
    }
    if (!isNumber || (own ?? numbers) === "string") return { ...column, kind: "string" };
    for (const key of WRITTEN_IN_TEXT) {
      if (config[key] === undefined) continue;
      at(`${place}/${key}`, "is for a number in a text: a JSON number has a point and no more");
    }
    if (column.emptyAs !== undefined && !/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(column.emptyAs)) {
      at(`${place}/emptyAs`, "is not a number: give the field numbers: string, or leave it out");
    }
    const { thousandsSeparator: _thousands, sign: _sign, ...plain } = column;
    return { ...plain, decimalMark: ".", kind: "number" };
  });

  const top = emptyNode<JsonField>("");
  const plan: Plan<JsonField> = { isDocument: false, fields: tree.file, node: top };
  if (tree.file.length > 0 && format.wrapper === undefined) {
    at("/file", "needs a wrapper: the values of the file are outside the documents");
  } else {
    planFields(tree.file, top, parsePath, problems, "/file");
  }
  if (tree.rows !== undefined && format.layout === "document") {
    at("/rows", "is for a file that repeats its rows: layout array or lines");
  }
  const place = documentsPlace(format, top);
  if (typeof place === "string") at("/wrapper", place);
  else place.record = planRecord(tree, emptyNode(place.name), true, parsePath, problems, "");
  return { tree, plan };
}

/** The node of the documents: the file itself, or the array at the wrapper; or what is wrong. */
function documentsPlace(
  format: JsonFormat,
  top: PlanNode<JsonField>,
): PlanNode<JsonField> | string {
  if (format.wrapper === undefined) return top;
  if (format.layout !== "array") return "is around an array of documents: layout: array";
  const parsed = parsePath(format.wrapper);
  const place = typeof parsed === "string" ? parsed : descend(top, parsed.steps);
  if (typeof place === "string") return place;
  if (place === top) return "is the file itself: leave it out";
  return place.field || place.children.size > 0
    ? "is already the place of a value of the file"
    : place;
}

/** Cuts a path: names of properties joined by slashes. `.` is the item itself. */
function parsePath(path: string): ParsedPath | string {
  if (path === ".") return { steps: [] };
  const names = path.split("/");
  if (names.includes("")) return "has a name that is empty";
  return { steps: names.map((name) => ({ key: name, name })) };
}

/** Whether a format describes its documents, so that it can read them too. */
export const isDescribedJson = (format: JsonFormat): format is JsonFormat & DescribedJson =>
  format.tree !== undefined && format.plan !== undefined;

/**
 * Refuses what JSON.stringify would drop or change without a word: undefined, functions,
 * symbols, big integers, NaN, the infinities and -0, holes in arrays, cycles, and objects that
 * are not plain data.
 */
export function checkJsonValue(
  value: unknown,
  path: string,
  document: number,
  ancestors = new Set<object>(),
): void {
  const fail = (reason: string) => {
    throw new FormatError(reason, { document, path: path || "the document" });
  };
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) fail(`${value} cannot be written in JSON`);
    return;
  }
  if (typeof value !== "object") fail(`is ${typeof value}, which JSON cannot hold`);
  const object = value as object;
  if (ancestors.has(object)) fail("contains itself");
  ancestors.add(object);
  if (Array.isArray(object)) {
    for (let index = 0; index < object.length; index++) {
      if (!(index in object)) fail(`has no item ${index}`);
      checkJsonValue(object[index], `${path}[${index}]`, document, ancestors);
    }
  } else {
    const prototype = Object.getPrototypeOf(object);
    if (prototype !== Object.prototype && prototype !== null) fail("is not a plain object");
    for (const [key, item] of Object.entries(object)) {
      checkJsonValue(item, path ? `${path}.${key}` : key, document, ancestors);
    }
  }
  ancestors.delete(object);
}

/**
 * Writes documents as one JSON file, in UTF-8: as the fields and records of the format describe
 * them, or as they are, with the properties in their order.
 */
export function renderJson(format: JsonFormat, documents: readonly unknown[]): Uint8Array {
  const eol = format.lineEnding === "crlf" ? "\r\n" : "\n";
  if (isDescribedJson(format)) return renderDescribed(format, documents, eol);
  documents.forEach((document, index) => {
    checkJsonValue(document, "", index + 1);
  });
  // JSON.stringify escapes line breaks inside strings, so every \n it writes is a line end.
  const write = (value: unknown, indent: number) =>
    JSON.stringify(value, null, indent).replaceAll("\n", eol);
  let text: string;
  if (format.layout === "lines") {
    text = documents.map((document) => write(document, 0) + eol).join("");
  } else if (format.layout === "array") {
    text = write(documents, format.indent) + eol;
  } else {
    onlyOne(documents.length);
    text = write(documents[0], format.indent) + eol;
  }
  return encode(text, "utf-8", format.bom);
}

function onlyOne(count: number): void {
  if (count === 1) return;
  throw new FormatError(
    `the document layout writes one document per file, not ${count}: use the array or lines layout`,
  );
}

/** What is written: the text of a value, an object or an array. */
type Written = string | { entries: [string, Written][] } | { items: Written[] };

/** Writes documents as the fields and records of the format describe them. */
function renderDescribed(
  format: JsonFormat & DescribedJson,
  documents: readonly unknown[],
  eol: string,
): Uint8Array {
  const { tree, plan } = format;
  const items = [...itemsToWrite(tree, documents)];
  const nulls = format.missingValues === "null";

  /** A node of an item, or undefined when it holds nothing and is left out. */
  const written = (node: PlanNode<JsonField>, item: WrittenItem): Written | undefined => {
    if (node.field) return scalar(format, node.field.column, item) ?? (nulls ? "null" : undefined);
    if (node.record) {
      const { source, isDocument, node: inner } = node.record;
      const list = isDocument ? items : writtenItems(item.value, source as string, item.where);
      const values: Written[] = [];
      for (const each of list) values.push(written(inner, each) ?? emptyItem(inner));
      return values.length > 0 || nulls || isDocument ? { items: values } : undefined;
    }
    const entries: [string, Written][] = [];
    for (const child of node.children.values()) {
      const value = written(child, item);
      if (value !== undefined) entries.push([child.name, value]);
    }
    return entries.length > 0 ? { entries } : undefined;
  };

  const whole = plan.node;
  let text: string;
  if (format.layout === "lines" || format.layout === "document") {
    if (format.layout === "document") onlyOne(items.length);
    const { node } = whole.record as Plan<JsonField>;
    const indent = format.layout === "lines" ? 0 : format.indent;
    text = items
      .map((item) => print(written(node, item) ?? emptyItem(node), indent, eol) + eol)
      .join("");
  } else {
    const file: WrittenItem = { value: fileValues(tree, documents), where: {} };
    text = print(written(whole, file) as Written, format.indent, eol) + eol;
  }
  return encode(text, "utf-8", format.bom);
}

/** An item that holds nothing keeps its place in its array. */
const emptyItem = (node: PlanNode<JsonField>): Written => (node.field ? "null" : { entries: [] });

/** The text of a field as JSON writes it, or undefined for no value. */
function scalar(format: JsonFormat, column: JsonField, item: WrittenItem): string | undefined {
  const { text: cell, at } = writtenCell(column, item);
  if (cell === "") return undefined;
  // A JSON number has no zeros in front: with implied decimals, 0.05 is 5 and not 005.
  const text = toFileText(column, cell, at, column.kind === "number" ? withoutZeros : undefined);
  if (column.kind !== "string") return text;
  const bad = firstUnencodable(text, "utf-8");
  if (bad >= 0) {
    throw new FormatError(`${describeCharacter(text, bad)} cannot be written in utf-8`, at);
  }
  if (column.value === undefined && text !== column.emptyAs)
    refusePadding(format, column, text, at);
  return JSON.stringify(text);
}

const withoutZeros = (digits: string) => digits.replace(/^(-?)0+(?=[0-9])/, "$1");

function refusePadding(format: JsonFormat, column: JsonField, text: string, at: Position): void {
  if (!format.trimValues || column.type !== "string" || trimSpace(text) === text) return;
  throw new FormatError(
    `${JSON.stringify(text)} starts or ends with a space, which a reader would drop (trimValues)`,
    at,
  );
}

/** The text of what is written, indented as JSON.stringify does. */
function print(value: Written, indent: number, eol: string, depth = 0): string {
  if (typeof value === "string") return value;
  const isArray = "items" in value;
  const parts = isArray
    ? value.items.map((item) => print(item, indent, eol, depth + 1))
    : value.entries.map(
        ([name, item]) =>
          `${JSON.stringify(name)}:${indent > 0 ? " " : ""}${print(item, indent, eol, depth + 1)}`,
      );
  const [open, close] = isArray ? ["[", "]"] : ["{", "}"];
  if (parts.length === 0) return `${open}${close}`;
  if (indent === 0) return `${open}${parts.join(",")}${close}`;
  const inner = `${eol}${" ".repeat((depth + 1) * indent)}`;
  return `${open}${inner}${parts.join(`,${inner}`)}${eol}${" ".repeat(depth * indent)}${close}`;
}
