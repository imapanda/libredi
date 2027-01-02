import type { RenderedFile } from "./csv.ts";
import { widthOf } from "./dates.ts";
import {
  decode,
  describeCharacter,
  encode,
  firstUnencodable,
  isUnicode,
  refuseBomLike,
  type TextEncoding,
  unwritableProblem,
} from "./encoding.ts";
import { FormatError, type LayoutProblem, type Position, shown } from "./errors.ts";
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
import {
  assemble,
  type ReadLimits,
  type ReadRecord,
  renderRecords,
  standsForNothing,
  toFileText,
} from "./records.ts";
import { type DecimalMark, isBlank, type JsonObject, withMark } from "./values.ts";

/** A column of a fixed-width record, with its defaults filled in. */
export interface FixedColumn extends Column {
  width: number;
  align: "left" | "right";
  pad: string;
  impliedDecimals: boolean;
  overflow: "error" | "truncate";
}

/** A fixed-width format, checked and with its defaults filled in: see contracts/erp-formats. */
export interface FixedWidthFormat extends Tolerances {
  format: "fixed-width";
  name?: string;
  encoding: TextEncoding;
  bom: boolean;
  lineEnding: "crlf" | "lf";
  decimalMark: DecimalMark;
  files: RecordFile<FixedColumn>[];
}

type FixedColumnConfig = ColumnConfig &
  Pick<FixedColumn, "width"> &
  Partial<Pick<FixedColumn, "align" | "pad" | "impliedDecimals" | "overflow">>;

interface FixedWidthConfig extends Partial<Omit<FixedWidthFormat, "files">>, ValueDefaults {
  files: {
    name: string;
    records: (Omit<RecordType, "columns"> & { columns: FixedColumnConfig[] })[];
  }[];
}

/** Where each column of a record starts, in characters from 0. */
const starts = (record: RecordType<FixedColumn>): number[] => {
  let start = 0;
  return record.columns.map((column) => {
    const at = start;
    start += column.width;
    return at;
  });
};

const lengthOf = (record: RecordType<FixedColumn>) =>
  record.columns.reduce((total, column) => total + column.width, 0);

/**
 * Checks a fixed-width format configuration (parsed from JSON or YAML) against its schema and
 * the rules a schema cannot say, and fills in the defaults. Throws a LayoutError.
 */
export function loadFixedWidthFormat(config: unknown): FixedWidthFormat {
  throwIfAny(validateSchema("fixed-width", config));
  const raw = config as FixedWidthConfig;
  const format: FixedWidthFormat = {
    format: "fixed-width",
    ...(raw.name === undefined ? {} : { name: raw.name }),
    encoding: raw.encoding ?? "utf-8",
    bom: raw.bom ?? false,
    lineEnding: raw.lineEnding ?? "crlf",
    decimalMark: raw.decimalMark ?? ".",
    blankLines: raw.blankLines ?? "error",
    shortRecords: raw.shortRecords ?? "error",
    files: raw.files.map((file) => ({
      name: file.name,
      records: file.records.map((record) => ({
        ...record,
        columns: record.columns.map((column) => {
          const normalized = normalizeColumn(column, raw);
          const number = normalized.type === "integer" || normalized.type === "decimal";
          return {
            ...normalized,
            width: column.width,
            align: column.align ?? (number ? "right" : "left"),
            pad: column.pad ?? " ",
            impliedDecimals: column.impliedDecimals ?? false,
            overflow: column.overflow ?? "error",
          };
        }),
      })),
    })),
  };
  const problems: LayoutProblem[] = checkRecordFiles(
    format.files,
    (record, index) => `${starts(record)[index]}+${record.columns[index]?.width}`,
    withoutIdleMarks(raw),
  );
  if (format.bom && !isUnicode(format.encoding)) {
    problems.push({ path: "/bom", message: "a byte order mark exists in utf-8 and utf-16le only" });
  }
  format.files.forEach((file, f) => {
    file.records.forEach((record, r) => {
      record.columns.forEach((column, c) => {
        const at = `/files/${f}/records/${r}/columns/${c}`;
        if (column.pad !== " " && column.align !== "right") {
          problems.push({
            path: `${at}/pad`,
            message: "a pad other than a space needs align: right",
          });
        }
        if (column.type === "date") {
          if (column.pad !== " ") {
            problems.push({
              path: `${at}/pad`,
              message:
                "a date is padded with spaces: a digit it starts with would be taken for padding",
            });
          }
          if (column.date && widthOf(column.date) > column.width) {
            problems.push({
              path: `${at}/width`,
              message: `is shorter than a date written ${column.date.text}, of ${widthOf(column.date)} characters`,
            });
          }
        }
        if (column.pad !== " " && column.thousandsSeparator !== undefined) {
          problems.push({
            path: `${at}/thousandsSeparator`,
            message: "a number with thousands separators is padded with spaces",
          });
        }
        if (
          column.overflow === "truncate" &&
          (column.type !== "string" || column.value !== undefined)
        ) {
          problems.push({
            path: `${at}/overflow`,
            message: "only a string field can be truncated",
          });
        }
        if (isNumber(column) && column.pad !== " " && column.pad !== "0") {
          problems.push({
            path: `${at}/pad`,
            message:
              "a number is padded with spaces or zeros: another character could be a part of it",
          });
        }
        for (const key of ["value", "emptyAs"] as const) {
          const text = column[key];
          if (text !== undefined && [...text].length > column.width) {
            problems.push({
              path: `${at}/${key}`,
              message: `is longer than the width, ${column.width}`,
            });
          }
        }
        if (column.emptyAs !== undefined) {
          const unwritable = /[\r\n]/.test(column.emptyAs)
            ? "holds a line break, and a record is one line"
            : unwritableProblem(column.emptyAs, format.encoding);
          if (unwritable !== undefined) {
            problems.push({ path: `${at}/emptyAs`, message: unwritable });
          }
        }
      });
    });
  });
  throwIfAny(problems);
  return format;
}

/**
 * A configuration without the decimal marks that are not on a decimal column. Version 1.0.0-rc.1
 * took them without a word, and a flow that works must not stop because of an option that does
 * nothing.
 */
const withoutIdleMarks = (raw: FixedWidthConfig): FixedWidthConfig => ({
  ...raw,
  files: raw.files.map((file) => ({
    ...file,
    records: file.records.map((record) => ({
      ...record,
      columns: record.columns.map((column) => {
        const { decimalMark: _mark, ...rest } = column;
        return column.type === "decimal" ? column : rest;
      }),
    })),
  })),
});

const isNumber = (column: FixedColumn) => column.type === "decimal" || column.type === "integer";

/** Pads the text of a column to its width, refusing what a reader could not get back. */
function fit(column: FixedColumn, cell: string, encoding: TextEncoding, where: Position): string {
  if (cell === "") return " ".repeat(column.width);
  const empty = cell === column.emptyAs;
  let text = toFileText(column, cell, () => where);
  const bad = firstUnencodable(text, encoding);
  if (bad >= 0) {
    throw new FormatError(
      `${describeCharacter(text, bad)} cannot be written in ${encoding}`,
      where,
    );
  }
  // A record is one line: whatever reads the file takes what follows a line break for another one.
  // A constant is what the format says, whatever it is.
  if (column.value === undefined && /[\r\n]/.test(text)) {
    throw new FormatError("holds a line break, and a fixed-width record is one line", where);
  }
  // The last character of a number signed at the end is for its sign: a space when positive.
  if (!empty && isNumber(column) && column.sign === "trailing" && !text.endsWith("-")) text += " ";
  let chars = [...text];
  if (chars.length > column.width) {
    if (column.overflow !== "truncate") {
      throw new FormatError(
        `${shown(text)} is ${chars.length} characters long, the column holds ${column.width}`,
        where,
      );
    }
    chars = chars.slice(0, column.width);
    text = chars.join("");
  }
  if (column.type === "string" && column.value === undefined && !empty) {
    const padded = column.align === "left" ? chars[chars.length - 1] : chars[0];
    if (padded === column.pad || isBlank(text)) {
      throw new FormatError(
        `${shown(text)} ${column.align === "left" ? "ends" : "starts"} with the padding character, which a reader would drop`,
        where,
      );
    }
  }
  const fill = column.pad.repeat(column.width - chars.length);
  const written =
    column.align === "left"
      ? text + fill
      : column.pad !== " " && text.startsWith("-") && !empty
        ? `-${fill}${text.slice(1)}`
        : fill + text;
  if (!empty && holdsNothing(column, written)) throw standsForNothing(written, where);
  return written;
}

/** Whether a column as it is in the file holds the text that stands for no value (emptyAs). */
const holdsNothing = (column: FixedColumn, raw: string): boolean =>
  column.emptyAs !== undefined &&
  column.value === undefined &&
  strip(column, raw) === strip(column, column.emptyAs);

/**
 * Writes documents to the files of a fixed-width format, in the order of the format. Each file
 * holds the records of every document.
 */
export function renderFixedWidth(
  format: FixedWidthFormat,
  documents: readonly unknown[],
): RenderedFile[] {
  const eol = format.lineEnding === "crlf" ? "\r\n" : "\n";
  return format.files.map((file) => {
    let text = "";
    for (const rendered of renderRecords(file, documents)) {
      const columns = rendered.record.columns;
      const line = rendered.cells
        .map((cell, index) =>
          fit(
            columns[index] as FixedColumn,
            cell,
            format.encoding,
            rendered.cellWhere[index] ?? rendered.where,
          ),
        )
        .join("");
      if (format.blankLines === "skip" && isBlank(line)) {
        throw new FormatError(
          "holds no value: a reader would skip the line (blankLines: skip)",
          rendered.where,
        );
      }
      text += line;
      text += eol;
    }
    refuseBomLike(text, format.encoding, { file: file.name, line: 1, character: 1 });
    return { name: file.name, bytes: encode(text, format.encoding, format.bom) };
  });
}

/** Removes the padding of a column, on the side the alignment leaves to it. */
function strip(column: FixedColumn, text: string): string {
  let start = 0;
  let end = text.length;
  if (column.align === "right") while (start < end && text[start] === column.pad) start++;
  else while (end > start && text[end - 1] === column.pad) end--;
  return text.slice(start, end);
}

/** A constant as its column writes it, padding included. */
function padded(column: FixedColumn): string {
  const value = column.value ?? "";
  const fill = (value === "" ? " " : column.pad).repeat(column.width - [...value].length);
  return column.align === "left" ? value + fill : fill + value;
}

/** Whether a cell is the constant of its column, its padding as the format writes it or not. */
function isConstant(column: FixedColumn, raw: string, exact: boolean): boolean {
  const own = padded(column);
  if (raw === own || (isBlank(raw) && isBlank(own))) return true;
  // 1 stands for 01 in a column padded with zeros; nothing stands for 00 but zeros.
  const bare = strip(column, own);
  return !exact && bare !== "" && strip(column, raw) === bare;
}

/** The text of a column without its padding, as `fit` received it: the inverse of `fit`. */
function readValue(column: FixedColumn, raw: string, where: () => Position): string {
  // A constant out of its padding is the one that the format names: 001 is 001, not 1.
  if (column.value !== undefined) {
    return isConstant(column, raw, false) ? column.value : strip(column, raw);
  }
  if (isBlank(raw) || holdsNothing(column, raw)) return "";
  const text = strip(column, raw);
  if (!isNumber(column)) return text;
  // A number: its sign comes before zeros of padding, or after the digits, as fit writes it.
  let digits = text;
  let negative = false;
  if (column.sign === "trailing") {
    digits = digits.trimEnd();
    const last = digits[digits.length - 1];
    if (last === "-" || last === "+") {
      negative = last === "-";
      digits = digits.slice(0, -1);
    }
  } else if (text[0] === "-" || text[0] === "+") {
    // Zeros come after the sign: 00-5 is not a number that a file pads with them.
    if (column.pad !== " " && text !== raw) return raw;
    negative = text[0] === "-";
    digits = column.align === "right" ? strip(column, text.slice(1)) : text.slice(1);
  }
  if (digits === "") {
    // Nothing but zeros of padding is zero; a sign alone is nothing that the format writes.
    if (column.pad === " ") return raw;
    digits = "0";
  }
  if (column.impliedDecimals) {
    digits = withMark({ ...column, sign: "leading" }, digits, where, raw);
  }
  if (digits.startsWith(column.decimalMark)) digits = `0${digits}`;
  if (!negative) return digits;
  return column.sign === "trailing" ? `${digits}-` : `-${digits}`;
}

/**
 * Reads one file of a fixed-width format into its records, in the order of the file, without
 * making documents of them: each record has its type and the value of each of its columns, out
 * of its padding (and with its decimal mark, for implied decimals). Stops at the first thing the
 * format does not allow, with a FormatError and its position.
 */
export function* readFixedWidthRecords(
  format: FixedWidthFormat,
  file: RecordFile<FixedColumn>,
  bytes: Uint8Array,
): Generator<ReadRecord<FixedColumn>> {
  const { text, offsetOf } = decode(bytes, format.encoding, file.name);
  const layouts = file.records.map((record) => ({
    record,
    starts: starts(record),
    length: lengthOf(record),
  }));
  // A character is one or two units of a string: a longer line is no record of this format, and is
  // refused before it is cut into characters, which would take many times its size (#703).
  const longest = 2 * Math.max(...layouts.map(({ length }) => length));
  let lineStart = 0;
  for (let line = 1; lineStart < text.length; line++) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? text.length : newline;
    const start = lineStart;
    const ended = newline >= 0;
    const content = text.slice(start, ended && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd);
    if (format.blankLines === "skip" && isBlank(content)) {
      lineStart = ended ? newline + 1 : text.length;
      continue;
    }
    if (content.length > longest) {
      throw new FormatError(
        `is ${content.length} characters long, and the longest record type is ${longest / 2}`,
        { file: file.name, line, character: 1, offset: offsetOf(start) },
      );
    }
    const chars = [...content];
    /** The position of a character of the line, counted from 0. */
    const at = (character: number): Position => {
      let index = start;
      for (const char of chars.slice(0, character)) index += char.length;
      return { file: file.name, line, character: character + 1, offset: offsetOf(index) };
    };
    const carriageReturn = content.indexOf("\r");
    if (carriageReturn >= 0) {
      throw new FormatError(
        "a carriage return not followed by a line feed",
        at([...content.slice(0, carriageReturn)].length),
      );
    }
    if (chars.length === 0) throw new FormatError("is empty", at(0));
    const slice = (start: number, width: number) => chars.slice(start, start + width).join("");

    const ofType = (exact: boolean) =>
      layouts.find(({ record, starts: from }) =>
        record.columns.every(
          (column, index) =>
            column.value === undefined ||
            isConstant(column, slice(from[index] ?? 0, column.width), exact),
        ),
      );
    // As the format writes its codes first: two that differ by their padding only are two codes.
    const found = layouts.length === 1 ? layouts[0] : (ofType(true) ?? ofType(false));
    if (!found) {
      const expected = layouts.map(({ record, starts: from }) => {
        const codes = record.columns.flatMap((column, index) =>
          column.value === undefined || column.value === ""
            ? []
            : [`"${column.value}" at character ${(from[index] ?? 0) + 1}`],
        );
        return `${codes.join(" and ")} for ${record.name}`;
      });
      throw new FormatError(`matches no record type: expected ${expected.join(", or ")}`, at(0));
    }
    const { record, starts: from, length } = found;
    const short = chars.length < length;
    if (chars.length > length || (short && format.shortRecords === "error")) {
      throw new FormatError(
        `is ${chars.length} characters long, record type ${record.name} is ${length}${short ? "; shortRecords: accept reads a line that stops early" : ""}`,
        { ...at(Math.min(chars.length, length)), record: record.name },
      );
    }
    if (short && !ended) {
      // Nothing tells spaces left out at the end from a file that was cut in its last line.
      throw new FormatError(
        `is ${chars.length} characters long of ${length} and has no line end: the file may be cut`,
        { ...at(chars.length), record: record.name },
      );
    }
    if (short) {
      // What was cut is spaces at the end. In a column aligned to the right, the value ends the
      // column: one that stops early has lost its last characters. Only the sign at the end of a
      // number may be a space.
      const cut = record.columns.findIndex(
        (column, index) => (from[index] ?? 0) + column.width > chars.length,
      );
      const column = record.columns[cut] as FixedColumn;
      const start = from[cut] ?? 0;
      const signOnly =
        isNumber(column) && column.sign === "trailing" && chars.length === start + column.width - 1;
      if (column.align === "right" && !signOnly && !isBlank(slice(start, column.width))) {
        throw new FormatError("the line stops inside the value, which may have lost its end", {
          ...at(start),
          record: record.name,
          column: column.name,
        });
      }
    }
    const cells = record.columns.map((column, index) => slice(from[index] ?? 0, column.width));
    const cellWhere = (index: number): Position => ({
      ...at(from[index] ?? 0),
      record: record.name,
      column: record.columns[index]?.name ?? "",
    });
    // The values come out of their padding here; the assembler parses them as for CSV.
    const values = cells.map((cell, index) =>
      readValue(record.columns[index] as FixedColumn, cell, () => cellWhere(index)),
    );
    yield {
      record,
      cells: values,
      line,
      get where() {
        return { ...at(0), record: record.name };
      },
      cellWhere,
    };
    lineStart = newline < 0 ? text.length : newline + 1;
  }
}

/**
 * Reads the files of a fixed-width format back into documents, one per document they hold, in
 * the order of the first file. Every line must have the exact length of its record type, unless the
 * format accepts shorter ones. A file of more records than the limit is refused.
 */
export function readFixedWidth(
  format: FixedWidthFormat,
  files: Readonly<Record<string, Uint8Array>>,
  limits: ReadLimits = {},
): JsonObject[] {
  return assemble<FixedColumn, RecordFile<FixedColumn>>(
    format.files,
    files,
    (file, bytes) => readFixedWidthRecords(format, file, bytes),
    limits,
  );
}
