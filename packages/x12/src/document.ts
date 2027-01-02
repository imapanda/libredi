import type { Delimiters } from "./delimiters.ts";
import { METADATA } from "./document-names.ts";
import { hasText, isBlank } from "./elements.ts";
import type { Encoding } from "./encoding.ts";
import {
  gsData,
  type IsaAgreement,
  ieaData,
  isaData,
  type Party,
  setData,
  trimmed,
} from "./envelope-data.ts";
import { shown } from "./issues.ts";
import {
  type ElementDef,
  findTransactionSet,
  type NodeDef,
  type PositionDef,
  type SegmentDef,
  type StructureDef,
  type TransactionSetDef,
  type X12Schema,
} from "./schema.ts";
import type { Component, Segment } from "./segments.ts";
import { type ElementData, type SegmentData, serializeData } from "./serialize.ts";
import { StructureChecker } from "./structure.ts";
import type { TransactionSet } from "./transaction-sets.ts";

/*
 * A transaction set as a JSON document and back: what a mapping reads and writes (contracts/mapping). The
 * layout is the one of EDIFACT messages, with the names of the schema: a segment by its tag, a loop by its
 * identifier, element n as `en`, component n as `cn`.
 *
 * What the schema says of an element is used for one thing: a number has the same form in every document,
 * whatever the file does with zeros and implied decimals, and is written back as the schema wants it.
 */

/** A transaction set as JSON. */
export type TransactionSetDocument = Record<string, unknown>;

export type DocumentErrorCode =
  /** No schema describes the transaction set in this version. */
  | "NO_SCHEMA"
  /** A segment does not fit the structure of the transaction set: validate it first. */
  | "SEGMENT_OUT_OF_PLACE"
  /** A property is not a segment, loop, element or component of the transaction set at that place. */
  | "UNKNOWN_PROPERTY"
  /** A value is not of the kind its place needs. */
  | "INVALID_VALUE"
  /** An occurrence of a loop has not the segment that opens it. */
  | "MISSING_FIRST_SEGMENT"
  /** The file has a value that the schema has no place for: validate it first. */
  | "UNEXPECTED_DATA"
  /** The transaction set has more than `maxValues` segments, elements and components. */
  | "TOO_LARGE";

export class DocumentError extends Error {
  readonly code: DocumentErrorCode;
  /**
   * When a document is written, where in it, such as `line[2].QLN.e4.c2`. Empty for the whole document, and
   * when one is read: the message names the segment of the file.
   */
  readonly path: string;

  constructor(code: DocumentErrorCode, path: string, message: string) {
    super(path === "" ? message : `${path}: ${message}`);
    this.name = "DocumentError";
    this.code = code;
    this.path = path;
  }
}

type Entries = readonly (readonly [string, unknown])[];

/** An object without the properties that have nothing to say. */
const compact = (entries: Entries): Record<string, unknown> =>
  Object.fromEntries(entries.filter(([, value]) => value !== undefined));

const definitionOf = (
  schemas: readonly X12Schema[],
  version: string,
  type: string,
): TransactionSetDef => {
  const definition = findTransactionSet(schemas, version, type);
  if (definition === undefined) {
    throw new DocumentError(
      "NO_SCHEMA",
      "",
      `no schema describes the transaction set ${shown(type)} in the version ${shown(version)}`,
    );
  }
  return definition;
};

// --- Numbers ----------------------------------------------------------------------------------

const NUMBER = /^(-?)([0-9]*)(?:\.([0-9]*))?$/;

const withoutZeros = (digits: string): string => digits.replace(/^0+(?=[0-9])/, "");

/**
 * A number of the file in the form of a canonical decimal: no zero in front, a point where the schema
 * implies one, a digit on both sides of it. `000120` is `120`, `1250` with two implied decimals is `12.50`,
 * `.5` is `0.5`, `-000` is `0`. Nothing is rounded and no zero at the end goes. What is no number is left as it is: the
 * validator has said so.
 */
function readNumber(text: string, { type, impliedDecimals }: ElementDef): string {
  const [, sign = "", whole = "", fraction = ""] = NUMBER.exec(text) ?? [];
  if (whole + fraction === "" || (type === "integer" && text.includes("."))) {
    return text;
  }
  const digits = whole.padStart(impliedDecimals + 1, "0");
  const cut = digits.length - impliedDecimals;
  const integer = withoutZeros(digits.slice(0, cut)) || "0";
  const decimals = digits.slice(cut) + fraction;
  const minus = /[1-9]/.test(text) ? sign : "";
  return decimals === "" ? `${minus}${integer}` : `${minus}${integer}.${decimals}`;
}

/** The opposite, filled with zeros in front to the least number of digits. */
function writeNumber(text: string, definition: ElementDef, path: string): string {
  const parts = NUMBER.exec(text);
  const [, sign = "", whole = "", fraction = ""] = parts ?? [];
  if (parts === null || whole + fraction === "") {
    throw new DocumentError("INVALID_VALUE", path, `expected a number, not ${shown(text)}`);
  }
  const { type, impliedDecimals, min } = definition;
  if (type === "decimal") {
    const point = fraction === "" ? "" : `.${fraction}`;
    return sign + whole.padStart(Math.max(1, min - fraction.length), "0") + point;
  }
  const kept = fraction.slice(0, impliedDecimals).padEnd(impliedDecimals, "0");
  if (/[1-9]/.test(fraction.slice(impliedDecimals))) {
    throw new DocumentError(
      "INVALID_VALUE",
      path,
      impliedDecimals === 0
        ? `expected a whole number, not ${shown(text)}`
        : `${shown(text)} has more than ${impliedDecimals} decimals, and is not rounded`,
    );
  }
  return sign + withoutZeros(whole + kept).padStart(min, "0");
}

const isNumber = ({ type }: ElementDef): boolean => type === "integer" || type === "decimal";

// --- Reading ----------------------------------------------------------------------------------

/** A value, or undefined for one that is not there. Spaces only are no value, as for the validator. */
function readValue(component: Component | undefined, definition: ElementDef): string | undefined {
  const text = component?.text() ?? "";
  if (isBlank(text)) {
    return undefined;
  }
  return isNumber(definition) ? readNumber(text, definition) : text;
}

const unexpected = (segment: Segment, what: string): DocumentError =>
  new DocumentError(
    "UNEXPECTED_DATA",
    "",
    `segment ${segment.number} (${segment.tag}) has ${what}, which the schema has no place for: validate the file first`,
  );

/** Counts what is put in a document: 500,000 of them are about 20 MB of memory and 5 MB of JSON. */
class Counter {
  readonly #max: number;
  #count = 0;

  constructor(max: number) {
    if (!Number.isInteger(max) || max < 1) {
      throw new RangeError(`maxValues must be a positive integer, not ${max}`);
    }
    this.#max = max;
  }

  add(segment: Segment): void {
    this.#count++;
    if (this.#count > this.#max) {
      throw new DocumentError(
        "TOO_LARGE",
        "",
        `the transaction set has more than ${this.#max} segments, elements and components at segment ${segment.number}: raise maxValues if it is meant to be that large`,
      );
    }
  }
}

function readRepetition(
  components: readonly Component[],
  position: PositionDef,
  segment: Segment,
  element: number,
  counter: Counter,
): unknown {
  counter.add(segment);
  const room = position.composite?.components.length ?? 1;
  const extra = components.findIndex((one, c) => c >= room && hasText(one));
  if (extra >= 0) {
    throw unexpected(segment, `a component ${extra + 1} in element ${element}`);
  }
  if (position.element !== null) {
    return readValue(components[0], position.element);
  }
  const value = compact(
    position.composite.components.map((one, c) => {
      counter.add(segment);
      return [`c${c + 1}`, readValue(components[c], one.element)] as const;
    }),
  );
  return Object.keys(value).length === 0 ? undefined : value;
}

function readElements(
  segment: Segment,
  { positions }: SegmentDef,
  counter: Counter,
): Record<string, unknown> {
  counter.add(segment);
  const elements = segment.elements;
  const extra = elements.findIndex(
    (element, e) => e >= positions.length && element.repetitions.some((one) => one.some(hasText)),
  );
  if (extra >= 0) {
    throw unexpected(segment, `an element ${extra + 1}`);
  }
  return compact(
    positions.map((position, e) => {
      const values = (elements[e]?.repetitions ?? [])
        .map((components) => readRepetition(components, position, segment, e + 1, counter))
        .filter((value) => value !== undefined);
      if (values.length > 1 && position.maxRepeat === 1) {
        throw unexpected(segment, `a repetition of element ${e + 1}`);
      }
      const value = position.maxRepeat === 1 ? values[0] : values.length === 0 ? undefined : values;
      return [`e${e + 1}`, value] as const;
    }),
  );
}

/** Puts a segment or a loop in the object it belongs to: in a list when there can be several. */
function put(target: Record<string, unknown>, { key, max }: NodeDef, value: unknown): void {
  if (max === 1) {
    target[key] = value;
    return;
  }
  // A loop can have the name of a property that every object has, such as "constructor".
  if (Object.hasOwn(target, key)) {
    (target[key] as unknown[]).push(value);
  } else {
    target[key] = [value];
  }
}

const text = (segment: Segment | null | undefined, n: number): string | undefined => {
  const value = segment?.element(n)?.text().trim();
  return value === "" ? undefined : value;
};

export interface ReadDocumentOptions {
  /** Most segments, elements and components of a transaction set. Default 500,000. */
  readonly maxValues?: number;
}

const DEFAULT_MAX_VALUES = 500_000;

/**
 * A transaction set as a document: what ISA, GS and ST say under `interchange`, `group` and
 * `transactionSet`, and its segments and loops as the schema places them. Validate the file against the
 * same schemas first: a segment that does not fit, or a value that has no place, is a {@link DocumentError}
 * here, and is never left out without a word.
 */
export function readDocument(
  set: TransactionSet,
  schemas: readonly X12Schema[],
  options: ReadDocumentOptions = {},
): TransactionSetDocument {
  const counter = new Counter(options.maxValues ?? DEFAULT_MAX_VALUES);
  const { st, gs } = set;
  const { header } = set.interchange;
  const definition = definitionOf(schemas, text(gs, 8) ?? "", text(st, 1) ?? "");
  const party = (qualifier: string, id: string): Record<string, unknown> =>
    compact([
      ["qualifier", qualifier.trim() || undefined],
      ["id", id || undefined],
    ]);
  const said = (value: string): string | undefined => value.trim() || undefined;
  const document: TransactionSetDocument = {
    interchange: compact([
      ["sender", party(header.senderQualifier, header.sender)],
      ["receiver", party(header.receiverQualifier, header.receiver)],
      ["date", said(header.date)],
      ["time", said(header.time)],
      ["version", said(header.version)],
      ["controlNumber", said(header.controlNumber)],
      ["usage", said(header.usage)],
    ]),
    group: compact([
      ["type", text(gs, 1)],
      ["sender", text(gs, 2)],
      ["receiver", text(gs, 3)],
      ["date", text(gs, 4)],
      ["time", text(gs, 5)],
      ["controlNumber", text(gs, 6)],
      ["agency", text(gs, 7)],
      ["version", text(gs, 8)],
    ]),
    transactionSet: compact([
      ["type", text(st, 1)],
      ["controlNumber", text(st, 2)],
      ["convention", text(st, 3)],
    ]),
  };
  const checker = new StructureChecker(definition);
  /** The object of the transaction set, then of each loop that is open. */
  const objects: Record<string, unknown>[] = [document];
  // ST and SE are left out; the segments are made one at a time.
  const last = set.segmentCount - (set.se === null ? 0 : 1);
  for (let index = 1; index < last; index++) {
    const segment = set.segment(index) as Segment;
    checker.feed(segment, (issue) => {
      // A required segment that is missing leaves a property out, and loses nothing.
      if (issue.code !== "MISSING_MANDATORY_SEGMENT") {
        throw new DocumentError(
          "SEGMENT_OUT_OF_PLACE",
          "",
          `segment ${segment.number} (${segment.tag}) does not fit the structure of ${definition.type}: validate the file first`,
        );
      }
    });
    const place = checker.last;
    if (place === null) {
      continue; // reported above
    }
    const { depth, node } = place;
    objects.length = depth + 1;
    const values = readElements(segment, node.segment, counter);
    if (node.loop === null) {
      put(objects[depth] as Record<string, unknown>, node, values);
    } else {
      const occurrence = { [node.tag]: values };
      put(objects[depth] as Record<string, unknown>, node, occurrence);
      objects.push(occurrence);
    }
  }
  return document;
}

// --- Writing ----------------------------------------------------------------------------------

const ELEMENT_KEY = /^e([1-9][0-9]{0,5})$/;
const COMPONENT_KEY = /^c([1-9][0-9]{0,5})$/;

/** A plain object, as JSON gives: not an array, a Date or a Map. */
function isObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const join = (path: string, key: string): string => (path === "" ? key : `${path}.${key}`);

/** A value as the file says it: text, or a whole number. */
function writeValue(value: unknown, definition: ElementDef, path: string): string {
  if (typeof value !== "string" && !(typeof value === "number" && Number.isSafeInteger(value))) {
    throw new DocumentError(
      "INVALID_VALUE",
      path,
      `expected text or a whole number, not ${kindOf(value)}`,
    );
  }
  const written = String(value);
  return written !== "" && isNumber(definition) ? writeNumber(written, definition, path) : written;
}

const kindOf = (value: unknown): string =>
  value === null
    ? "null"
    : Array.isArray(value)
      ? "a list"
      : typeof value === "number"
        ? `the number ${value} (give it as text)`
        : `a value of type ${typeof value}`;

/** The properties `e1`, `e2`... or `c1`, `c2`... of an object, by their number from 0. */
function* numbered(
  value: Record<string, unknown>,
  key: RegExp,
  count: number,
  path: string,
  what: string,
): Generator<readonly [number, unknown, string]> {
  for (const [name, one] of Object.entries(value)) {
    const index = Number(key.exec(name)?.[1] ?? 0);
    if (index < 1 || index > count) {
      throw new DocumentError("UNKNOWN_PROPERTY", join(path, shown(name)), what);
    }
    if (one !== undefined) {
      yield [index - 1, one, `${path}.${name}`];
    }
  }
}

function writeRepetition(value: unknown, position: PositionDef, path: string): readonly string[] {
  if (position.element !== null) {
    const written = writeValue(value, position.element, path);
    return written === "" ? [] : [written];
  }
  const { components } = position.composite;
  const what = `the composite has the components c1 to c${components.length}`;
  if (!isObject(value)) {
    throw new DocumentError("INVALID_VALUE", path, `expected an object: ${what}`);
  }
  const written = new Array<string>(components.length).fill("");
  for (const [c, one, at] of numbered(value, COMPONENT_KEY, components.length, path, what)) {
    written[c] = writeValue(one, (components[c] as { element: ElementDef }).element, at);
  }
  return trimmed(written);
}

/**
 * More than the schema allows is refused here, and not left to the validation: a second buyer could be read as
 * the first of the parties that follow, and the file would be right.
 */
function atMost(count: number, max: number, path: string): void {
  if (count > max) {
    throw new DocumentError(
      "INVALID_VALUE",
      path,
      `the schema allows ${max} here, and the document has ${count}`,
    );
  }
}

function writeSegment(definition: SegmentDef, value: unknown, path: string): SegmentData {
  const { tag, positions } = definition;
  const what = `${tag} has the elements e1 to e${positions.length}`;
  if (!isObject(value)) {
    throw new DocumentError("INVALID_VALUE", path, `expected an object: ${what}`);
  }
  const elements = new Array<ElementData>(positions.length).fill([]);
  for (const [e, one, at] of numbered(value, ELEMENT_KEY, positions.length, path, what)) {
    const position = positions[e] as PositionDef;
    if (!Array.isArray(one)) {
      elements[e] = writeRepetition(one, position, at);
      continue;
    }
    if (position.maxRepeat === 1) {
      throw new DocumentError("INVALID_VALUE", at, "this element is not repeated: give one value");
    }
    atMost(one.length, position.maxRepeat, at);
    // Empty ones are left out, as the reader leaves them out.
    const repetitions = one
      .map((item, i) => writeRepetition(item, position, `${at}[${i}]`))
      .filter((components) => components.length > 0);
    elements[e] = repetitions.length > 1 ? { repetitions } : (repetitions[0] ?? []);
  }
  let length = elements.length;
  while (length > 0 && (elements[length - 1] as { length?: number }).length === 0) {
    length--;
  }
  return { tag, elements: elements.slice(0, length) };
}

function writeNodes(
  { nodes }: StructureDef,
  value: Record<string, unknown>,
  others: ReadonlySet<string>,
  path: string,
  out: SegmentData[],
): void {
  const keys = new Set(nodes.map((node) => node.key));
  for (const key of Object.keys(value)) {
    if (!keys.has(key) && !others.has(key)) {
      throw new DocumentError(
        "UNKNOWN_PROPERTY",
        join(path, shown(key)),
        "is no segment or loop of the schema at this place",
      );
    }
  }
  for (const node of nodes) {
    const content = Object.hasOwn(value, node.key) ? value[node.key] : undefined;
    if (content === undefined) {
      continue;
    }
    const at = join(path, node.key);
    // One object is taken where there can be several: JSONata gives a list of one as its item.
    const items = Array.isArray(content) ? content : [content];
    atMost(items.length, node.max, at);
    items.forEach((item, i) => {
      const here = Array.isArray(content) ? `${at}[${i}]` : at;
      if (node.loop === null) {
        out.push(writeSegment(node.segment, item, here));
        return;
      }
      if (!isObject(item)) {
        throw new DocumentError("INVALID_VALUE", here, "an occurrence of a loop is an object");
      }
      const first = item[node.tag];
      if (first === undefined) {
        throw new DocumentError(
          "MISSING_FIRST_SEGMENT",
          here,
          `the loop ${node.loop} starts with its ${node.tag} segment`,
        );
      }
      out.push(writeSegment(node.segment, first, `${here}.${node.tag}`));
      writeNodes(node.inside, item, new Set([node.tag]), here, out);
    });
  }
}

/** One transaction set to write. */
export interface TransactionSetToBuild {
  /** Element 1 of ST, by which the schema describes it. */
  readonly type: string;
  /** Elements 2 and 3 of ST. */
  readonly controlNumber: string;
  readonly convention?: string;
  /**
   * The segments and loops, laid out as {@link readDocument} gives them. What it says under `interchange`,
   * `group` and `transactionSet` is not written: the envelope comes from the settings.
   */
  readonly document: TransactionSetDocument;
}

export interface GroupToBuild {
  /** Element 1 of GS. Default: the `group` that the schema gives for its first transaction set. */
  readonly type?: string;
  readonly sender: string;
  readonly receiver: string;
  readonly controlNumber: string;
  readonly agency: string;
  /** Element 8 of GS, by which the schema is found. */
  readonly version: string;
  readonly transactionSets: readonly TransactionSetToBuild[];
}

export interface InterchangeToBuild {
  readonly sender: Party;
  readonly receiver: Party;
  /** The date and time of ISA and GS, written in UTC. */
  readonly preparedAt: Date;
  /** Elements 12, 13 and 15 of ISA. */
  readonly version: string;
  readonly controlNumber: string;
  readonly usage: string;
  /** Elements 1 to 4 and 14 of ISA. */
  readonly agreement: IsaAgreement;
  readonly groups: readonly GroupToBuild[];
  readonly schemas: readonly X12Schema[];
  /** Default: `*` `:` `^` `~`. */
  readonly delimiters?: Delimiters;
  readonly encoding?: Encoding;
  /** CR and LF after every segment. Default: none. */
  readonly lineBreak?: string;
}

/**
 * An interchange as bytes, its transaction sets written from documents. Counts are counted, and the values of
 * the envelope are written as they are given. Throws a {@link DocumentError} for a document that the schema
 * has no place for, and an `X12WriteError` for a value that cannot be written, such as one that holds a
 * delimiter. It does not check the values against the schema: validate the bytes before they are sent.
 */
export function buildInterchange(interchange: InterchangeToBuild): Uint8Array {
  const { groups, schemas, preparedAt, delimiters, encoding, lineBreak } = interchange;
  const segments: SegmentData[] = [
    isaData({
      ...interchange.agreement,
      sender: interchange.sender,
      receiver: interchange.receiver,
      preparedAt,
      version: interchange.version,
      controlNumber: interchange.controlNumber,
      usage: interchange.usage,
    }),
  ];
  for (const group of groups) {
    const { version, controlNumber, transactionSets } = group;
    const definitions = transactionSets.map(({ type }) => definitionOf(schemas, version, type));
    const type = group.type ?? definitions[0]?.group ?? undefined;
    if (type === undefined) {
      throw new DocumentError(
        "INVALID_VALUE",
        "",
        "the group has no type: give it, or say it as the `group` of the transaction set in the schema",
      );
    }
    const { sender, receiver, agency } = group;
    segments.push(gsData({ type, sender, receiver, preparedAt, controlNumber, agency, version }));
    transactionSets.forEach((set, i) => {
      if (!isObject(set.document)) {
        throw new DocumentError(
          "INVALID_VALUE",
          "",
          "the document of a transaction set is an object",
        );
      }
      const body: SegmentData[] = [];
      const { structure } = definitions[i] as TransactionSetDef;
      writeNodes(structure, set.document, METADATA, "", body);
      // One by one: there can be more segments than a call can have arguments.
      for (const segment of setData(set.type, set.controlNumber, set.convention, body)) {
        segments.push(segment);
      }
    });
    segments.push({ tag: "GE", elements: [String(transactionSets.length), controlNumber] });
  }
  segments.push(ieaData(groups.length, interchange.controlNumber));
  return serializeData({
    segments,
    ...(delimiters === undefined ? {} : { delimiters }),
    ...(encoding === undefined ? {} : { encoding }),
    ...(lineBreak === undefined ? {} : { lineBreak }),
  });
}
