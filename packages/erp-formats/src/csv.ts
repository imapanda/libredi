import {
  decode,
  describeCharacter,
  encode,
  firstUnencodable,
  refuseBomLike,
  type TextEncoding,
} from "./encoding.ts";
import { FormatError, type Position } from "./errors.ts";
import {
  type Column,
  type ColumnConfig,
  checkRecordFiles,
  normalizeColumn,
  type RecordFile,
  type RecordType,
  type Tolerances,
  throwIfAny,
  type ValueDefaults,
  validateSchema,
} from "./layout.ts";
import { assemble, fromFileText, type ReadRecord, renderRecords, toFileText } from "./records.ts";
import type { DecimalMark, JsonObject } from "./values.ts";

/**
 * What a text value that a spreadsheet would read as a formula becomes: `quote` (the default) puts
 * an apostrophe in front of it, `reject` refuses the document, `none` writes it as it is, for an ERP
 * that never opens the files in a spreadsheet.
 */
export type FormulaGuard = "quote" | "reject" | "none";

/**
 * A text value that starts, after any apostrophes, with a character a spreadsheet reads as the
 * start of a formula (OWASP, "CSV injection"). The apostrophes are counted so that writing and
 * reading stay exact: `'=x` is written `''=x` and read back as `'=x`.
 */
const FORMULA = /^'*[=+\-@\t\r]/;

/** Applies the guard of a format to a text value about to be written. */
export function guardFormula(guard: FormulaGuard, text: string, where: Position): string {
  if (guard === "none" || !FORMULA.test(text)) return text;
  if (guard === "quote") return `'${text}`;
  throw new FormatError(
    `starts with ${describeCharacter(text, text.search(/[^']/))}, which a spreadsheet would read as a formula; the format refuses it (formulaGuard: reject)`,
    where,
  );
}

/**
 * The text value a guarded cell held before `quote`: one apostrophe less, and only in front of
 * apostrophes and then a character that starts a formula (`'=1+1`, `''@x`). Anything else is kept:
 * `'s-Hertogenbosch` stays as it is.
 */
export function unguardFormula(text: string): string {
  return text.startsWith("'") && FORMULA.test(text) ? text.slice(1) : text;
}

/** Whether the guard applies to a column: text from the document, not a constant or a number. */
export const isGuarded = (column: Column): boolean =>
  column.type === "string" && column.value === undefined;

/** A CSV file of a format, with its defaults filled in. */
export interface CsvFile extends RecordFile {
  header: boolean;
  /** Reading: columns are found by the names of the header line, whatever their order. */
  columnsByName: boolean;
}

/** A CSV format, checked and with its defaults filled in: see contracts/erp-formats. */
export interface CsvFormat extends Tolerances {
  format: "csv";
  name?: string;
  encoding: TextEncoding;
  bom: boolean;
  lineEnding: "crlf" | "lf";
  separator: string;
  quote: string;
  quoting: "minimal" | "all" | "none";
  decimalMark: DecimalMark;
  /** Whether every line ends with the separator, after its last value. */
  trailingSeparator: boolean;
  /** Reading: whether spaces around a value are padding, not part of it. */
  trimValues: boolean;
  formulaGuard: FormulaGuard;
  /**
   * Whether a reader removes the apostrophe that `quote` put in front of a formula. Off by
   * default: the files Libredi reads are written by the ERP, whose values are kept as they are.
   */
  unquoteFormulaGuard: boolean;
  files: CsvFile[];
}

/** A file written by a renderer. */
export interface RenderedFile {
  name: string;
  bytes: Uint8Array;
}

interface CsvConfig extends Partial<Omit<CsvFormat, "files">>, ValueDefaults {
  files: {
    name: string;
    header?: boolean;
    columnsByName?: boolean;
    records: (Omit<RecordType, "columns"> & { columns: ColumnConfig[] })[];
  }[];
}

/**
 * Checks a CSV format configuration (parsed from JSON or YAML) against its schema and the rules
 * a schema cannot say, and fills in the defaults. Throws a LayoutError listing every problem.
 */
export function loadCsvFormat(config: unknown): CsvFormat {
  throwIfAny(validateSchema("csv", config));
  const raw = config as CsvConfig;
  const format: CsvFormat = {
    format: "csv",
    ...(raw.name === undefined ? {} : { name: raw.name }),
    encoding: raw.encoding ?? "utf-8",
    bom: raw.bom ?? false,
    lineEnding: raw.lineEnding ?? "crlf",
    separator: raw.separator ?? ",",
    quote: raw.quote ?? '"',
    quoting: raw.quoting ?? "minimal",
    decimalMark: raw.decimalMark ?? ".",
    blankLines: raw.blankLines ?? "error",
    shortRecords: raw.shortRecords ?? "error",
    trailingSeparator: raw.trailingSeparator ?? false,
    trimValues: raw.trimValues ?? false,
    formulaGuard: raw.formulaGuard ?? "quote",
    unquoteFormulaGuard: raw.unquoteFormulaGuard ?? false,
    files: raw.files.map((file) => ({
      name: file.name,
      header: file.header ?? false,
      columnsByName: file.columnsByName ?? false,
      records: file.records.map((record) => ({
        ...record,
        columns: record.columns.map((column) => normalizeColumn(column, raw)),
      })),
    })),
  };
  const problems = checkRecordFiles(format.files, (_record, index) => String(index), raw);
  if (format.bom && format.encoding !== "utf-8") {
    problems.push({ path: "/bom", message: "a byte order mark exists in UTF-8 only" });
  }
  if (format.separator === format.quote) {
    problems.push({ path: "/quote", message: "must differ from the separator" });
  }
  format.files.forEach((file, f) => {
    if (file.columnsByName && !file.header) {
      problems.push({
        path: `/files/${f}/columnsByName`,
        message: "needs a header line (header: true), which names the columns",
      });
    }
    if (!format.trimValues) return;
    file.records.forEach((record, r) => {
      record.columns.forEach((column, c) => {
        for (const key of ["value", "emptyAs"] as const) {
          const text = column[key];
          if (text !== undefined && trimSpaces(text) !== text) {
            problems.push({
              path: `/files/${f}/records/${r}/columns/${c}/${key}`,
              message: "starts or ends with a space, which a reader drops (trimValues)",
            });
          }
        }
      });
    });
  });
  throwIfAny(problems);
  return format;
}

/** A text without the spaces around it: spaces only, and linear whatever the text. */
function trimSpaces(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === " ") start++;
  while (end > start && text[end - 1] === " ") end--;
  return text.slice(start, end);
}

/** The text of a value as the format writes it in a cell, before the quotes. */
function cellText(format: CsvFormat, column: Column, cell: string, where: Position): string {
  // What stands for no value is the format's own text, not a value of the document.
  if (column.value !== undefined || cell === "" || cell === column.emptyAs) return cell;
  if (column.type !== "string") return toFileText(column, cell, where);
  if (format.trimValues && trimSpaces(cell) !== cell) {
    throw new FormatError(
      `${JSON.stringify(cell)} starts or ends with a space, which a reader would drop (trimValues)`,
      where,
    );
  }
  const text = guardFormula(format.formulaGuard, cell, where);
  if (text === column.emptyAs) {
    throw new FormatError(
      `would be written ${JSON.stringify(text)}, which stands for no value (emptyAs)`,
      where,
    );
  }
  return text;
}

function escapeValue(format: CsvFormat, text: string, where: Position): string {
  const { separator, quote, quoting } = format;
  const bad = firstUnencodable(text, format.encoding);
  if (bad >= 0) {
    throw new FormatError(
      `${describeCharacter(text, bad)} cannot be written in ${format.encoding}`,
      where,
    );
  }
  const special = text.includes(separator) || text.includes("\r") || text.includes("\n");
  if (quoting === "none") {
    if (special) {
      throw new FormatError(
        `${JSON.stringify(text)} holds the separator or a line break, and the format never quotes`,
        where,
      );
    }
    return text;
  }
  if (quoting === "all" || special || text.includes(quote)) {
    return `${quote}${text.replaceAll(quote, quote + quote)}${quote}`;
  }
  return text;
}

/**
 * Writes documents (canonical documents, or what an outbound mapping gives) to the files of a
 * CSV format, in the order of the format. Each file holds the records of every document.
 */
export function renderCsv(format: CsvFormat, documents: readonly unknown[]): RenderedFile[] {
  const eol = format.lineEnding === "crlf" ? "\r\n" : "\n";
  return format.files.map((file) => {
    const lines: string[] = [];
    const add = (cells: string[], where: (index: number) => Position) => {
      const line = cells.map((cell, index) => escapeValue(format, cell, where(index)));
      // A record of one empty value would be an empty line, which a reader refuses.
      if (line.length === 1 && line[0] === "") {
        if (format.quoting === "none") {
          throw new FormatError("would be an empty line, and the format never quotes", where(0));
        }
        line[0] = format.quote + format.quote;
      }
      if (format.trailingSeparator) line.push("");
      lines.push(line.join(format.separator));
    };
    if (file.header) {
      const columns = (file.records[0] as RecordType).columns;
      add(
        columns.map((column) => column.name),
        (index) => ({ file: file.name, line: 1, column: columns[index]?.name ?? "" }),
      );
    }
    for (const rendered of renderRecords(file, documents)) {
      const where = (index: number) => rendered.cellWhere[index] ?? rendered.where;
      const columns = rendered.record.columns;
      const cells = rendered.cells.map((cell, index) =>
        cellText(format, columns[index] as Column, cell, where(index)),
      );
      if (format.blankLines === "skip" && cells.every((cell) => trimSpaces(cell) === "")) {
        throw new FormatError(
          "holds no value: a reader would skip the line (blankLines: skip)",
          rendered.where,
        );
      }
      add(cells, where);
    }
    const text = lines.length === 0 ? "" : lines.join(eol) + eol;
    refuseBomLike(text, format.encoding, { file: file.name, line: 1, character: 1 });
    return { name: file.name, bytes: encode(text, format.encoding, format.bom) };
  });
}

/** One line of a CSV file cut into values, with the index of each value in the text. */
interface Row {
  cells: string[];
  starts: number[];
  line: number;
  /** Line and index in the text where each value starts (a quoted value can span lines). */
  lines: number[];
  lineStarts: number[];
  /** Where the record ends: index in the text, and the line it is on. */
  end: { index: number; line: number; lineStart: number };
}

/** More values than any record has: a line of separators must not fill the memory. */
const MAX_VALUES = 10_000;

/** Cuts the text of a CSV file into rows, refusing anything RFC 4180 does not allow. */
function* parseRows(
  text: string,
  format: CsvFormat,
  at: (index: number, line: number, lineStart: number) => Position,
): Generator<Row> {
  const { separator } = format;
  const quote = format.quoting === "none" ? undefined : format.quote;
  let index = 0;
  let line = 1;
  let lineStart = 0;
  while (index < text.length) {
    const end = { index, line, lineStart };
    const row: Row = { cells: [], starts: [], line, lines: [], lineStarts: [], end };
    for (;;) {
      if (row.cells.length === MAX_VALUES) {
        throw new FormatError(`has more than ${MAX_VALUES} values`, at(index, line, lineStart));
      }
      row.starts.push(index);
      row.lines.push(line);
      row.lineStarts.push(lineStart);
      let value = "";
      if (quote !== undefined && text[index] === quote) {
        const opening = at(index, line, lineStart);
        index++;
        for (;;) {
          const next = text.indexOf(quote, index);
          if (next < 0) throw new FormatError("a quoted value is never closed", opening);
          const chunk = text.slice(index, next);
          for (let i = chunk.indexOf("\n"); i >= 0; i = chunk.indexOf("\n", i + 1)) {
            line++;
            lineStart = index + i + 1;
          }
          value += chunk;
          index = next + 1;
          if (text[index] !== quote) break;
          value += quote;
          index++;
        }
        const after = text[index];
        if (after !== undefined && after !== separator && after !== "\r" && after !== "\n") {
          throw new FormatError(
            `${describeCharacter(text, index)} follows a closing quote; expected the separator or the end of the line`,
            at(index, line, lineStart),
          );
        }
      } else {
        const start = index;
        while (index < text.length) {
          const char = text[index];
          if (char === separator || char === "\n" || char === "\r") break;
          if (char === quote) {
            throw new FormatError(
              "a quote inside a value that does not start with one; quote the whole value and double the quote",
              at(index, line, lineStart),
            );
          }
          index++;
        }
        value = text.slice(start, index);
      }
      row.cells.push(value);
      const char = text[index];
      if (char === separator) {
        index++;
        continue;
      }
      row.end = { index, line, lineStart };
      if (char === "\r") {
        if (text[index + 1] !== "\n") {
          throw new FormatError(
            "a carriage return not followed by a line feed",
            at(index, line, lineStart),
          );
        }
        index++;
      }
      if (index < text.length) index++;
      line++;
      lineStart = index;
      break;
    }
    yield row;
  }
}

function matchRecord(file: CsvFile, row: Row, where: Position): RecordType {
  const records = file.records;
  if (records.length === 1) return records[0] as RecordType;
  const found = records.find((record) =>
    record.columns.every(
      (column, index) => column.value === undefined || row.cells[index] === column.value,
    ),
  );
  if (found) return found;
  const expected = records.map((record) => {
    const codes = record.columns.flatMap((column, index) =>
      column.value === undefined ? [] : [`"${column.value}" in value ${index + 1}`],
    );
    return `${codes.join(" and ")} for ${record.name}`;
  });
  throw new FormatError(`matches no record type: expected ${expected.join(", or ")}`, where);
}

/**
 * Reads one file of a CSV format into its records, in the order of the file, without making
 * documents of them: each record has its type and the text of each of its columns, as written.
 * Stops at the first thing the format does not allow, with a FormatError and its position.
 */
export function* readCsvRecords(
  format: CsvFormat,
  file: CsvFile,
  bytes: Uint8Array,
): Generator<ReadRecord<Column>> {
  const { text, offsetOf } = decode(bytes, format.encoding, file.name);
  const at = (index: number, line: number, lineStart: number): Position => ({
    file: file.name,
    line,
    character: [...text.slice(lineStart, index)].length + 1,
    offset: offsetOf(index),
  });
  const byName = file.columnsByName;
  const named = file.records[0] as RecordType;
  /** Where each column of the format is in a line: its own place, or the one of its name. */
  let places: readonly number[] | undefined;
  let headerLength = 0;
  let headerRead = !file.header;
  for (const row of parseRows(text, format, at)) {
    const cellAt = (index: number) =>
      index < row.starts.length
        ? at(row.starts[index] ?? 0, row.lines[index] ?? row.line, row.lineStarts[index] ?? 0)
        : at(row.end.index, row.end.line, row.end.lineStart);
    const where = cellAt(0);
    if (format.blankLines === "skip" && row.cells.every((cell) => trimSpaces(cell) === "")) {
      continue;
    }
    if (
      row.cells.length === 1 &&
      row.cells[0] === "" &&
      text[row.starts[0] ?? 0] !== format.quote
    ) {
      throw new FormatError("is empty", {
        file: file.name,
        line: row.line,
        character: 1,
        offset: where.offset ?? 0,
      });
    }
    let found = format.trimValues ? row.cells.map(trimSpaces) : row.cells;
    if (format.trailingSeparator) {
      if (found.length < 2 || found[found.length - 1] !== "") {
        throw new FormatError(
          "does not end with the separator, as the format says every line does (trailingSeparator)",
          at(row.end.index, row.end.line, row.end.lineStart),
        );
      }
      found = found.slice(0, -1);
    }
    if (!headerRead) {
      headerRead = true;
      headerLength = found.length;
      if (byName) places = placesByName(named, found, cellAt);
      else checkHeader(named, found, cellAt);
      continue;
    }
    const record = matchRecord(file, { ...row, cells: found }, where);
    const length = byName ? headerLength : record.columns.length;
    if (found.length > length || (found.length < length && format.shortRecords === "error")) {
      const extra = found.length === length + 1 && found[length] === "";
      const hint = extra
        ? "; if every line ends with the separator, the format says so with trailingSeparator: true"
        : found.length < length
          ? "; shortRecords: accept reads a line that stops early"
          : "";
      throw new FormatError(
        byName
          ? `has ${found.length} values, the header ${length} names${hint}`
          : `has ${found.length} values, record type ${record.name} has ${length} columns${hint}`,
        { ...where, record: record.name },
      );
    }
    const cellWhere = (index: number): Position => ({
      ...cellAt(places?.[index] ?? index),
      record: record.name,
      column: record.columns[index]?.name ?? "",
    });
    yield {
      record,
      cells: record.columns.map((column, index) => {
        const cell = found[places?.[index] ?? index] ?? "";
        if (column.value !== undefined || cell === "" || cell === column.emptyAs) return cell;
        if (column.type !== "string") return fromFileText(column, cell, () => cellWhere(index));
        return format.unquoteFormulaGuard ? unguardFormula(cell) : cell;
      }),
      where: { ...where, record: record.name },
      cellWhere,
    };
  }
  if (!headerRead) {
    throw new FormatError("the header line is missing", { file: file.name, line: 1, offset: 0 });
  }
}

/** Checks a header line that names the columns of the format, in their order. */
function checkHeader(
  record: RecordType,
  names: readonly string[],
  at: (index: number) => Position,
): void {
  const { columns } = record;
  columns.forEach((column, index) => {
    if (names[index] !== column.name) {
      throw new FormatError(
        `the header has ${JSON.stringify(names[index] ?? "nothing")} where the format expects ${JSON.stringify(column.name)}`,
        at(Math.min(index, names.length - 1)),
      );
    }
  });
  if (names.length > columns.length) {
    throw new FormatError(
      `the header has ${names.length} names, the format ${columns.length}`,
      at(columns.length),
    );
  }
}

/** Where the header line puts each column of the format. Names it does not know are left out. */
function placesByName(
  record: RecordType,
  names: readonly string[],
  at: (index: number) => Position,
): number[] {
  return record.columns.map((column) => {
    const place = names.indexOf(column.name);
    if (place < 0) {
      throw new FormatError(`the header has no ${JSON.stringify(column.name)}`, at(0));
    }
    const second = names.indexOf(column.name, place + 1);
    if (second >= 0) {
      throw new FormatError(`the header has ${JSON.stringify(column.name)} twice`, at(second));
    }
    return place;
  });
}

/**
 * Reads the files of a CSV format back into documents, one per document they hold, in the order
 * of the first file. `files` maps the name of each file of the format to its bytes. Anything the
 * format does not allow is an error with its position; nothing is guessed.
 */
export function readCsv(
  format: CsvFormat,
  files: Readonly<Record<string, Uint8Array>>,
): JsonObject[] {
  return assemble<Column, CsvFile>(format.files, files, (file, bytes) =>
    readCsvRecords(format, file, bytes),
  );
}
