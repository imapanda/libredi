import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import type { EnvelopeSettings, InterchangeParty } from "@libredi/edifact";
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
import { parse } from "yaml";
import { type MappingDocument, readMapping } from "./mapping-file.ts";
import { reason } from "./plain.ts";

/*
 * A flow file: which mappings and which ERP format a conversion chains, the settings of the EDIFACT
 * envelope it writes, and fixtures that run the whole chain. It is a local file for the command
 * line and the reference flows of examples/; flows will be stored by the api service in M3.
 */

/** A flow file, or a file it names, that cannot be used: the message says which and why. */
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
  /** The folder the paths of the flow are relative to. */
  readonly folder: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads the value at `key` of `object`, checked by `check`; `where` names it in an error. */
function field<T>(
  object: Record<string, unknown>,
  key: string,
  where: string,
  check: (value: unknown) => value is T,
  expected: string,
  optional = false,
): T | undefined {
  const value = object[key];
  if (value === undefined && optional) return undefined;
  if (!check(value)) throw new FlowError(`${where}${key} must be ${expected}`);
  return value;
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isFiles = (value: unknown): value is Record<string, string> =>
  isObject(value) && Object.keys(value).length > 0 && Object.values(value).every(isText);
const text = (o: Record<string, unknown>, key: string, where: string, optional = false) =>
  field(o, key, where, isText, "text", optional);

function only(object: Record<string, unknown>, keys: readonly string[], where: string): void {
  for (const key of Object.keys(object)) {
    if (!keys.includes(key)) throw new FlowError(`${where}${key} is not a setting of a flow`);
  }
}

function party(value: unknown, where: string): InterchangeParty {
  if (!isObject(value)) throw new FlowError(`${where} must be an object with an id`);
  only(value, ["id", "qualifier", "routingAddress"], `${where}.`);
  const qualifier = text(value, "qualifier", `${where}.`, true);
  const routingAddress = text(value, "routingAddress", `${where}.`, true);
  return {
    id: text(value, "id", `${where}.`) as string,
    ...(qualifier === undefined ? {} : { qualifier }),
    ...(routingAddress === undefined ? {} : { routingAddress }),
  };
}

function envelopeOf(value: unknown): FlowEnvelope {
  if (!isObject(value)) throw new FlowError("envelope must be an object");
  only(
    value,
    [
      "syntax",
      "sender",
      "recipient",
      "applicationReference",
      "acknowledgementRequest",
      "test",
      "una",
      "lineBreak",
    ],
    "envelope.",
  );
  const syntax = value["syntax"];
  if (
    !isObject(syntax) ||
    !["UNOA", "UNOB", "UNOC", "UNOW"].includes(syntax["identifier"] as string) ||
    (syntax["version"] !== 3 && syntax["version"] !== 4)
  ) {
    throw new FlowError(
      "envelope.syntax must have an identifier (UNOA, UNOB, UNOC or UNOW) and a version (3 or 4)",
    );
  }
  const lineBreak = value["lineBreak"];
  if (lineBreak !== undefined && lineBreak !== "lf" && lineBreak !== "crlf") {
    throw new FlowError("envelope.lineBreak must be lf or crlf");
  }
  const optional = {
    applicationReference: text(value, "applicationReference", "envelope.", true),
    acknowledgementRequest: field(
      value,
      "acknowledgementRequest",
      "envelope.",
      isBoolean,
      "true or false",
      true,
    ),
    test: field(value, "test", "envelope.", isBoolean, "true or false", true),
    una: field(value, "una", "envelope.", isBoolean, "true or false", true),
    lineBreak: lineBreak === undefined ? undefined : lineBreak === "lf" ? "\n" : "\r\n",
  };
  return {
    syntax: { identifier: syntax["identifier"] as string, version: syntax["version"] as 3 | 4 },
    sender: party(value["sender"], "envelope.sender"),
    recipient: party(value["recipient"], "envelope.recipient"),
    ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v !== undefined)),
  };
}

function fixtureOf(value: unknown, i: number, direction: Flow["direction"]): FlowFixture {
  const where = `fixtures[${i}].`;
  if (!isObject(value)) throw new FlowError(`fixtures[${i}] must be an object`);
  only(value, ["name", "input", "expected", "reference", "preparedAt"], where);
  const edifact = (key: string) => field(value, key, where, isText, "the path of the EDIFACT file");
  const erp = (key: string) =>
    field(value, key, where, isFiles, "the files of the ERP format, by name: their paths");
  const reference = text(value, "reference", where, direction === "inbound");
  const preparedAt = text(value, "preparedAt", where, direction === "inbound");
  return {
    name: text(value, "name", where) as string,
    input: (direction === "inbound" ? edifact("input") : erp("input")) as FlowFixture["input"],
    expected: (direction === "inbound"
      ? erp("expected")
      : edifact("expected")) as FlowFixture["expected"],
    ...(reference === undefined ? {} : { reference }),
    ...(preparedAt === undefined ? {} : { preparedAt }),
  };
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
  if (!isObject(document)) throw new FlowError(`${basename(path)} is not a flow`);
  only(
    document,
    [
      "formatVersion",
      "name",
      "description",
      "mappings",
      "format",
      "message",
      "envelope",
      "fixtures",
    ],
    "",
  );
  if (document["formatVersion"] !== 1) throw new FlowError("formatVersion must be 1");
  const mappingFiles = field(
    document,
    "mappings",
    "",
    (value): value is string[] => Array.isArray(value) && value.length > 0 && value.every(isText),
    "a list of the paths of the mapping files",
  ) as string[];
  const formatFile = text(document, "format", "") as string;
  const mappings: MappingDocument[] = [];
  for (const file of mappingFiles) {
    try {
      mappings.push(await readMapping(await readText(resolve(folder, file), "mapping")));
    } catch (error) {
      if (error instanceof FlowError) throw error;
      throw new FlowError(`${file}: ${reason(error)}`);
    }
  }
  const partner = checkChain(mappings, mappingFiles);
  const mapping = mappings[partner] as MappingDocument;
  const mappingFile = mappingFiles[partner] as string;
  let formatConfig: unknown;
  try {
    formatConfig = parse(await readText(resolve(folder, formatFile), "format"));
  } catch (error) {
    if (error instanceof FlowError) throw error;
    throw new FlowError(`${formatFile} is not valid YAML: ${reason(error)}`);
  }
  const format = loadFormat(formatConfig, formatFile);
  const direction = mapping.flow.direction;
  const { syntax, type, version } = mapping.flow.message;
  const [, directory, release] = /^([A-Z])\.?([0-9]{2}[A-Z])$/.exec(version) ?? [];
  if (syntax !== "edifact" || directory === undefined || release === undefined) {
    throw new FlowError(
      `${mappingFile}: the message of a flow is an EDIFACT message with a version such as D.96A, not ${syntax} ${version}`,
    );
  }
  const messageSettings = document["message"] ?? {};
  if (!isObject(messageSettings)) throw new FlowError("message must be an object");
  only(messageSettings, ["agency", "associationCode"], "message.");
  const associationCode = text(messageSettings, "associationCode", "message.", true);
  if (direction === "inbound" && document["envelope"] !== undefined) {
    throw new FlowError(
      "envelope is for an outbound flow: an inbound flow reads the envelope it gets",
    );
  }
  if (direction === "outbound" && (format.format === "json" || format.format === "xml")) {
    throw new FlowError(
      `${formatFile}: an outbound flow reads ERP files, and ${format.format} is written only`,
    );
  }
  const fixtures = document["fixtures"] ?? [];
  if (!Array.isArray(fixtures)) throw new FlowError("fixtures must be a list");
  return {
    name: text(document, "name", "") as string,
    direction,
    mappings,
    format,
    outputName: basename(formatFile).replace(/\.ya?ml$/, ""),
    message: {
      type,
      version: directory,
      release,
      agency: text(messageSettings, "agency", "message.", true) ?? "UN",
      ...(associationCode === undefined ? {} : { associationCode }),
    },
    ...(direction === "outbound" ? { envelope: envelopeOf(document["envelope"]) } : {}),
    fixtures: fixtures.map((fixture, i) => fixtureOf(fixture, i, direction)),
    folder,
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
