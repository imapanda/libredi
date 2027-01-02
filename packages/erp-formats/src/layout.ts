import Ajv2020, { type ErrorObject } from "ajv/dist/2020.js";
import common from "../../../contracts/erp-formats/v1/common.schema.json" with { type: "json" };
import csv from "../../../contracts/erp-formats/v1/csv.schema.json" with { type: "json" };
import fixedWidth from "../../../contracts/erp-formats/v1/fixed-width.schema.json" with {
  type: "json",
};
import json from "../../../contracts/erp-formats/v1/json.schema.json" with { type: "json" };
import xml from "../../../contracts/erp-formats/v1/xml.schema.json" with { type: "json" };
import {
  compileDatePattern,
  type DatePattern,
  DatePatternError,
  hasTwoDigitYear,
} from "./dates.ts";
import { LayoutError, type LayoutProblem, shownName } from "./errors.ts";
import type {
  ColumnType,
  DecimalMark,
  NumberStyle,
  SignPlace,
  ThousandsSeparator,
} from "./values.ts";

/** One column of a record type, with the defaults of its format filled in. */
export interface Column extends NumberStyle {
  name: string;
  field?: string;
  documentField?: string;
  value?: string;
  /** Record types whose records this column counts, in the document or in the file. */
  count?: readonly string[];
  type: ColumnType;
  groupBy: boolean;
  required: boolean;
  scale?: number;
  /** Decimals written without their mark: the last `scale` digits are the decimals. */
  impliedDecimals?: boolean;
  /** How a column of dates writes them. */
  date?: DatePattern;
  /** What the file writes for no value, such as 00000000 in a column of dates. */
  emptyAs?: string;
}

/**
 * Where a record type without source sits, when it does not start each document: once at the
 * start or the end of the file, or at the end of each document.
 */
export type Placement = "file-start" | "document-end" | "file-end";

export interface RecordType<C extends Column = Column> {
  name: string;
  source?: string;
  /** The record type whose items hold the source: the pallet of a line, the line of a batch. */
  parent?: string;
  placement?: Placement;
  columns: C[];
}

export interface RecordFile<C extends Column = Column> {
  name: string;
  records: RecordType<C>[];
}

/** How a format writes its numbers and dates, where a column does not say. */
export interface ValueDefaults {
  decimalMark?: DecimalMark;
  thousandsSeparator?: ThousandsSeparator;
  sign?: SignPlace;
  datePattern?: string;
  twoDigitYearsFrom?: number;
}

/** What a reader does with lines that hold nothing, and with records that stop early. */
export interface Tolerances {
  blankLines: "error" | "skip";
  shortRecords: "error" | "accept";
}

/** A column as written in a configuration, before defaults. */
export type ColumnConfig = Pick<Column, "name"> &
  Partial<Omit<Column, "date">> &
  Pick<ValueDefaults, "datePattern" | "twoDigitYearsFrom">;

/** The record type that starts each document: the one without source nor placement. */
export const documentRecord = <C extends Column>(file: RecordFile<C>): RecordType<C> | undefined =>
  file.records.find((record) => record.source === undefined && record.placement === undefined);

/** The record types whose records belong to those of `record`, in their order. */
export const childrenOf = <C extends Column>(
  file: RecordFile<C>,
  record: RecordType<C>,
): RecordType<C>[] => file.records.filter(({ parent }) => parent === record.name);

/** The record types that belong to each one, at any depth, by name. */
export function belongingTo(file: RecordFile): Map<string, Set<string>> {
  const byName = new Map(file.records.map((record) => [record.name, record]));
  const under = new Map(file.records.map(({ name }) => [name, new Set<string>()]));
  for (const record of file.records) {
    for (let of = record.parent; of !== undefined; of = byName.get(of)?.parent) {
      under.get(of)?.add(record.name);
    }
  }
  return under;
}

/** The sources that lead from the document to the items of a record type: none without a source. */
export function sourcesOf(file: RecordFile, record: RecordType): string[] {
  const sources: string[] = [];
  // A parent comes before its children (see parentProblem), so that this ends.
  for (let of: RecordType | undefined = record; of?.source !== undefined; ) {
    sources.unshift(of.source);
    const parent: string | undefined = of.parent;
    of = parent === undefined ? undefined : file.records.find(({ name }) => name === parent);
  }
  return sources;
}

/** Whether a record type is written once per file, and not for a document. */
export const isFileRecord = (record: RecordType): boolean =>
  record.placement === "file-start" || record.placement === "file-end";

const SCHEMAS = { csv, "fixed-width": fixedWidth, json, xml } as const;
type SchemaName = keyof typeof SCHEMAS;

let ajv: Ajv2020 | undefined;

/**
 * Checks a configuration against its schema in contracts/erp-formats/v1. The schemas are
 * imported, not read from disk, so that a bundled service carries them.
 */
export function validateSchema(name: SchemaName, config: unknown): LayoutProblem[] {
  if (!ajv) {
    // strictRequired would refuse the `required` inside the `oneOf` of a column.
    ajv = new Ajv2020({ strict: true, strictRequired: false, allErrors: true });
    ajv.addSchema(common);
    for (const schema of Object.values(SCHEMAS)) ajv.addSchema(schema);
  }
  const validate = ajv.getSchema(SCHEMAS[name].$id);
  if (!validate) throw new Error(`schema ${name} is not loaded`);
  if (validate(config)) return [];
  return (validate.errors ?? []).map((error) => ({
    path: error.instancePath,
    message: messageOf(error),
  }));
}

/** The message of the schema, with the name of a property that a format does not have. */
function messageOf({ message = "is invalid", params }: ErrorObject): string {
  const name: unknown = params["additionalProperty"] ?? params["unevaluatedProperty"];
  return typeof name === "string" ? `${message} (${shownName(name)})` : message;
}

const DEFAULT_DATE = "yyyy-MM-dd";

/**
 * A column with the defaults of its format. A pattern that cannot be used is left out here and
 * reported by checkRecordFiles, with its place.
 */
export function normalizeColumn(column: ColumnConfig, defaults: ValueDefaults): Column {
  const { datePattern: _pattern, twoDigitYearsFrom: _from, ...rest } = column;
  const type = column.type ?? (column.count === undefined ? "string" : "integer");
  // A number with implied decimals is digits only, whatever the format says of the others.
  const inherits = type === "decimal" && !column.impliedDecimals;
  const thousandsSeparator =
    column.thousandsSeparator ?? (inherits ? defaults.thousandsSeparator : undefined);
  const sign = column.sign ?? (type === "decimal" ? defaults.sign : undefined);
  const date = type === "date" ? datePatternOf(column, defaults) : undefined;
  return {
    ...rest,
    type,
    groupBy: column.groupBy ?? false,
    required: column.required ?? false,
    decimalMark: column.decimalMark ?? defaults.decimalMark ?? ".",
    ...(thousandsSeparator === undefined ? {} : { thousandsSeparator }),
    ...(sign === undefined ? {} : { sign }),
    ...(date === undefined || date instanceof DatePatternError ? {} : { date }),
  };
}

function datePatternOf(
  column: Pick<ColumnConfig, "datePattern" | "twoDigitYearsFrom">,
  defaults: ValueDefaults,
): DatePattern | DatePatternError {
  try {
    return compileDatePattern(
      column.datePattern ?? defaults.datePattern ?? DEFAULT_DATE,
      column.twoDigitYearsFrom ?? defaults.twoDigitYearsFrom,
    );
  } catch (error) {
    if (error instanceof DatePatternError) return error;
    throw error;
  }
}

/** What a configuration says of its files, before defaults, for the checks that need it. */
export interface RawFiles extends ValueDefaults {
  files: readonly {
    header?: boolean;
    records: readonly { columns: readonly ColumnConfig[] }[];
  }[];
}

/** What is wrong with the patterns and marks of the format itself, used by a column or not. */
export function formatProblems(raw: ValueDefaults): LayoutProblem[] {
  const problems: LayoutProblem[] = [];
  const pattern = datePatternOf({}, raw);
  if (pattern instanceof DatePatternError) {
    problems.push({ path: "/datePattern", message: pattern.message });
  }
  return problems;
}

const DECIMALS_ONLY = ["scale", "decimalMark", "impliedDecimals"] as const;
const NUMBERS_ONLY = ["thousandsSeparator", "sign"] as const;
const DATES_ONLY = ["datePattern", "twoDigitYearsFrom"] as const;
const NOT_COUNTED = ["type", "required", "groupBy", "emptyAs"] as const;

/** The options of a column that do not go together, whatever the record type. */
export function columnProblems(
  column: Column,
  raw: ColumnConfig,
  defaults: ValueDefaults,
): LayoutProblem[] {
  const problems: LayoutProblem[] = [];
  const problem = (key: string, message: string) => problems.push({ path: `/${key}`, message });
  const number = column.type === "decimal" || column.type === "integer";
  for (const key of DECIMALS_ONLY) {
    if (column.type !== "decimal" && raw[key] !== undefined) {
      problem(key, "applies to decimal columns only");
    }
  }
  for (const key of NUMBERS_ONLY) {
    if (!number && raw[key] !== undefined) {
      problem(key, "applies to decimal and integer columns only");
    }
  }
  for (const key of DATES_ONLY) {
    if (column.type !== "date" && raw[key] !== undefined) {
      problem(key, "applies to date columns only");
    }
  }
  if (column.value !== undefined) {
    if (column.type !== "string") {
      problem("type", "a column with a value writes it as is: leave the type out");
    }
    if (column.emptyAs !== undefined) problem("emptyAs", "a column with a value is never empty");
  }
  if (column.count !== undefined) {
    for (const key of NOT_COUNTED) {
      if (raw[key] !== undefined) {
        problem(key, "a column with a count writes a whole number, never empty: leave it out");
      }
    }
  }
  if (column.impliedDecimals && column.type === "decimal") {
    if (!column.scale) problem("impliedDecimals", "needs a decimal column with a scale");
    if (raw.thousandsSeparator !== undefined) {
      problem("thousandsSeparator", "a number with implied decimals is digits only");
    }
  }
  if (number && column.thousandsSeparator === column.decimalMark && column.type === "decimal") {
    problem("thousandsSeparator", "must differ from the decimal mark");
  }
  if (column.type === "date") {
    const pattern = datePatternOf(raw, defaults);
    const own = raw.datePattern !== undefined || raw.twoDigitYearsFrom !== undefined;
    if (pattern instanceof DatePatternError) {
      // The pattern of the format is a problem of the format, said once: see formatProblems.
      if (own) problem("datePattern", pattern.message);
    } else if (raw.twoDigitYearsFrom !== undefined && !hasTwoDigitYear(pattern.text)) {
      problem("twoDigitYearsFrom", "applies to a pattern with a year of two digits (yy) only");
    }
  }
  return problems;
}

/**
 * What tells the documents of a file apart, for the records of one type: its document fields
 * and its groupBy fields, by a key that does not mix the two.
 */
export function groupKeys(record: RecordType): { key: string; column: number }[] {
  return record.columns.flatMap((column, index) => {
    if (column.documentField !== undefined)
      return [{ key: `document:${column.documentField}`, column: index }];
    if (column.groupBy && column.field !== undefined)
      return [{ key: `item:${column.field}`, column: index }];
    return [];
  });
}

/**
 * Paths a column sets on the document itself, whatever the record. Those of a record written once
 * per file are the same in every document: they do not tell one from another.
 */
export function documentPaths(record: RecordType): string[] {
  return record.columns.flatMap((column) => {
    if (column.documentField !== undefined) return [column.documentField];
    if (record.source === undefined && column.field !== undefined) return [column.field];
    return [];
  });
}

const overlaps = (a: string, b: string) => a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

function duplicates(names: string[]): string[] {
  return names.filter((name, index) => names.indexOf(name) !== index);
}

const PLACES: Readonly<Record<Placement, string>> = {
  "file-start":
    "a record at the start of the file (placement: file-start) must be the first record type",
  "document-end":
    "a record at the end of each document (placement: document-end) comes after the record types with a source, and before one at the end of the file",
  "file-end": "a record at the end of the file (placement: file-end) must be the last record type",
};

/** The record types of a file are written in their order: each placement has its place in it. */
function placementProblems(file: RecordFile): [number, string][] {
  const problems: [number, string][] = [];
  const rank = (record: RecordType) => {
    if (record.source !== undefined) return 2;
    if (record.placement === undefined) return 1;
    return { "file-start": 0, "document-end": 3, "file-end": 4 }[record.placement];
  };
  const opening = documentRecord(file);
  file.records.forEach((record, r) => {
    if (record.source !== undefined && record.placement !== undefined) {
      problems.push([r, "a placement is for a record type without source"]);
      return;
    }
    const before = file.records.slice(0, r);
    const after = file.records.slice(r + 1);
    const own = rank(record);
    const misplaced =
      own !== 2 &&
      (before.some((other) => rank(other) >= own) || after.some((other) => rank(other) < own));
    if (misplaced && record.placement !== undefined) problems.push([r, PLACES[record.placement]]);
    if (record.placement === undefined && own === 1 && before.some((other) => rank(other) >= 1)) {
      problems.push([
        r,
        "a record without source starts each document: it must be the first record type",
      ]);
    }
    if (record.placement === "document-end" && !opening) {
      problems.push([
        r,
        "a record at the end of each document needs one that starts it: a record type without source nor placement",
      ]);
    }
  });
  if (file.records.every(isFileRecord)) {
    problems.push([0, "the file has no record type for its documents"]);
  }
  return problems;
}

/** Why the parent that a record type names cannot hold its records, if it cannot. */
function parentProblem(file: RecordFile, record: RecordType, index: number): string | undefined {
  if (record.parent === undefined) return undefined;
  if (record.source === undefined) return "is for a record type with a source";
  const parent = file.records.slice(0, index).find(({ name }) => name === record.parent);
  if (parent?.source === undefined) {
    return `${record.parent} must be an earlier record type of the same file, with a source`;
  }
  return undefined;
}

/** Why a record type cannot count what one of its columns asks, if it cannot. */
function countProblem(
  file: RecordFile,
  record: RecordType,
  counted: readonly string[],
): string | undefined {
  if (record.source !== undefined) return "applies to a record type without source only";
  for (const name of counted) {
    const other = file.records.find((candidate) => candidate.name === name);
    if (!other) return `has no record type ${name} to count`;
    if (isFileRecord(other) && !isFileRecord(record)) {
      return `${name} is written once per file, not in each document`;
    }
  }
  return undefined;
}

/**
 * The checks a schema cannot express, shared by the record-based formats (CSV and fixed width).
 * `slot` says where a column sits, so that two constants at the same slot can tell record types
 * apart: its index for CSV, its range of characters for fixed width.
 */
export function checkRecordFiles<C extends Column>(
  files: RecordFile<C>[],
  slot: (record: RecordType<C>, index: number) => string,
  config: RawFiles,
): LayoutProblem[] {
  const problems: LayoutProblem[] = formatProblems(config);
  const problem = (path: string, message: string) => problems.push({ path, message });

  for (const name of duplicates(files.map((file) => file.name))) {
    problem("/files", `has two files named ${name}`);
  }
  /** The sources in the document, and in the items of each parent, by what holds them. */
  const sources = new Map<string, Map<string, string>>();
  const sourcesIn = (holder: string) => {
    const known = sources.get(holder) ?? new Map<string, string>();
    sources.set(holder, known);
    return known;
  };
  const allDocumentPaths = new Set<string>();
  const perFile: Set<string>[] = [];

  files.forEach((file, f) => {
    const at = `/files/${f}`;
    for (const name of duplicates(file.records.map((record) => record.name))) {
      problem(`${at}/records`, `has two record types named ${name}`);
    }
    if (config.files[f]?.header && file.records.length > 1) {
      problem(`${at}/header`, "a header line needs a file with one record type");
    }
    for (const [r, message] of placementProblems(file)) problem(`${at}/records/${r}`, message);

    const discriminators = file.records.map(
      (record) =>
        new Map(
          record.columns.flatMap((column, index) =>
            column.value === undefined ? [] : [[slot(record, index), column.value] as const],
          ),
        ),
    );
    if (file.records.length > 1) {
      discriminators.forEach((own, a) => {
        if (own.size === 0) {
          problem(
            `${at}/records/${a}`,
            "needs a column with a value, such as a record code, to be told apart from the other record types",
          );
          return;
        }
        for (let b = a + 1; b < discriminators.length; b++) {
          const other = discriminators[b] as Map<string, string>;
          const differs = [...own].some(
            ([key, value]) => other.has(key) && other.get(key) !== value,
          );
          if (other.size > 0 && !differs) {
            problem(
              `${at}/records/${b}`,
              `cannot be told apart from record type ${file.records[a]?.name}: give both a different value at the same place`,
            );
          }
        }
      });
    }

    const fileDocumentPaths = new Set<string>();
    file.records.forEach((record, r) => {
      const recordAt = `${at}/records/${r}`;
      const parent = parentProblem(file, record, r);
      if (parent !== undefined) problem(`${recordAt}/parent`, parent);
      if (record.source !== undefined) {
        const known = sourcesIn(record.parent === undefined ? "" : `${f}/${record.parent}`);
        const earlier = known.get(record.source);
        if (earlier !== undefined) {
          problem(`${recordAt}/source`, `${record.source} is already the source of ${earlier}`);
        }
        known.set(record.source, `record type ${record.name}`);
      }
      for (const name of duplicates(record.columns.map((column) => column.name))) {
        problem(`${recordAt}/columns`, `has two columns named ${name}`);
      }
      const itemPaths: string[] = [];
      record.columns.forEach((column, c) => {
        const columnAt = `${recordAt}/columns/${c}`;
        const raw = config.files[f]?.records[r]?.columns[c] ?? { name: column.name };
        for (const { path, message } of columnProblems(column, raw, config)) {
          problem(`${columnAt}${path}`, message);
        }
        if (column.count !== undefined) {
          const message = countProblem(file, record, column.count);
          if (message !== undefined) problem(`${columnAt}/count`, message);
        }
        if (column.groupBy && (record.source === undefined || column.field === undefined)) {
          problem(`${columnAt}/groupBy`, "applies to the field of a record with a source only");
        } else if (column.groupBy && record.parent !== undefined) {
          problem(
            `${columnAt}/groupBy`,
            "tells documents apart, and a record with a parent starts none",
          );
        }
        if (record.source === undefined && column.documentField !== undefined) {
          problem(
            `${columnAt}/documentField`,
            "a record without source reads the document itself: use field",
          );
        }
        if (record.source !== undefined && column.field !== undefined) itemPaths.push(column.field);
      });
      for (const path of duplicates(itemPaths)) {
        problem(`${recordAt}/columns`, `has two columns for ${path}`);
      }
      for (const [i, a] of itemPaths.entries()) {
        for (const b of itemPaths.slice(i + 1)) {
          if (overlaps(a, b)) problem(`${recordAt}/columns`, `${a} and ${b} overlap`);
        }
      }
      for (const child of childrenOf(file, record)) {
        for (const path of itemPaths) {
          const source = child.source ?? "";
          if (path === source || overlaps(path, source)) {
            problem(
              `${recordAt}/columns`,
              `${path} overlaps the source ${source} of ${child.name}`,
            );
          }
        }
      }
      for (const path of duplicates(documentPaths(record))) {
        problem(`${recordAt}/columns`, `has two columns for the document field ${path}`);
      }
      for (const path of documentPaths(record)) {
        allDocumentPaths.add(path);
        if (!isFileRecord(record)) fileDocumentPaths.add(path);
      }
    });
    perFile.push(fileDocumentPaths);
  });

  for (const known of sources.values()) {
    const list = [...known.keys()];
    for (const [i, a] of list.entries()) {
      for (const b of list.slice(i + 1)) {
        if (overlaps(a, b)) problem("/files", `sources ${a} and ${b} overlap`);
      }
    }
  }
  const documentList = [...allDocumentPaths];
  for (const [i, a] of documentList.entries()) {
    for (const b of documentList.slice(i + 1)) {
      if (overlaps(a, b)) problem("/files", `document fields ${a} and ${b} overlap`);
    }
    for (const source of sourcesIn("").keys()) {
      if (a === source || overlaps(a, source)) {
        problem("/files", `document field ${a} overlaps the source ${source}`);
      }
    }
  }
  if (files.length > 1) {
    const shared = documentList.filter((path) => perFile.every((paths) => paths.has(path)));
    if (shared.length === 0) {
      problem(
        "/files",
        "several files are matched by a document field they all carry, such as documentNumber: none is common to every file",
      );
    }
  }
  return problems;
}

export function throwIfAny(problems: LayoutProblem[]): void {
  if (problems.length > 0) throw new LayoutError(problems);
}
