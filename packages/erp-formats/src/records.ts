// The record model shared by CSV and fixed width: which records a document gives, what text each
// column holds, and, when reading, how records become documents again.
import { formatDate, parseDate } from "./dates.ts";
import { FormatError, type Position, shown, TooLargeError } from "./errors.ts";
import {
  type Column,
  childrenOf,
  documentPaths,
  documentRecord,
  groupKeys,
  isFileRecord,
  type RecordFile,
  type RecordType,
} from "./layout.ts";
import { MAX_FILE_VALUES } from "./limits.ts";
import {
  formatDecimal,
  formatInteger,
  getPath,
  isObject,
  type JsonObject,
  type JsonValue,
  parseDecimal,
  parseInteger,
  setPath,
  withMark,
  withoutMark,
} from "./values.ts";

/** The text of each column of one record, before the syntax of the file. */
export interface RenderedRecord<C extends Column> {
  record: RecordType<C>;
  cells: string[];
  /** Where the record, and each of its cells, come from, for an error found while writing it. */
  where: Position;
  cellWhere: Position[];
}

function kind(value: unknown): string {
  if (Array.isArray(value)) return "an array";
  if (value === null) return "null";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/** The text of a column for the value found in the document. */
export function formatCell(column: Column, value: unknown, where: Position): string {
  if (column.value !== undefined) return column.value;
  if (value === undefined || value === null || value === "") {
    if (column.required) throw new FormatError("is required but missing", where);
    return column.emptyAs ?? "";
  }
  const text = formatValue(column, value, where);
  if (text === column.emptyAs) throw standsForNothing(text, where);
  return text;
}

/** The refusal of a value written as the format writes no value. */
export const standsForNothing = (written: string, where: Position): FormatError =>
  new FormatError(
    `would be written ${shown(written)}, which stands for no value (emptyAs): a reader would drop it`,
    where,
  );

/**
 * What the file holds for a cell that `formatCell` gave: the digits alone for a number with implied
 * decimals, and what `finish` makes of it. Refuses a value that would then read as no value.
 */
export function toFileText(
  column: Column,
  cell: string,
  where: () => Position,
  finish: (text: string) => string = (text) => text,
): string {
  if (column.value !== undefined || cell === "" || cell === column.emptyAs) return cell;
  const text = finish(withoutMark(column, cell));
  if (text === column.emptyAs) throw standsForNothing(text, where());
  return text;
}

/** The inverse of toFileText: the cell that `parseCell` takes, from what the file holds. */
export function fromFileText(column: Column, text: string, where: () => Position): string {
  if (column.value !== undefined || text === "" || text === column.emptyAs) return text;
  return withMark(column, text, where);
}

function formatValue(column: Column, value: unknown, where: Position): string {
  if (column.type === "integer") return formatInteger(value, column, where);
  if (column.type === "boolean") {
    if (typeof value === "boolean") return String(value);
    throw new FormatError(`is ${kind(value)}, not true or false`, where);
  }
  if (typeof value !== "string") {
    if (column.type === "decimal") {
      throw new FormatError(
        `is ${kind(value)}; decimal numbers must be strings, so that no digit is lost`,
        where,
      );
    }
    const hint =
      typeof value === "number" && column.type === "string"
        ? " (give the column a type: integer or decimal)"
        : "";
    throw new FormatError(`is ${kind(value)}, not a string${hint}`, where);
  }
  if (column.type === "decimal") return formatDecimal(value, column, column.scale, where);
  if (column.date !== undefined) return formatDate(value, column.date, where);
  return value;
}

/**
 * The items a record type with a source writes for a document, with their paths. `holder` is where
 * the source is: the document, or an item of the parent, which is at `prefix` in the document.
 */
export function itemsOf(
  holder: unknown,
  source: string,
  at: Position,
  prefix = "",
): [unknown, string][] {
  const path = prefix === "" ? source : `${prefix}.${source}`;
  const list = getPath(holder, source, { ...at, path });
  if (list !== undefined && !Array.isArray(list)) {
    throw new FormatError(`is ${kind(list)}, not an array`, { ...at, path });
  }
  return (list ?? []).map((item, i): [unknown, string] => [item, `${path}[${i}]`]);
}

/** A document, which a renderer takes from its list each time: the list may read it then. */
export function documentAt(
  documents: readonly unknown[],
  index: number,
  file?: string,
): JsonObject {
  const document = documents[index];
  if (isObject(document)) return document;
  throw new FormatError(`is ${kind(document)}, not an object`, {
    ...(file === undefined ? {} : { file }),
    document: index + 1,
  });
}

/** Adds the number of records of each type that a document gives in `file` to `counts`. */
function countDocument(
  file: RecordFile,
  document: JsonObject,
  at: Position,
  counts: Map<string, number>,
): void {
  const count = (record: RecordType, holder: unknown, prefix: string) => {
    const items = record.source === undefined ? 1 : itemsOf(holder, record.source, at, prefix);
    const records = items === 1 ? 1 : items.length;
    counts.set(record.name, (counts.get(record.name) ?? 0) + records);
    const children = childrenOf(file, record);
    if (items === 1 || children.length === 0) return;
    for (const [item, path] of items) for (const child of children) count(child, item, path);
  };
  for (const record of file.records) {
    if (!isFileRecord(record) && record.parent === undefined) count(record, document, "");
  }
}

/** The records of each type in the whole file, those of the file included. */
function countFile(file: RecordFile, documents: readonly unknown[]): Map<string, number> {
  const counts = new Map(
    file.records.filter(isFileRecord).map((record): [string, number] => [record.name, 1]),
  );
  for (let d = 0; d < documents.length; d++) {
    const at = { file: file.name, document: d + 1 };
    countDocument(file, documentAt(documents, d, file.name), at, counts);
  }
  return counts;
}

const sumOf = (counts: ReadonlyMap<string, number>, names: readonly string[]) =>
  names.reduce((total, name) => total + (counts.get(name) ?? 0), 0);

/** The value that every document has at `path`: a record of the file holds one for all. */
export function sharedValue(
  documents: readonly unknown[],
  path: string,
  where: Position,
  file?: string,
): unknown {
  let first: unknown;
  for (let d = 0; d < documents.length; d++) {
    const at = { ...where, document: d + 1, path };
    const value = getPath(documentAt(documents, d, file), path, at);
    if (d === 0) first = value;
    else if ((value ?? "") !== (first ?? "")) {
      throw new FormatError(
        `is ${JSON.stringify(value) ?? "missing"}, and ${JSON.stringify(first) ?? "missing"} in document 1: the ${where.record} record holds one value for the whole file`,
        at,
      );
    }
  }
  return first;
}

/**
 * Every record that `documents` give in `file`, in order: the one that starts the file, then per
 * document, per record type, each record followed by those that belong to it, and the one that ends
 * the file. The documents are gone through one
 * at a time, more than once when a record of the file speaks of them all, and none is kept: a list
 * that reads each one when it is asked for never holds them together.
 */
export function* renderRecords<C extends Column>(
  file: RecordFile<C>,
  documents: readonly unknown[],
): Generator<RenderedRecord<C>> {
  const counting = (of: (record: RecordType<C>) => boolean) =>
    file.records.some((record) => of(record) && record.columns.some((column) => column.count));
  const fileCounts = counting(isFileRecord) ? countFile(file, documents) : new Map();
  const fileRecord = (record: RecordType<C>): RenderedRecord<C> =>
    cellsOf(record, { file: file.name, record: record.name }, (column, at) => {
      if (column.count !== undefined) return [sumOf(fileCounts, column.count), at];
      const path = column.field ?? "";
      return [sharedValue(documents, path, at, file.name), { ...at, path }];
    });
  for (const record of file.records) {
    if (record.placement === "file-start") yield fileRecord(record);
  }
  const counted = counting((record) => !isFileRecord(record));
  for (let d = 0; d < documents.length; d++) {
    const at: Position = { file: file.name, document: d + 1 };
    const document = documentAt(documents, d, file.name);
    const counts = new Map<string, number>();
    if (counted) countDocument(file, document, at, counts);
    const withChildren = function* (
      record: RecordType<C>,
      holder: unknown,
      holderAt: string,
    ): Generator<RenderedRecord<C>> {
      const items: [unknown, string][] =
        record.source === undefined
          ? [[document, ""]]
          : itemsOf(holder, record.source, at, holderAt);
      const children = childrenOf(file, record);
      for (const [item, prefix] of items) {
        yield cellsOf(record, { ...at, record: record.name }, (column, where) => {
          if (column.count !== undefined) return [sumOf(counts, column.count), where];
          const fromDocument = column.documentField !== undefined;
          const path = (fromDocument ? column.documentField : column.field) ?? "";
          const full = fromDocument || prefix === "" ? path : `${prefix}.${path}`;
          const cellAt = { ...where, path: full };
          return [getPath(fromDocument ? document : item, path, cellAt), cellAt];
        });
        for (const child of children) yield* withChildren(child, item, prefix);
      }
    };
    for (const record of file.records) {
      if (!isFileRecord(record) && record.parent === undefined) {
        yield* withChildren(record, document, "");
      }
    }
  }
  for (const record of file.records) {
    if (record.placement === "file-end") yield fileRecord(record);
  }
}

/** One record, its cells written from the value that `find` gives for each column. */
function cellsOf<C extends Column>(
  record: RecordType<C>,
  where: Position,
  find: (column: C, where: Position) => [unknown, Position],
): RenderedRecord<C> {
  const cellWhere: Position[] = [];
  const cells = record.columns.map((column) => {
    const at: Position = { ...where, column: column.name };
    if (column.value !== undefined) {
      cellWhere.push(at);
      return formatCell(column, undefined, at);
    }
    const [value, valueAt] = find(column, at);
    cellWhere.push(valueAt);
    return formatCell(column, value, valueAt);
  });
  return { record, cells, where, cellWhere };
}

/** The value a column holds, read back as the document has it; undefined for nothing. */
export function parseCell(column: Column, text: string, where: Position): JsonValue | undefined {
  if (column.value !== undefined) {
    if (text !== column.value) {
      throw new FormatError(
        `${shown(text)} found where the format expects ${shown(column.value)}`,
        where,
      );
    }
    return undefined;
  }
  if (column.count !== undefined) return parseInteger(text, column, where);
  if (text === "" || text === column.emptyAs) {
    if (column.required) throw new FormatError("is required but empty", where);
    return undefined;
  }
  if (column.type === "decimal") return parseDecimal(text, column, where);
  if (column.type === "integer") return parseInteger(text, column, where);
  if (column.date !== undefined) return parseDate(text, column.date, where);
  if (column.type === "boolean") {
    if (text === "true" || text === "1") return true;
    if (text === "false" || text === "0") return false;
    throw new FormatError(`${shown(text)} is not true or false`, where);
  }
  return text;
}

/**
 * `parseCell` with a position made only for an error: making one counts the characters of the line
 * and the bytes of the file before it, which must not be done for each cell of a large file (#703).
 */
export function parseCellAt(
  column: Column,
  text: string,
  where: () => Position,
): JsonValue | undefined {
  try {
    return parseCell(column, text, {});
  } catch (error) {
    if (error instanceof FormatError) throw new FormatError(error.reason, where());
    throw error;
  }
}

/** One record found in a file, cut into the text of its columns. */
export interface ReadRecord<C extends Column> {
  readonly record: RecordType<C>;
  readonly cells: string[];
  /** Line of the file where it starts, from 1. */
  readonly line: number;
  /** Position of the record, and of each of its cells. Each is made when it is asked for. */
  readonly where: Position;
  cellWhere(index: number): Position;
}

/** The most records that a file may have, unless the one who reads it says another number. */
export const MAX_RECORDS = 200_000;

/** What a reader refuses to go beyond, whatever the format. */
export interface ReadLimits {
  /** Records in one file, the header line and blank lines left out. Default: MAX_RECORDS. */
  maxRecords?: number;
  /**
   * Documents in one file. The reader stops at the first one too many, before it makes an object of
   * it. Default: as many as there are records.
   */
  maxDocuments?: number;
  /** Values in one file, empty ones left out. Default: MAX_FILE_VALUES. */
  maxValues?: number;
}

/** How many records of some types a file says it holds, to check once they are all read. */
interface Claim {
  counted: readonly string[];
  value: number;
  /** Made for an error only, as every position: going back in a file counts its bytes again. */
  where: () => Position;
}

/** The part of a document that one file holds. */
interface Part {
  document: JsonObject;
  /** The values that every record of the document repeats, by path. */
  values: Map<string, JsonValue>;
  /** The values that tell this document from the next one in its file (see groupKeys). */
  group: Map<string, JsonValue | undefined>;
  where: Position;
  /** Records read for this document, by type, and what it says of them; none without a count. */
  counts: Map<string, number> | undefined;
  claims: Claim[] | undefined;
  /** Whether its record at the end of the document was read. */
  ended: boolean;
}

const show = (value: JsonValue | undefined) => {
  if (value === undefined) return "nothing";
  return typeof value === "string" ? shown(value) : JSON.stringify(value);
};

const increment = (counts: Map<string, number>, name: string) =>
  counts.set(name, (counts.get(name) ?? 0) + 1);

/** Refuses a count that is not the one of the records read: the file was cut, or changed. */
function checkClaims(claims: readonly Claim[], counts: ReadonlyMap<string, number>, of: string) {
  for (const { counted, value, where } of claims) {
    const found = sumOf(counts, counted);
    if (found !== value) {
      throw new FormatError(
        `says ${value} records of type ${counted.join(" or ")}, and the ${of} has ${found}: it may be incomplete`,
        where(),
      );
    }
  }
}

/** Turns the records of one file into the parts of documents it holds, in order. */
export class FileAssembler<C extends Column> {
  readonly parts: Part[] = [];
  readonly #file: RecordFile<C>;
  readonly #documentRecord: RecordType<C> | undefined;
  readonly #documentEnd: RecordType<C> | undefined;
  readonly #seen = new Map<string, Position>();
  readonly #counts = new Map<string, number>();
  /** What the records written once for the file hold, and where. */
  readonly #fileValues: { path: string; value: JsonValue; where: () => Position }[] = [];
  readonly #fileClaims: Claim[] = [];
  /** Whether the format counts the records of each document. */
  readonly #countsDocuments: boolean;
  /** The last item of each record type in the document being read, and the one that holds it. */
  readonly #open = new Map<string, { item: JsonObject; holder: JsonObject }>();
  readonly #parents: ReadonlyMap<string, string | undefined>;
  readonly #maxRecords: number;
  readonly #maxDocuments: number;
  readonly #maxValues: number;
  #records = 0;
  #values = 0;

  constructor(
    file: RecordFile<C>,
    {
      maxRecords = MAX_RECORDS,
      maxDocuments = Number.POSITIVE_INFINITY,
      maxValues = MAX_FILE_VALUES,
    }: ReadLimits = {},
  ) {
    this.#maxValues = maxValues;
    this.#maxRecords = maxRecords;
    this.#maxDocuments = maxDocuments;
    this.#countsDocuments = file.records.some(
      (record) => !isFileRecord(record) && record.columns.some((column) => column.count),
    );
    this.#file = file;
    this.#parents = new Map(file.records.map(({ name, parent }) => [name, parent]));
    this.#documentRecord = documentRecord(file);
    this.#documentEnd = file.records.find((record) => record.placement === "document-end");
  }

  add(read: ReadRecord<C>): void {
    const { record } = read;
    this.#records++;
    if (this.#records > this.#maxRecords) {
      throw new TooLargeError("maxRecords", this.#maxRecords, read.where);
    }
    this.#checkPlace(record, read);
    increment(this.#counts, record.name);
    const values = new Map<string, JsonValue>();
    const parsed = new Map<number, JsonValue>();
    const claims: Claim[] = [];
    const item: JsonObject = {};
    record.columns.forEach((column, index) => {
      const where = () => read.cellWhere(index);
      const value = parseCellAt(column, read.cells[index] ?? "", where);
      if (value === undefined) return;
      this.#values++;
      if (this.#values > this.#maxValues) {
        throw new TooLargeError("maxValues", this.#maxValues, where());
      }
      if (column.count !== undefined) {
        claims.push({ counted: column.count, value: value as number, where });
        return;
      }
      parsed.set(index, value);
      if (isFileRecord(record)) {
        this.#fileValues.push({ path: column.field as string, value, where });
      } else if (record.source === undefined && column.field !== undefined)
        values.set(column.field, value);
      else if (column.documentField !== undefined) values.set(column.documentField, value);
      else if (column.field !== undefined) setPath(item, column.field, value);
    });
    if (isFileRecord(record)) {
      this.#fileClaims.push(...claims);
      return;
    }

    // A record that belongs to another one is in its document, whatever its values are: one that
    // says another document than its parent is refused below, where its values are shared.
    const keys = record.parent === undefined ? groupKeys(record) : [];
    const group = new Map(keys.map(({ key, column }) => [key, parsed.get(column)]));
    let part = this.parts[this.parts.length - 1];
    if (record.source === undefined && record.placement === undefined) {
      part = this.#start(values, group, read.where);
    } else if (!part) {
      if (this.#documentRecord) {
        throw new FormatError(
          `comes before any ${this.#documentRecord.name} record, which starts a document`,
          read.where,
        );
      }
      part = this.#start(values, group, read.where);
    } else if (
      !this.#documentRecord &&
      [...group].some(([key, value]) => part?.group.has(key) && part.group.get(key) !== value)
    ) {
      part = this.#start(values, group, read.where);
    } else {
      if (part.ended) {
        throw new FormatError(
          `comes after the ${this.#documentEnd?.name} record, which ends the document`,
          read.where,
        );
      }
      // A record type seen for the first time in this document adds its own keys.
      for (const [key, value] of group) if (!part.group.has(key)) part.group.set(key, value);
      for (const [path, value] of values) this.#share(part, path, value, () => read.where);
    }
    if (part.counts) increment(part.counts, record.name);
    part.claims?.push(...claims);
    if (record.placement === "document-end") part.ended = true;
    if (record.source !== undefined) {
      const holder = this.#holderOf(record, part, read);
      this.#list(holder, record.source).push(item);
      this.#open.set(record.name, { item, holder });
    }
  }

  /** What holds the list of a record: the document, or the last record that it may belong to. */
  #holderOf(record: RecordType<C>, part: Part, read: ReadRecord<C>): JsonObject {
    if (record.parent === undefined) return part.document;
    const found = this.#open.get(record.parent);
    // The batch of the line before is not one of this line: each one is held by the last of its
    // parents, up to the document.
    let held = found;
    let name = this.#parents.get(record.parent);
    while (held !== undefined && name !== undefined) {
      const above = this.#open.get(name);
      held = above?.item === held.holder ? above : undefined;
      name = this.#parents.get(name);
    }
    if (found !== undefined && held !== undefined) return found.item;
    throw new FormatError(
      `has no ${record.parent} record before it in its document, which it belongs to`,
      read.where,
    );
  }

  /**
   * Call once every record of the file was added: checks that the records that end the last
   * document and the file are there, that the counts are right, and gives each document what the
   * file says once for all.
   */
  finish(): void {
    this.#endPart();
    for (const record of this.#file.records) {
      if (isFileRecord(record) && !this.#counts.has(record.name)) {
        throw new FormatError(
          `is missing at the ${record.placement === "file-start" ? "start" : "end"} of the file, which may be incomplete`,
          { file: this.#file.name, record: record.name },
        );
      }
    }
    checkClaims(this.#fileClaims, this.#counts, "file");
    for (const part of this.parts) {
      for (const { path, value, where } of this.#fileValues) {
        this.#share(part, path, value, where);
      }
    }
  }

  /** The records written once per file have their place: nothing before the first, or after. */
  #checkPlace(record: RecordType<C>, read: ReadRecord<C>): void {
    const end = this.#file.records.find((other) => other.placement === "file-end");
    if (end && this.#counts.has(end.name)) {
      throw new FormatError(`comes after the ${end.name} record, which ends the file`, read.where);
    }
    const start = this.#file.records.find((other) => other.placement === "file-start");
    if (start && (record === start) === this.#counts.has(start.name)) {
      throw new FormatError(
        record === start
          ? "starts the file, and comes a second time"
          : `comes before the ${start.name} record, which starts the file`,
        read.where,
      );
    }
  }

  /** Sets a value that the records of a document repeat, refusing two that differ. */
  #share(part: Part, path: string, value: JsonValue, where: () => Position): void {
    const known = part.values.get(path);
    if (known === undefined) {
      part.values.set(path, value);
      setPath(part.document, path, value);
    } else if (known !== value) {
      throw new FormatError(
        `${path} is ${show(value)}, but the document it belongs to has ${show(known)}`,
        where(),
      );
    }
  }

  /** Checks the document that ends where the next one starts, or at the end of the file. */
  #endPart(): void {
    const part = this.parts[this.parts.length - 1];
    if (!part) return;
    if (this.#documentEnd && !part.ended) {
      throw new FormatError(
        `starts a document that no ${this.#documentEnd.name} record ends: it may be incomplete`,
        part.where,
      );
    }
    if (part.claims && part.counts) checkClaims(part.claims, part.counts, "document");
  }

  #start(
    values: Map<string, JsonValue>,
    group: Map<string, JsonValue | undefined>,
    where: Position,
  ): Part {
    this.#endPart();
    this.#open.clear();
    if (this.parts.length >= this.#maxDocuments) {
      throw new TooLargeError("maxDocuments", this.#maxDocuments, where);
    }
    const document: JsonObject = {};
    for (const [path, value] of values) setPath(document, path, value);
    if (!this.#documentRecord) {
      // Without a record that opens each document, a document is a run of records repeating the
      // same values: a run that comes back later would silently become a second document.
      const key = JSON.stringify([...group].sort(([a], [b]) => (a < b ? -1 : 1)));
      const earlier = this.#seen.get(key);
      if (earlier) {
        throw new FormatError(
          `continues the document that started at line ${earlier.line}, after another document: its records must follow each other`,
          where,
        );
      }
      this.#seen.set(key, where);
    }
    const part: Part = {
      document,
      values,
      group,
      where,
      counts: this.#countsDocuments ? new Map() : undefined,
      claims: this.#countsDocuments ? [] : undefined,
      ended: false,
    };
    this.parts.push(part);
    return part;
  }

  #list(document: JsonObject, source: string): JsonValue[] {
    const existing = getPath(document, source, {});
    if (Array.isArray(existing)) return existing;
    const list: JsonValue[] = [];
    setPath(document, source, list);
    return list;
  }

  get file(): RecordFile<C> {
    return this.#file;
  }
}

/** The records of each file, as the reader of its format finds them, put into documents. */
export function assemble<C extends Column, F extends RecordFile<C>>(
  formatFiles: readonly F[],
  files: Readonly<Record<string, Uint8Array>>,
  read: (file: F, bytes: Uint8Array) => Iterable<ReadRecord<C>>,
  limits: ReadLimits,
): JsonObject[] {
  for (const name of Object.keys(files)) {
    if (!formatFiles.some((file) => file.name === name)) {
      throw new FormatError("is not a file of this format", { file: name });
    }
  }
  const assemblers = formatFiles.map((file) => {
    const bytes = Object.hasOwn(files, file.name) ? files[file.name] : undefined;
    if (!bytes) throw new FormatError("is missing", { file: file.name });
    const assembler = new FileAssembler<C>(file, limits);
    for (const record of read(file, bytes)) assembler.add(record);
    assembler.finish();
    return assembler;
  });
  return joinFiles(assemblers);
}

/**
 * Puts together the parts of each document that several files hold, matched by the document
 * fields that every file carries. A file whose first record type opens each document must hold
 * every document; a file of items only holds nothing for a document without items.
 */
function joinFiles<C extends Column>(assemblers: FileAssembler<C>[]): JsonObject[] {
  const opening = (assembler: FileAssembler<C>) => documentRecord(assembler.file) !== undefined;
  const primary = assemblers.find(opening) ?? assemblers[0];
  if (!primary) return [];
  if (assemblers.length === 1) return primary.parts.map((part) => part.document);

  const pathsOf = (assembler: FileAssembler<C>) =>
    new Set(
      assembler.file.records.flatMap((record) =>
        isFileRecord(record) ? [] : documentPaths(record),
      ),
    );
  const shared = [...pathsOf(primary)].filter((path) =>
    assemblers.every((assembler) => pathsOf(assembler).has(path)),
  );
  const keyOf = (part: Part) => JSON.stringify(shared.map((path) => part.values.get(path) ?? null));
  const describe = (part: Part) =>
    shared.map((path) => `${path} ${show(part.values.get(path))}`).join(", ");
  const indexes = assemblers.map((assembler) => {
    const byKey = new Map<string, Part>();
    for (const part of assembler.parts) {
      const earlier = byKey.get(keyOf(part));
      if (earlier) {
        throw new FormatError(
          `holds a second document with ${describe(part)}, after line ${earlier.where.line}`,
          part.where,
        );
      }
      byKey.set(keyOf(part), part);
    }
    return byKey;
  });

  const documents = primary.parts.map((part) => {
    const key = keyOf(part);
    const document = part.document;
    assemblers.forEach((assembler, i) => {
      if (assembler === primary) return;
      const byKey = indexes[i] as Map<string, Part>;
      const other = byKey.get(key);
      if (!other) {
        if (!opening(assembler)) return;
        throw new FormatError(
          `the document with ${describe(part)} has no record in file ${assembler.file.name}`,
          part.where,
        );
      }
      byKey.delete(key);
      for (const [path, value] of other.values) {
        const known = part.values.get(path);
        if (known !== undefined && known !== value) {
          throw new FormatError(
            `${path} is ${show(value)} here and ${show(known)} in file ${primary.file.name}`,
            other.where,
          );
        }
        part.values.set(path, value);
        setPath(document, path, value);
      }
      for (const record of assembler.file.records) {
        if (record.source === undefined || record.parent !== undefined) continue;
        const list = getPath(other.document, record.source, {});
        if (list !== undefined) setPath(document, record.source, list as JsonValue);
      }
    });
    return document;
  });
  assemblers.forEach((assembler, i) => {
    if (assembler === primary) return;
    for (const part of (indexes[i] as Map<string, Part>).values()) {
      throw new FormatError(
        `the document with ${describe(part)} is not in file ${primary.file.name}`,
        part.where,
      );
    }
  });
  return documents;
}
