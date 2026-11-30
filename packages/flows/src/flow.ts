import type { EnvelopeSettings } from "@libredi/edifact";
import {
  type CsvFormat,
  type FixedWidthFormat,
  type JsonFormat,
  LayoutError,
  loadCsvFormat,
  loadFixedWidthFormat,
  loadJsonFormat,
  loadXmlFormat,
  type XmlFormat,
} from "@libredi/erp-formats";
import { checkMapping, InvalidMapping, type MappingDocument } from "./mapping.ts";
import { canonicalProperties } from "./schemas.ts";

/*
 * A flow (contracts/flow): the mappings a conversion chains, the ERP format on the other side, and
 * the settings of the EDIFACT envelope it writes, checked against each other so that a flow that
 * cannot work is refused when it is built, not on the first file it converts. Built from documents,
 * with no file access: the command line reads them from files, the translator from its requests.
 */

/** A flow, or a document it names, that cannot be used: the message says which and why. */
export class FlowError extends Error {}

export type ErpFormat = CsvFormat | FixedWidthFormat | JsonFormat | XmlFormat;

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
  /** The name of the file of a JSON or XML format, which the format does not give. */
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
  readonly fixtures: readonly FlowFixture[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What a flow says besides its mappings and its format (a flow file, or a request). */
export interface FlowDefinition {
  readonly name: string;
  readonly message?: { readonly agency?: string; readonly associationCode?: string };
  readonly envelope?: Omit<FlowEnvelope, "lineBreak"> & { readonly lineBreak?: "lf" | "crlf" };
  readonly fixtures?: readonly FlowFixture[];
}

/** A document of a flow, with the name it is known by in messages (its file, or a label). */
export interface NamedDocument {
  readonly name: string;
  readonly document: unknown;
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
      default:
        throw new FlowError(
          `${file} is not an ERP format: format must be csv, fixed-width, json or xml`,
        );
    }
  } catch (error) {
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

/**
 * The top-level properties of the documents a format reads or writes: the first name of each
 * path of a record type without source, of each `documentField`, and the source of a record type
 * with one (`lines`, `rows`). JSON and XML write whole documents: they say nothing of their shape.
 */
function formatProperties(format: ErpFormat): Set<string> | null {
  if (!("files" in format)) return null;
  const names = new Set<string>();
  const first = (path: string) => path.split(/[.[]/)[0] as string;
  for (const file of format.files) {
    for (const record of file.records) {
      if (record.source !== undefined) names.add(first(record.source));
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
 * document itself: every top-level property it names is one of that document.
 */
function checkFormat(
  format: ErpFormat,
  formatFile: string,
  mappings: readonly MappingDocument[],
  files: readonly string[],
  direction: "inbound" | "outbound",
): void {
  const properties = formatProperties(format);
  const next = direction === "inbound" ? mappings.length - 1 : 0;
  const erp = mappings.length > 1 ? (mappings[next] as MappingDocument) : undefined;
  if (erp === undefined) {
    const documentType = (mappings[0] as MappingDocument).flow.canonical.documentType;
    const canonical = canonicalProperties(documentType);
    const unknown = [...(properties ?? [])].filter((name) => !canonical.has(name));
    if (unknown.length > 0) {
      throw new FlowError(
        `${formatFile} ${direction === "inbound" ? "writes" : "reads"} ${unknown.join(", ")}, which a canonical ${documentType} does not have: add an ERP mapping between them, or use the paths of the canonical document`,
      );
    }
    return;
  }
  if (erp.flow.message.syntax !== format.format) {
    throw new FlowError(
      `${files[next]} is about a ${erp.flow.message.syntax} file, and ${formatFile} is a ${format.format} format`,
    );
  }
  if (direction === "inbound" && properties !== null) {
    const given = new Set(Object.keys(erp.fields));
    const missing = [...properties].filter((name) => !given.has(name));
    if (missing.length > 0) {
      throw new FlowError(
        `${formatFile} writes ${missing.join(", ")}, which ${files[next]} does not give (it gives ${[...given].join(", ")})`,
      );
    }
  }
}

/**
 * Builds a flow from its definition, its mapping documents in the order they run, and its format,
 * and checks that they fit together. Throws a FlowError that says which document and why.
 */
export function buildFlow(
  definition: FlowDefinition,
  mappingDocuments: readonly NamedDocument[],
  formatDocument: NamedDocument,
): Flow {
  const names = mappingDocuments.map((m) => m.name);
  const mappings = mappingDocuments.map(({ name, document }) => {
    try {
      return checkMapping(document);
    } catch (error) {
      if (error instanceof InvalidMapping) throw new FlowError(`${name}: ${error.message}`);
      throw error;
    }
  });
  if (mappings.length === 0) throw new FlowError("a flow has at least one mapping");
  const partner = checkChain(mappings, names);
  const mapping = mappings[partner] as MappingDocument;
  const mappingFile = names[partner] as string;
  const format = loadFormat(formatDocument.document, formatDocument.name);
  const direction = mapping.flow.direction;
  const { syntax, type, version } = mapping.flow.message;
  const [, directory, release] = /^([A-Z])\.?([0-9]{2}[A-Z])$/.exec(version) ?? [];
  if (syntax !== "edifact" || directory === undefined || release === undefined) {
    throw new FlowError(
      `${mappingFile}: the message of a flow is an EDIFACT message with a version such as D.96A, not ${syntax} ${version}`,
    );
  }
  if (direction === "outbound" && (format.format === "json" || format.format === "xml")) {
    throw new FlowError(
      `${formatDocument.name}: an outbound flow reads ERP files, and ${format.format} is written only`,
    );
  }
  checkFormat(format, formatDocument.name, mappings, names, direction);

  // What a schema cannot say: what depends on the direction, which the partner mapping gives.
  if (direction === "inbound" && definition.envelope !== undefined) {
    throw new FlowError(
      "envelope is for an outbound flow: an inbound flow reads the envelope it gets",
    );
  }
  if (direction === "outbound" && definition.envelope === undefined) {
    throw new FlowError(
      "an outbound flow needs its envelope: the syntax, the sender and the recipient",
    );
  }
  const fixtures = definition.fixtures ?? [];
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
  const { lineBreak, ...envelope } = definition.envelope ?? {};
  return {
    name: definition.name,
    direction,
    mappings,
    format,
    outputName: formatDocument.name
      .slice(formatDocument.name.lastIndexOf("/") + 1)
      .replace(/\.ya?ml$/, ""),
    message: {
      type,
      version: directory,
      release,
      agency: definition.message?.agency ?? "UN",
      ...(definition.message?.associationCode === undefined
        ? {}
        : { associationCode: definition.message.associationCode }),
    },
    ...(direction === "outbound"
      ? {
          envelope: {
            ...(envelope as FlowEnvelope),
            ...(lineBreak === undefined ? {} : { lineBreak: lineBreak === "lf" ? "\n" : "\r\n" }),
          },
        }
      : {}),
    fixtures,
  };
}
