import { type CsvFormat, readCsvRecords } from "./csv.ts";
import { readDate } from "./dates.ts";
import { FormatError, type Position } from "./errors.ts";
import { type FixedColumn, type FixedWidthFormat, readFixedWidthRecords } from "./fixed-width.ts";
import { belongingTo, type Column, type RecordFile, type RecordType } from "./layout.ts";
import type { ReadRecord } from "./records.ts";
import { readDecimal } from "./values.ts";

/*
 * Compares two files of one ERP format, such as the one Libredi wrote and the one another tool
 * wrote for the same message, record by record and column by column. What the format says does
 * not change a value is normalized first, so that only real differences are left: the byte order
 * mark and the line endings (by reading), the padding of fixed-width columns, the decimal mark and
 * the zeros that do not count in numbers, and, when asked, the order of the records whose order
 * does not matter. Only what cannot change the number is normalized: the other decimal mark than
 * the column's is read as one only where it cannot be a thousands separator (#536).
 */

/** The two sides of a comparison. */
export type Side = "ours" | "theirs";

export interface CompareOptions {
  /**
   * By record type, the columns that sort the records of that type, where several follow each
   * other, before the comparison: for records whose order carries no meaning, such as the lines
   * of a document that the ERP numbers itself. Records of other types keep their order.
   */
  readonly sortKeys?: Readonly<Record<string, readonly string[]>>;
  /**
   * Columns left out of the comparison, as `COLUMN` (in every record type) or `record.COLUMN`:
   * a time of creation, a number that each tool gives on its own.
   */
  readonly ignore?: readonly string[];
}

/** A column with different values in two records that stand for each other. */
export interface FieldDifference {
  readonly kind: "field";
  readonly record: string;
  readonly column: string;
  /** The place of the column in its record, from 1. */
  readonly columnNumber: number;
  readonly ours: { readonly line: number; readonly value: string };
  readonly theirs: { readonly line: number; readonly value: string };
  /** Why the values were not read as numbers, when that is why they differ. */
  readonly reason?: string;
}

/** A record that only one of the two files has. */
export interface RecordDifference {
  readonly kind: "onlyOurs" | "onlyTheirs";
  readonly record: string;
  readonly line: number;
  /** The values of its columns, as written (out of their padding for fixed width). */
  readonly values: readonly string[];
}

export type Difference = FieldDifference | RecordDifference;

/** What a comparison of two files found. */
export type FileComparison =
  | {
      readonly result: "identical" | "different";
      readonly records: { readonly ours: number; readonly theirs: number };
      readonly differences: readonly Difference[];
      /** False when the files differ too much to be aligned, and were compared line by line. */
      readonly aligned: boolean;
    }
  | {
      /** One of the files does not follow the format: nothing else is compared. */
      readonly result: "unreadable";
      readonly side: Side;
      readonly message: string;
      readonly position: Position;
    };

/** The options of a comparison do not fit the format: a column or a record type it does not have. */
export class CompareOptionError extends Error {}

type AnyFormat = CsvFormat | FixedWidthFormat;

interface Line {
  readonly read: ReadRecord<Column>;
  /** The values as compared: normalized, and empty for an ignored column. */
  readonly values: readonly string[];
  readonly signature: string;
}

/** Above this many edits, two files are compared line by line instead of aligned. */
const MAX_EDITS = 2000;

/**
 * Compares the file `name` of `format` as two tools wrote it. Throws a CompareOptionError when
 * the options name what the format does not have, and FormatError only for a file the format does
 * not have; a file that does not follow the format is a result.
 */
export function compareFiles(
  format: AnyFormat,
  name: string,
  ours: Uint8Array,
  theirs: Uint8Array,
  options: CompareOptions = {},
): FileComparison {
  const file = (format.files as RecordFile[]).find((candidate) => candidate.name === name);
  if (!file) throw new FormatError("is not a file of this format", { file: name });
  const ignored = ignoredColumns(file, options.ignore ?? []);
  const sortKeys = sortColumns(file, options.sortKeys ?? {});

  const sides: Partial<Record<Side, readonly Line[]>> = {};
  for (const [side, bytes] of [
    ["ours", ours],
    ["theirs", theirs],
  ] as const) {
    try {
      const lines = readLines(format, file, bytes, ignored);
      sides[side] = sortRuns(lines, sortKeys, belongingTo(file));
    } catch (error) {
      if (!(error instanceof FormatError)) throw error;
      return { result: "unreadable", side, message: error.message, position: error.position };
    }
  }
  const a = sides.ours as readonly Line[];
  const b = sides.theirs as readonly Line[];
  const script = align(
    a.map((line) => line.signature),
    b.map((line) => line.signature),
  );
  const differences: Difference[] = [];
  const pending: { ours: Line[]; theirs: Line[] } = { ours: [], theirs: [] };
  const flush = () => {
    // One by one: a call takes about 100,000 arguments at most, and a file has more lines.
    for (const difference of pairUp(pending.ours, pending.theirs, ignored)) {
      differences.push(difference);
    }
    pending.ours = [];
    pending.theirs = [];
  };
  for (const step of script ?? lineByLine(a.length, b.length)) {
    if (step.kind === "same") {
      flush();
    } else if (step.kind === "ours") {
      pending.ours.push(a[step.index] as Line);
    } else if (step.kind === "theirs") {
      pending.theirs.push(b[step.index] as Line);
    } else {
      flush();
      pending.ours.push(a[step.ours] as Line);
      pending.theirs.push(b[step.theirs] as Line);
      flush();
    }
  }
  flush();
  return {
    result: differences.length === 0 ? "identical" : "different",
    records: { ours: a.length, theirs: b.length },
    differences,
    aligned: script !== undefined,
  };
}

/** Before a value kept as written because its mark may group thousands: no number starts so. */
const KEPT = "\u0000";

/** A number as written: sign, digits before the mark, the mark, digits after. */
const NUMBER = /^([+-]?)([0-9]*)(?:([.,])([0-9]*))?$/;

/**
 * Whether `whole`, a mark, then `after` may be a number with a thousands separator: one to three
 * digits that do not start with 0, then exactly three digits, as in 1.500 or 12,000.
 */
const mayBeGrouped = (whole: string, after: string) =>
  after.length === 3 && whole.length >= 1 && whole.length <= 3 && whole[0] !== "0";

/**
 * Whether a value of a number column is written with the other decimal mark than the column's
 * where that mark may also be a thousands separator: 1.500 in a column with a decimal comma is one
 * and a half to some tools and fifteen hundred to others. Such a value is not read as a number.
 */
export function otherMarkMayBeGrouping(column: Column, text: string): boolean {
  if (column.value !== undefined || column.type === "string" || column.type === "date")
    return false;
  // Where the format says which character is between thousands, nothing is left to doubt.
  if (column.thousandsSeparator !== undefined) return false;
  const match = NUMBER.exec(text.trim());
  return (
    match !== null &&
    match[3] !== undefined &&
    match[3] !== column.decimalMark &&
    mayBeGrouped(match[2] ?? "", match[4] ?? "")
  );
}

/**
 * The value of a column, normalized as the format allows: a number without the zeros that do not
 * count, with a point as decimal mark. The column's own decimal mark is read as one; the other
 * mark too, except where it may be a thousands separator (otherMarkMayBeGrouping), since reading
 * it there could make two different numbers equal: such a value is kept as written, behind a NUL,
 * so that it never equals a number read (1.123 kept must not equal 1,123 read as 1.123). Any other
 * value that is not read as a number stays as written, so that it shows as different from a number.
 * A date is compared as the day it names, and what stands for no value (emptyAs) as no value.
 */
export function normalizeValue(column: Column, text: string): string {
  if (column.value !== undefined) return text;
  if (column.emptyAs !== undefined && text === column.emptyAs) return "";
  if (column.type === "string") return text;
  // Trimmed first, and zeros stripped by hand: no pattern here can backtrack on a long value.
  const trimmed = text.trim();
  if (column.date !== undefined) {
    // A date written another way is another text to the ERP: it never equals one read.
    return trimmed === "" ? text : (readDate(trimmed, column.date) ?? `${KEPT}${trimmed}`);
  }
  // As the format writes numbers, thousands separators and sign included, or else as others may.
  const own = readDecimal(trimmed, column);
  const match = NUMBER.exec(own ?? trimmed);
  if (!match || ((match[2] ?? "") === "" && (match[4] ?? "") === "")) return text;
  if (own === undefined && otherMarkMayBeGrouping(column, trimmed)) return `${KEPT}${trimmed}`;
  const digits = match[2] ?? "";
  let first = 0;
  while (first < digits.length && digits[first] === "0") first++;
  const whole = digits.slice(first) || "0";
  const decimals = match[4] ?? "";
  let last = decimals.length;
  while (last > 0 && decimals[last - 1] === "0") last--;
  const fraction = decimals.slice(0, last);
  const sign = match[1] === "-" && (whole !== "0" || fraction !== "") ? "-" : "";
  return `${sign}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

function ignoredColumns(file: RecordFile, ignore: readonly string[]): Set<string> {
  const ignored = new Set<string>();
  for (const entry of ignore) {
    const dot = entry.indexOf(".");
    const recordName = dot < 0 ? undefined : entry.slice(0, dot);
    const columnName = dot < 0 ? entry : entry.slice(dot + 1);
    const records =
      recordName === undefined
        ? file.records
        : file.records.filter((record) => record.name === recordName);
    if (recordName !== undefined && records.length === 0) {
      throw new CompareOptionError(`${file.name} has no record type ${recordName}`);
    }
    let found = false;
    for (const record of records) {
      if (record.columns.some((column) => column.name === columnName)) {
        ignored.add(`${record.name}.${columnName}`);
        found = true;
      }
    }
    if (!found) throw new CompareOptionError(`${file.name} has no column ${entry} to ignore`);
  }
  return ignored;
}

function sortColumns(
  file: RecordFile,
  sortKeys: Readonly<Record<string, readonly string[]>>,
): Map<string, number[]> {
  const result = new Map<string, number[]>();
  for (const [recordName, columns] of Object.entries(sortKeys)) {
    const record = file.records.find((candidate) => candidate.name === recordName);
    if (!record) throw new CompareOptionError(`${file.name} has no record type ${recordName}`);
    if (columns.length === 0) {
      throw new CompareOptionError(`the sort key of ${recordName} names no column`);
    }
    result.set(
      recordName,
      columns.map((name) => {
        const index = record.columns.findIndex((column) => column.name === name);
        if (index < 0) {
          throw new CompareOptionError(`record type ${recordName} has no column ${name}`);
        }
        return index;
      }),
    );
  }
  return result;
}

function readLines(
  format: AnyFormat,
  file: RecordFile,
  bytes: Uint8Array,
  ignored: Set<string>,
): Line[] {
  const records: Iterable<ReadRecord<Column>> =
    format.format === "csv"
      ? readCsvRecords(format, file as CsvFormat["files"][number], bytes)
      : readFixedWidthRecords(format, file as RecordFile<FixedColumn>, bytes);
  const lines: Line[] = [];
  for (const read of records) {
    const record = read.record;
    const values = record.columns.map((column, index) =>
      ignored.has(`${record.name}.${column.name}`)
        ? ""
        : normalizeValue(column, read.cells[index] ?? ""),
    );
    lines.push({ read, values, signature: JSON.stringify([record.name, ...values]) });
  }
  return lines;
}

/**
 * Sorts each run of records of a type that has a sort key, keeping equal keys in their order. A
 * record moves with those that belong to it: apart, the batches of a line would change lines, and
 * two files that say different things would be the same.
 */
function sortRuns(
  lines: readonly Line[],
  sortKeys: ReadonlyMap<string, number[]>,
  belongs: ReadonlyMap<string, ReadonlySet<string>>,
): readonly Line[] {
  if (sortKeys.size === 0) return lines;
  const nameAt = (index: number) => lines[index]?.read.record.name ?? "";
  const sorted = (from: number, to: number): Line[] => {
    const result: Line[] = [];
    let index = from;
    while (index < to) {
      const name = nameAt(index);
      const under = belongs.get(name);
      const run: Line[][] = [];
      while (index < to && nameAt(index) === name) {
        let end = index + 1;
        while (end < to && under?.has(nameAt(end))) end++;
        run.push([lines[index] as Line, ...sorted(index + 1, end)]);
        index = end;
      }
      const key = sortKeys.get(name);
      if (key) {
        const keyOf = ([line]: Line[]) => JSON.stringify(key.map((column) => line?.values[column]));
        run.sort((x, y) => {
          const kx = keyOf(x);
          const ky = keyOf(y);
          return kx < ky ? -1 : kx > ky ? 1 : 0;
        });
      }
      for (const block of run) for (const line of block) result.push(line);
    }
    return result;
  };
  return sorted(0, lines.length);
}

type Step =
  | { kind: "same"; ours: number; theirs: number }
  | { kind: "ours"; index: number }
  | { kind: "theirs"; index: number }
  | { kind: "pair"; ours: number; theirs: number };

/**
 * The shortest edit script from `a` to `b` (Myers, 1986), as the records both have and those
 * only one has; undefined when it needs more than MAX_EDITS edits.
 */
function align(a: readonly string[], b: readonly string[]): Step[] | undefined {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const n = a.length - prefix - suffix;
  const m = b.length - prefix - suffix;
  const same = (i: number, j: number) => a[prefix + i] === b[prefix + j];

  const middle: Step[] = [];
  if (n > 0 || m > 0) {
    const max = n + m;
    const offset = max + 1;
    const v = new Int32Array(2 * max + 3);
    const trace: Int32Array[] = [];
    let found = -1;
    for (let d = 0; d <= Math.min(max, MAX_EDITS); d++) {
      // Only the diagonals this round reads, so that the trace grows as d² and not as d × (n + m).
      trace.push(v.slice(offset - d, offset + d + 1));
      for (let k = -d; k <= d; k += 2) {
        let x =
          k === -d || (k !== d && (v[offset + k - 1] as number) < (v[offset + k + 1] as number))
            ? (v[offset + k + 1] as number)
            : (v[offset + k - 1] as number) + 1;
        let y = x - k;
        while (x < n && y < m && same(x, y)) {
          x++;
          y++;
        }
        v[offset + k] = x;
        if (x >= n && y >= m) {
          found = d;
          break;
        }
      }
      if (found >= 0) break;
    }
    if (found < 0) return undefined;
    // Back from the end, through the snapshot taken before each round.
    let x = n;
    let y = m;
    for (let d = found; d > 0; d--) {
      const before = trace[d] as Int32Array;
      const at = (diagonal: number) => before[diagonal + d] as number;
      const k = x - y;
      const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
      const previousK = down ? k + 1 : k - 1;
      const previousX = at(previousK);
      const previousY = previousX - previousK;
      while (x > previousX && y > previousY) {
        x--;
        y--;
        middle.push({ kind: "same", ours: prefix + x, theirs: prefix + y });
      }
      if (down) {
        y--;
        middle.push({ kind: "theirs", index: prefix + y });
      } else {
        x--;
        middle.push({ kind: "ours", index: prefix + x });
      }
    }
    while (x > 0 && y > 0) {
      x--;
      y--;
      middle.push({ kind: "same", ours: prefix + x, theirs: prefix + y });
    }
    middle.reverse();
  }
  const steps: Step[] = [];
  for (let i = 0; i < prefix; i++) steps.push({ kind: "same", ours: i, theirs: i });
  for (const step of middle) steps.push(step);
  for (let i = suffix; i > 0; i--) {
    steps.push({ kind: "same", ours: a.length - i, theirs: b.length - i });
  }
  return steps;
}

/** Without an alignment: the records at the same place stand for each other. */
function lineByLine(n: number, m: number): Step[] {
  const steps: Step[] = [];
  for (let i = 0; i < Math.max(n, m); i++) {
    if (i < n && i < m) steps.push({ kind: "pair", ours: i, theirs: i });
    else if (i < n) steps.push({ kind: "ours", index: i });
    else steps.push({ kind: "theirs", index: i });
  }
  return steps;
}

/**
 * Between two records both files have, pairs the records of the same type in their order, so
 * that a changed value shows as one field and not as a record removed and another added.
 */
function pairUp(ours: Line[], theirs: Line[], ignored: Set<string>): Difference[] {
  const differences: Difference[] = [];
  // How many records of each type are left on their side, counted once.
  const left = new Map<string, number>();
  for (const { read } of theirs) left.set(read.record.name, (left.get(read.record.name) ?? 0) + 1);
  const passed = (line: Line) =>
    left.set(line.read.record.name, (left.get(line.read.record.name) ?? 0) - 1);
  let i = 0;
  let j = 0;
  const only = (kind: RecordDifference["kind"], line: Line): RecordDifference => ({
    kind,
    record: line.read.record.name,
    line: line.read.line,
    values: line.read.cells,
  });
  while (i < ours.length || j < theirs.length) {
    const a = ours[i];
    const b = theirs[j];
    if (a && b && a.read.record.name === b.read.record.name) {
      differences.push(...fields(a, b, ignored));
      i++;
      j++;
      passed(b);
    } else if (a && !left.get(a.read.record.name)) {
      differences.push(only("onlyOurs", a));
      i++;
    } else if (b) {
      differences.push(only("onlyTheirs", b));
      j++;
      passed(b);
    }
  }
  return differences;
}

const OTHER_MARK = `written with the other decimal mark than the column's, which may also be a thousands separator: not read as a number`;

function fields(a: Line, b: Line, ignored: Set<string>): FieldDifference[] {
  const record: RecordType = a.read.record;
  const differences: FieldDifference[] = [];
  record.columns.forEach((column, index) => {
    if (ignored.has(`${record.name}.${column.name}`)) return;
    if (a.values[index] === b.values[index]) return;
    const ours = a.read.cells[index] ?? "";
    const theirs = b.read.cells[index] ?? "";
    const grouping = [ours, theirs].some((value) => otherMarkMayBeGrouping(column, value));
    differences.push({
      kind: "field",
      record: record.name,
      column: column.name,
      columnNumber: index + 1,
      ours: { line: a.read.line, value: ours },
      theirs: { line: b.read.line, value: theirs },
      ...(grouping ? { reason: OTHER_MARK } : {}),
    });
  });
  return differences;
}
