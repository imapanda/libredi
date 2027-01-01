import type { RenderedFile } from "./csv.ts";
import {
  decode,
  describeCharacter,
  encode,
  firstUnencodable,
  refuseBomLike,
  type TextEncoding,
} from "./encoding.ts";
import { FormatError, type LayoutProblem, type Position } from "./errors.ts";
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
import { assemble, type ReadRecord, renderRecords } from "./records.ts";
import { type DecimalMark, type JsonObject, withMark, withoutMark } from "./values.ts";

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
    raw,
  );
  if (format.bom && format.encoding !== "utf-8") {
    problems.push({ path: "/bom", message: "a byte order mark exists in UTF-8 only" });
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
        for (const key of ["value", "emptyAs"] as const) {
          if ([...(column[key] ?? "")].length > column.width) {
            problems.push({
              path: `${at}/${key}`,
              message: `is longer than the width, ${column.width}`,
            });
          }
        }
      });
    });
  });
  throwIfAny(problems);
  return format;
}

const isNumber = (column: FixedColumn) => column.type === "decimal" || column.type === "integer";

/** Pads the text of a column to its width, refusing what a reader could not get back. */
function fit(column: FixedColumn, cell: string, encoding: TextEncoding, where: Position): string {
  if (cell === "") return " ".repeat(column.width);
  const empty = cell === column.emptyAs;
  let text = empty ? cell : withoutMark(column, cell);
  const bad = firstUnencodable(text, encoding);
  if (bad >= 0) {
    throw new FormatError(
      `${describeCharacter(text, bad)} cannot be written in ${encoding}`,
      where,
    );
  }
  // The last character of a number signed at the end is for its sign: a space when positive.
  if (!empty && isNumber(column) && column.sign === "trailing" && !text.endsWith("-")) text += " ";
  let chars = [...text];
  if (chars.length > column.width) {
    if (column.overflow !== "truncate") {
      throw new FormatError(
        `"${text}" is ${chars.length} characters long, the column holds ${column.width}`,
        where,
      );
    }
    chars = chars.slice(0, column.width);
    text = chars.join("");
  }
  if (column.type === "string" && column.value === undefined && !empty) {
    const padded = column.align === "left" ? chars[chars.length - 1] : chars[0];
    if (padded === column.pad || text.trim() === "") {
      throw new FormatError(
        `"${text}" ${column.align === "left" ? "ends" : "starts"} with the padding character, which a reader would drop`,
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
  if (!empty && standsForNothing(column, written)) {
    throw new FormatError(
      `would be written "${written}", which stands for no value (emptyAs)`,
      where,
    );
  }
  return written;
}

/** Whether a column as it is in the file holds the text that stands for no value (emptyAs). */
const standsForNothing = (column: FixedColumn, raw: string): boolean =>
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
      if (format.blankLines === "skip" && line.trim() === "") {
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

/** The text of a column without its padding, as `fit` received it: the inverse of `fit`. */
function readValue(column: FixedColumn, raw: string, where: () => Position): string {
  if (raw.trim() === "" || standsForNothing(column, raw)) return "";
  if (column.value !== undefined || !isNumber(column)) return strip(column, raw);
  // A number: a sign may come before zeros of padding, as fit writes it, or after the digits.
  let digits = strip(column, raw);
  let negative = false;
  if (column.sign === "trailing") {
    digits = digits.trimEnd();
    const last = digits[digits.length - 1];
    if (last === "-" || last === "+") {
      negative = last === "-";
      digits = digits.slice(0, -1);
    }
  } else if (column.align === "right" && (digits[0] === "-" || digits[0] === "+")) {
    negative = digits[0] === "-";
    digits = strip(column, digits.slice(1));
  }
  if (column.impliedDecimals && digits === "") digits = "0";
  digits = withMark({ ...column, sign: "leading" }, digits, where, raw);
  if (digits === "" || digits.startsWith(column.decimalMark)) digits = `0${digits}`;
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
  let lineStart = 0;
  for (let line = 1; lineStart < text.length; line++) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? text.length : newline;
    const content = text.slice(lineStart, text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd);
    const chars = [...content];
    // UTF-16 index of each character, for the byte offset of a column.
    const units: number[] = [];
    let unit = lineStart;
    for (const char of chars) {
      units.push(unit);
      unit += char.length;
    }
    units.push(unit);
    const at = (character: number): Position => ({
      file: file.name,
      line,
      character: character + 1,
      offset: offsetOf(units[character] ?? unit),
    });
    const carriageReturn = content.indexOf("\r");
    if (carriageReturn >= 0) {
      throw new FormatError(
        "a carriage return not followed by a line feed",
        at([...content.slice(0, carriageReturn)].length),
      );
    }
    if (format.blankLines === "skip" && content.trim() === "") {
      lineStart = newline < 0 ? text.length : newline + 1;
      continue;
    }
    if (chars.length === 0) throw new FormatError("is empty", at(0));
    const slice = (start: number, width: number) => chars.slice(start, start + width).join("");

    const found =
      layouts.length === 1
        ? layouts[0]
        : layouts.find(({ record, starts: from }) =>
            record.columns.every(
              (column, index) =>
                column.value === undefined ||
                readValue(column, slice(from[index] ?? 0, column.width), () => ({})) ===
                  column.value,
            ),
          );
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
      if (column.align === "right" && !signOnly && slice(start, column.width).trim() !== "") {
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
    yield { record, cells: values, where: { ...at(0), record: record.name }, cellWhere };
    lineStart = newline < 0 ? text.length : newline + 1;
  }
}

/**
 * Reads the files of a fixed-width format back into documents, one per document they hold, in
 * the order of the first file. Every line must have the exact length of its record type.
 */
export function readFixedWidth(
  format: FixedWidthFormat,
  files: Readonly<Record<string, Uint8Array>>,
): JsonObject[] {
  return assemble<FixedColumn, RecordFile<FixedColumn>>(format.files, files, (file, bytes) =>
    readFixedWidthRecords(format, file, bytes),
  );
}
