import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { canonicalSchemas } from "@libredi/contracts/canonical-schemas";
import type { EnvelopeSettings } from "@libredi/edifact";
import { type EInvoiceFormat, EInvoiceFormatError, loadEInvoiceFormat } from "@libredi/einvoice";
import {
  type CsvFormat,
  type FixedWidthFormat,
  type JsonFormat,
  LayoutError,
  loadCsvFormat,
  loadFixedWidthFormat,
  loadJsonFormat,
  loadXmlFormat,
  pathOf,
  valuesOf,
  whyNotReadable,
  type XmlFormat,
} from "@libredi/erp-formats";
import { parse } from "yaml";
import { contractProblem } from "./contract.ts";
import { type MappingDocument, readMapping } from "./mapping-file.ts";
import { reason } from "./plain.ts";
import { InputError, type LoadedOverrides, readOverridesFiles } from "./registries.ts";
import { missingIn, type Schema, type Shape, shapeOfMapping, shapeOfSchema } from "./shape.ts";

/*
 * A flow file (contracts/flow): which mappings and which ERP format a conversion chains, the
 * settings of the EDIFACT envelope it writes, and fixtures that run the whole chain. The file is
 * checked against its schema, then the mappings and the format against each other, so that a flow
 * that cannot work is refused when it is loaded, not on the first file it converts.
 */

/** A flow file, or a file it names, that cannot be used: the message says which and why. */
export class FlowError extends Error {}

export type ErpFormat = CsvFormat | FixedWidthFormat | JsonFormat | XmlFormat | EInvoiceFormat;
/** The formats that say where each value is in a file: an e-invoice format has no column to check. */
type FileFormat = Exclude<ErpFormat, EInvoiceFormat>;

/** The envelope of what an outbound flow writes, without what changes at each conversion. */
export type FlowEnvelope = Omit<EnvelopeSettings, "reference" | "preparedAt">;

export interface FlowFixture {
  readonly name: string;
  /** Inbound: the EDIFACT file. Outbound: the files of the ERP format, by the name the format gives. */
  readonly input: string | Readonly<Record<string, string>>;
  /** Inbound: the files of the ERP format, by name. Outbound: the EDIFACT file. */
  readonly expected: string | Readonly<Record<string, string>>;
  readonly reference?: string;
  readonly preparedAt?: string;
}

export interface Flow {
  readonly name: string;
  readonly direction: "inbound" | "outbound";
  /**
   * The mappings, in the order they run: the partner mapping (EDIFACT and canonical document)
   * first for an inbound flow and last for an outbound one, and around it, ERP mappings that turn
   * the canonical document into what the ERP format writes, or what it reads into one.
   */
  readonly mappings: readonly MappingDocument[];
  readonly format: ErpFormat;
  /** The name of the file of a JSON, XML or e-invoice format, which the format does not give. */
  readonly outputName: string;
  /** The EDIFACT message: `ORDRSP`, `D`, `96A`, `UN`, and the association code of UNH. */
  readonly message: {
    readonly type: string;
    readonly version: string;
    readonly release: string;
    readonly agency: string;
    readonly associationCode?: string;
  };
  readonly envelope?: FlowEnvelope;
  /** What the partner changes in the directory (contracts/overrides), applied in order. */
  readonly overrides: readonly LoadedOverrides[];
  readonly fixtures: readonly FlowFixture[];
  /** The folder the paths of the flow are relative to. */
  readonly folder: string;
  /** What is probably a mistake, and does not stop the flow: a column that nothing fills. */
  readonly warnings: readonly string[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A flow file as contracts/flow/flow.schema.json describes it. */
interface FlowFile {
  readonly name: string;
  readonly mappings: readonly string[];
  readonly format: string;
  readonly message?: { readonly agency?: string; readonly associationCode?: string };
  readonly envelope?: Omit<FlowEnvelope, "lineBreak"> & { readonly lineBreak?: "lf" | "crlf" };
  readonly overrides?: readonly string[];
  readonly fixtures?: readonly FlowFixture[];
}

async function readText(path: string, what: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    throw new FlowError(`cannot read ${what} ${basename(path)}: ${reason(error)}`);
  }
}

function loadFormat(config: unknown, file: string): ErpFormat {
  const kind = isObject(config) ? config["format"] : undefined;
  try {
    switch (kind) {
      case "csv":
        return loadCsvFormat(config);
      case "fixed-width":
        return loadFixedWidthFormat(config);
      case "json":
        return loadJsonFormat(config);
      case "xml":
        return loadXmlFormat(config);
      case "einvoice":
        return loadEInvoiceFormat(config);
      default:
        throw new FlowError(
          `${file} is not an ERP format: format must be csv, fixed-width, json, xml or einvoice`,
        );
    }
  } catch (error) {
    if (error instanceof EInvoiceFormatError) {
      throw new FlowError(`${file} is not a valid e-invoice format: ${error.message}`);
    }
    if (!(error instanceof LayoutError)) throw error;
    const [first] = error.problems;
    throw new FlowError(
      `${file} is not a valid ERP format: ${first === undefined ? error.message : `${first.path || "/"} ${first.message}`}`,
    );
  }
}

/**
 * Checks that the mappings chain: one partner mapping (EDIFACT), first for an inbound flow and
 * last for an outbound one, the ERP mappings going the other way round, and one canonical document
 * for all. Returns the index of the partner mapping.
 */
function checkChain(mappings: readonly MappingDocument[], files: readonly string[]): number {
  const partners = mappings.flatMap((m, i) => (m.flow.message.syntax === "edifact" ? [i] : []));
  if (partners.length !== 1) {
    throw new FlowError(
      `mappings must have exactly one mapping of an EDIFACT message, not ${partners.length}`,
    );
  }
  const partner = partners[0] as number;
  const direction = (mappings[partner] as MappingDocument).flow.direction;
  const expected = direction === "inbound" ? 0 : mappings.length - 1;
  if (partner !== expected) {
    throw new FlowError(
      `${files[partner]} must come ${direction === "inbound" ? "first" : "last"}: an ${direction} flow ${direction === "inbound" ? "starts" : "ends"} with the EDIFACT message`,
    );
  }
  const canonical = (m: MappingDocument) => m.flow.canonical.documentType;
  const type = canonical(mappings[partner] as MappingDocument);
  mappings.forEach((m, i) => {
    if (i === partner) return;
    const other = direction === "inbound" ? "outbound" : "inbound";
    if (m.flow.direction !== other) {
      throw new FlowError(
        `${files[i]} must be ${other}: in an ${direction} flow, an ERP mapping ${direction === "inbound" ? "reads the canonical document" : "produces the canonical document"}`,
      );
    }
    if (canonical(m) !== type) {
      throw new FlowError(
        `${files[i]} is about ${canonical(m)}, and ${files[partner]} about ${type}`,
      );
    }
  });
  return partner;
}

/** What a canonical document of a type holds. */
function canonicalShape(documentType: string): Shape {
  const { common, documents } = canonicalSchemas;
  const schema = Object.hasOwn(documents, documentType) ? documents[documentType] : undefined;
  return schema && shapeOfSchema(schema as Schema, common as Schema);
}

/**
 * The top-level properties of the documents a format reads or writes: the first name of each
 * path of a record type without source, of each `documentField`, and the source of a record type
 * with one (`lines`, `rows`), and the same for the fields and records that describe a JSON or an
 * XML file. Without them, JSON and XML write whole documents and say nothing of their shape.
 */
function formatProperties(format: FileFormat): Set<string> | null {
  const names = new Set<string>();
  const first = (path: string) => path.split(/[.[]/)[0] as string;
  if (!("files" in format)) {
    const { tree } = format;
    if (tree === undefined) return null;
    const { file, fields, records, rows } = tree;
    const own = rows === undefined ? [...file, ...fields] : file;
    for (const { field } of own) if (field !== undefined) names.add(first(field));
    for (const { source } of rows === undefined ? records : [rows]) names.add(first(source));
    return names;
  }
  for (const file of format.files) {
    for (const record of file.records) {
      // One with a parent is in the items of that one, and not in the document.
      if (record.source !== undefined && record.parent === undefined)
        names.add(first(record.source));
      for (const column of record.columns) {
        if (record.source === undefined && column.field !== undefined)
          names.add(first(column.field));
        if (column.documentField !== undefined) names.add(first(column.documentField));
      }
    }
  }
  return names;
}

/**
 * Checks that the format and the mapping next to it fit. The ERP mapping next to the format must
 * be about the syntax of the format (csv, fixed-width...), and when it writes, the format must
 * read only what it gives. With no ERP mapping, the format must read or write the canonical
 * document itself: every top-level property it names is one of that document. Returns a warning
 * for each value further down that is not there: such a column is empty in every file, or what it
 * holds goes nowhere, and no conversion fails for it.
 */
function checkFormat(
  format: ErpFormat,
  formatFile: string,
  mappings: readonly MappingDocument[],
  files: readonly string[],
  direction: "inbound" | "outbound",
): string[] {
  if (format.format === "einvoice") {
    const { documentType } = (mappings[0] as MappingDocument).flow.canonical;
    if (documentType !== "invoice" || mappings.length > 1) {
      throw new FlowError(
        documentType === "invoice"
          ? `${formatFile} writes the canonical invoice itself: a flow with an e-invoice format has no ERP mapping`
          : `${formatFile} writes invoices, and ${files[0]} is about ${documentType}`,
      );
    }
    return [];
  }
  const properties = formatProperties(format);
  const next = direction === "inbound" ? mappings.length - 1 : 0;
  const erp = mappings.length > 1 ? (mappings[next] as MappingDocument) : undefined;
  if (erp === undefined) {
    const documentType = (mappings[0] as MappingDocument).flow.canonical.documentType;
    const shape = canonicalShape(documentType);
    const canonical = shape !== undefined && "names" in shape ? shape.names : new Map();
    const unknown = [...(properties ?? [])].filter((name) => !canonical.has(name));
    if (unknown.length > 0) {
      throw new FlowError(
        `${formatFile} ${direction === "inbound" ? "writes" : "reads"} ${unknown.join(", ")}, which a canonical ${documentType} does not have: add an ERP mapping between them, or use the paths of the canonical document`,
      );
    }
    return missingValues(format, formatFile, shape, `a canonical ${documentType}`, direction);
  }
  if (erp.flow.message.syntax !== format.format) {
    throw new FlowError(
      `${files[next]} is about a ${erp.flow.message.syntax} file, and ${formatFile} is a ${format.format} format`,
    );
  }
  if (direction === "outbound") return [];
  if (properties !== null) {
    const given = new Set(Object.keys(erp.fields));
    const missing = [...properties].filter((name) => !given.has(name));
    if (missing.length > 0) {
      throw new FlowError(
        `${formatFile} writes ${missing.join(", ")}, which ${files[next]} does not give (it gives ${[...given].join(", ")})`,
      );
    }
  }
  const shape = shapeOfMapping(erp.fields);
  return missingValues(format, formatFile, shape, files[next] as string, direction);
}

/** Names of a list that a message shows; the others are counted. */
const SHOWN_NAMES = 12;

/** A warning for each value of the format that `giver`, of that shape, does not have. */
function missingValues(
  format: FileFormat,
  formatFile: string,
  shape: Shape,
  giver: string,
  direction: "inbound" | "outbound",
): string[] {
  return (valuesOf(format) ?? []).flatMap((value) => {
    const missing = missingIn(shape, value);
    if (missing === undefined) return [];
    const { names } = missing;
    const more = names.length > SHOWN_NAMES ? ` and ${names.length - SHOWN_NAMES} others` : "";
    const has =
      names.length === 0 ? "" : `; it has ${names.slice(0, SHOWN_NAMES).join(", ")}${more}`;
    const result =
      direction === "outbound"
        ? `is read into ${pathOf(value)}`
        : value.required
          ? `is required and never there, so that every document ${value.sources.length > 0 ? "that has one " : ""}fails`
          : "is empty in every file";
    return [`${formatFile}: ${value.place} ${result}: ${giver} has no ${missing.path}${has}`];
  });
}

/** Reads a flow file and the mappings and format it names, and checks that they fit together. */
export async function loadFlow(path: string): Promise<Flow> {
  const folder = dirname(path);
  let document: unknown;
  try {
    document = parse(await readText(path, "flow"));
  } catch (error) {
    if (error instanceof FlowError) throw error;
    throw new FlowError(`${basename(path)} is not valid YAML: ${reason(error)}`);
  }
  const problem = await contractProblem("flow/flow.schema.json", document);
  if (problem !== null) throw new FlowError(`not a valid flow: ${problem}`);
  const flow = document as FlowFile;

  const mappings: MappingDocument[] = [];
  for (const file of flow.mappings) {
    try {
      mappings.push(await readMapping(await readText(resolve(folder, file), "mapping")));
    } catch (error) {
      if (error instanceof FlowError) throw error;
      throw new FlowError(`${file}: ${reason(error)}`);
    }
  }
  const partner = checkChain(mappings, flow.mappings);
  const mapping = mappings[partner] as MappingDocument;
  const mappingFile = flow.mappings[partner] as string;
  let formatConfig: unknown;
  try {
    formatConfig = parse(await readText(resolve(folder, flow.format), "format"));
  } catch (error) {
    if (error instanceof FlowError) throw error;
    throw new FlowError(`${flow.format} is not valid YAML: ${reason(error)}`);
  }
  const format = loadFormat(formatConfig, flow.format);
  const direction = mapping.flow.direction;
  const { syntax, type, version } = mapping.flow.message;
  const [, directory, release] = /^([A-Z])\.?([0-9]{2}[A-Z])$/.exec(version) ?? [];
  if (syntax !== "edifact" || directory === undefined || release === undefined) {
    throw new FlowError(
      `${mappingFile}: the message of a flow is an EDIFACT message with a version such as D.96A, not ${syntax} ${version}`,
    );
  }
  const unreadable =
    direction === "inbound"
      ? undefined
      : format.format === "einvoice"
        ? "einvoice is written only"
        : whyNotReadable(format);
  if (unreadable !== undefined) {
    throw new FlowError(`${flow.format}: an outbound flow reads ERP files, and ${unreadable}`);
  }
  const warnings = checkFormat(format, flow.format, mappings, flow.mappings, direction);

  // What the schema cannot say: what depends on the direction, which the partner mapping gives.
  if (direction === "inbound" && flow.envelope !== undefined) {
    throw new FlowError(
      "envelope is for an outbound flow: an inbound flow reads the envelope it gets",
    );
  }
  if (direction === "outbound" && flow.envelope === undefined) {
    throw new FlowError(
      "an outbound flow needs its envelope: the syntax, the sender and the recipient",
    );
  }
  const fixtures = flow.fixtures ?? [];
  fixtures.forEach((fixture, i) => {
    const edifact = direction === "inbound" ? fixture.input : fixture.expected;
    const erp = direction === "inbound" ? fixture.expected : fixture.input;
    if (typeof edifact !== "string" || typeof erp === "string") {
      throw new FlowError(
        `fixtures[${i}]: in an ${direction} flow, ${direction === "inbound" ? "input" : "expected"} is the EDIFACT file and ${direction === "inbound" ? "expected" : "input"} the files of the format, by name`,
      );
    }
    if (
      direction === "outbound" &&
      (fixture.reference === undefined || fixture.preparedAt === undefined)
    ) {
      throw new FlowError(
        `fixtures[${i}]: an outbound fixture gives the reference and preparedAt it was built with`,
      );
    }
  });
  let overrides: LoadedOverrides[];
  try {
    overrides = await readOverridesFiles(flow.overrides ?? [], folder);
  } catch (error) {
    if (error instanceof InputError) throw new FlowError(error.message);
    throw error;
  }
  for (const { path: file, overrides: document } of overrides) {
    const of = document.directory;
    const agency = flow.message?.agency ?? "UN";
    if (of.agency !== agency || of.version !== directory || of.release !== release) {
      throw new FlowError(
        `${file} is for ${of.version}.${of.release} (${of.agency}), and the messages of the flow are of ${directory}.${release} (${agency}): it would change nothing`,
      );
    }
  }
  const { lineBreak, ...envelope } = flow.envelope ?? {};
  return {
    name: flow.name,
    direction,
    mappings,
    format,
    outputName:
      format.format === "einvoice" ? "invoice.xml" : basename(flow.format).replace(/\.ya?ml$/, ""),
    message: {
      type,
      version: directory,
      release,
      agency: flow.message?.agency ?? "UN",
      ...(flow.message?.associationCode === undefined
        ? {}
        : { associationCode: flow.message.associationCode }),
    },
    ...(direction === "outbound"
      ? {
          envelope: {
            ...(envelope as FlowEnvelope),
            ...(lineBreak === undefined ? {} : { lineBreak: lineBreak === "lf" ? "\n" : "\r\n" }),
          },
        }
      : {}),
    overrides,
    fixtures,
    folder,
    warnings,
  };
}

/** Reads an ERP format file (contracts/erp-formats) on its own, without a flow. */
export async function loadFormatFile(path: string): Promise<ErpFormat> {
  let config: unknown;
  try {
    config = parse(await readText(path, "format"));
  } catch (error) {
    if (error instanceof FlowError) throw error;
    throw new FlowError(`${basename(path)} is not valid YAML: ${reason(error)}`);
  }
  return loadFormat(config, basename(path));
}
