import { type CsvFormat, loadCsvFormat, type RenderedFile, readCsv, renderCsv } from "./csv.ts";
import { FormatError, LayoutError } from "./errors.ts";
import {
  type FixedWidthFormat,
  loadFixedWidthFormat,
  readFixedWidth,
  renderFixedWidth,
} from "./fixed-width.ts";
import { isDescribedJson, type JsonFormat, loadJsonFormat, renderJson } from "./json.ts";
import { readJson } from "./json-read.ts";
import type { ReadLimits } from "./records.ts";
import { isObject, type JsonObject } from "./values.ts";
import { isDescribedXml, loadXmlFormat, renderXml, type XmlFormat } from "./xml.ts";
import { readXml } from "./xml-read.ts";

/*
 * The formats together, for a program that takes whichever its configuration names: a flow.
 */

export type ErpFormat = CsvFormat | FixedWidthFormat | JsonFormat | XmlFormat;

const LOADERS = {
  csv: loadCsvFormat,
  "fixed-width": loadFixedWidthFormat,
  json: loadJsonFormat,
  xml: loadXmlFormat,
} as const;

/**
 * Checks a format configuration (parsed from JSON or YAML) of any kind and fills in its defaults.
 * Throws a LayoutError listing every problem.
 */
export function loadFormat(config: unknown): ErpFormat {
  const kind = isObject(config) ? config["format"] : undefined;
  if (typeof kind === "string" && Object.hasOwn(LOADERS, kind)) {
    return LOADERS[kind as keyof typeof LOADERS](config);
  }
  throw new LayoutError([{ path: "/format", message: "must be csv, fixed-width, json or xml" }]);
}

/** Why a format cannot read files, if it cannot: an XML or JSON format that only writes. */
export function whyNotReadable(format: ErpFormat): string | undefined {
  if (format.format === "csv" || format.format === "fixed-width") return undefined;
  if (format.format === "xml" ? isDescribedXml(format) : isDescribedJson(format)) return undefined;
  return `it describes no fields or records, without which ${format.format} is written only`;
}

/**
 * Reads the files of a format into documents, in the order of the files. `files` are their bytes
 * by name: the names of the format for CSV and fixed width; any one name for XML and JSON, whose
 * format is of one file. Throws a FormatError with the position of the first problem.
 */
export function readFiles(
  format: ErpFormat,
  files: Readonly<Record<string, Uint8Array>>,
  limits: ReadLimits = {},
): JsonObject[] {
  if (format.format === "csv") return readCsv(format, files, limits);
  if (format.format === "fixed-width") return readFixedWidth(format, files, limits);
  const [first, second] = Object.entries(files);
  if (first === undefined) throw new FormatError("there is no file to read");
  if (second !== undefined) {
    throw new FormatError(`is a second file, and the format is of one`, { file: second[0] });
  }
  const [name, bytes] = first;
  if (format.format === "xml" && isDescribedXml(format))
    return readXml(format, bytes, name, limits);
  if (format.format === "json" && isDescribedJson(format))
    return readJson(format, bytes, name, limits);
  throw new FormatError(`the format cannot read a file: ${whyNotReadable(format)}`);
}

/**
 * Writes documents to the files of a format. `outputName` names the file of an XML or JSON format,
 * which names none itself. Throws a FormatError with the position of the first problem.
 */
export function renderFiles(
  format: ErpFormat,
  documents: readonly unknown[],
  outputName: string,
): RenderedFile[] {
  switch (format.format) {
    case "csv":
      return renderCsv(format, documents);
    case "fixed-width":
      return renderFixedWidth(format, documents);
    case "json":
      return [{ name: outputName, bytes: renderJson(format, documents) }];
    case "xml":
      return [{ name: outputName, bytes: renderXml(format, documents) }];
  }
}
