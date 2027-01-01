import { FormatError, LayoutError } from "../errors.ts";
import { type ErpFormat, loadFormat, readFiles, renderFiles } from "../formats.ts";
import { type Choice, Choices, MAX_LINES, ProposalError, refuseLarge } from "./choices.ts";
import { addSigns, cutCsv, proposeCsv } from "./csv.ts";
import { looksFixed, proposeFixedWidth } from "./fixed.ts";
import { jsonNode, parseJsonSample, parseXmlSample, type SampleNode } from "./sample-tree.ts";
import { linesOf, readText, type SampleText } from "./text.ts";
import { describeShape, findDocuments, groupRows, shapeOf, signsOf } from "./tree.ts";

/*
 * Drafts the description of an ERP file from a sample of it. The draft is then used to read the
 * sample and to write it again, so that what it gets wrong shows at once.
 */

export type FormatKind = ErpFormat["format"];

export interface ProposeOptions {
  /** The kind of the file, when its author knows better than what it looks like. */
  readonly kind?: FormatKind;
  /** XML and JSON: where the documents are, such as Export/Orders/Order. */
  readonly document?: string;
}

/** What the draft gives on the sample itself. */
export type Trial =
  | {
      readonly reads: true;
      readonly documents: number;
      /** Whether writing what was read gives the sample again, and where it first differs if not. */
      readonly same: boolean;
      readonly differsAtLine?: number;
    }
  | { readonly reads: false; readonly problem: string };

export interface Proposal {
  readonly format: Readonly<Record<string, unknown>>;
  readonly choices: readonly Choice[];
  readonly trial: Trial;
}

/** A sample larger than this is not read: a few documents say as much as a year of them. */
export const MAX_SAMPLE = 2 * 1024 * 1024;

/**
 * Proposes a description of the format of a file from a sample. `name` is the name of the file.
 * Throws a ProposalError when the sample does not look like any format.
 */
export function proposeFormat(
  name: string,
  bytes: Uint8Array,
  options: ProposeOptions = {},
): Proposal {
  if (bytes.length > MAX_SAMPLE) {
    throw new ProposalError(
      "The sample is larger than 2 MiB: a file of a few documents is enough.",
    );
  }
  const choices = new Choices();
  const sample = readText(bytes, choices);
  const content = sample.text.trimStart();
  if (content === "") throw new ProposalError("The sample holds nothing but spaces.");
  const format = draft(name, sample, content, options, choices);
  return { format, choices: choices.list, trial: tryOn(format, name, bytes) };
}

function draft(
  name: string,
  sample: SampleText,
  content: string,
  { kind, document }: ProposeOptions,
  choices: Choices,
): Record<string, unknown> {
  const said = (found: FormatKind) => kind === found || kind === undefined;
  if (said("xml") && (kind !== undefined || content.startsWith("<"))) {
    if (kind === undefined) choices.add("sure", "/format", "XML", "it starts with <");
    return proposeXml(sample, document, choices);
  }
  if (said("json") && (kind !== undefined || /^[[{]/.test(content))) {
    const parsed = jsonOf(content);
    if (parsed !== undefined) {
      if (kind === undefined)
        choices.add(
          "sure",
          "/format",
          parsed.lines ? "JSON Lines" : "JSON",
          parsed.lines ? "each line is a JSON object" : "it is one JSON value",
        );
      return proposeJson(sample, parsed, document, choices);
    }
    if (kind === "json")
      throw new ProposalError(
        "The sample is not JSON, nor JSON Lines with one object on each line.",
      );
  }
  if (document !== undefined)
    throw new ProposalError("Where the documents are is for an XML or a JSON sample.");
  const lines = linesOf(sample.text);
  refuseLarge(lines.length, MAX_LINES, "lines");
  const cut = said("csv") ? cutCsv(sample.text) : undefined;
  if (cut !== undefined) {
    if (kind === undefined)
      choices.add(
        "likely",
        "/format",
        "CSV",
        "a separator cuts its lines evenly",
        "a fixed-width file whose texts hold that character",
      );
    return proposeCsv(name, sample, cut, choices);
  }
  if (kind === "csv")
    throw new ProposalError(
      "No separator (; , tab |) cuts the lines of the sample into the same number of values.",
    );
  if (kind === "fixed-width" || looksFixed(lines)) {
    if (kind === undefined)
      choices.add(
        "likely",
        "/format",
        "fixed width",
        "no separator cuts its lines, and they are as long as each other",
      );
    return proposeFixedWidth(name, sample, lines, choices);
  }
  throw new ProposalError(
    "The sample looks like none of CSV, fixed width, XML and JSON. If it is one of them, say which: --kind fixed-width, for instance.",
  );
}

function proposeXml(
  sample: SampleText,
  given: string | undefined,
  choices: Choices,
): Record<string, unknown> {
  const { root, namespace, namespaces } = parseXmlSample(sample.text);
  addNamespaces(namespace, namespaces, choices);
  const declaration = /^\s*<\?xml\s/.test(sample.text);
  if (!declaration) {
    choices.add("sure", "/declaration", "no XML declaration", "the sample has none");
  }
  const { around, nodes } = findDocuments(root, given, "/root", choices);
  const shape = shapeOf(nodes, false);
  const options: Record<string, unknown> = {};
  addSigns(signsOf(shape), options, choices);
  const drafted = describeShape(shape, "xml", signsOf(shape), "", choices);
  const rows = around.length > 0 ? groupRows(nodes, drafted.fields, choices) : undefined;
  if (around.length > 0) {
    choices.add(
      "likely",
      "/unknown",
      "what is around the documents is left out",
      "a mapping seldom needs it",
      "file: [...], for a value of the envelope that it needs; unknown: error, to refuse what is not described",
    );
  }
  return {
    formatVersion: 1,
    format: "xml",
    encoding: sample.encoding,
    ...(sample.bom ? { bom: true } : {}),
    ...(declaration ? {} : { declaration: false }),
    ...layoutOf(sample, choices),
    ...(namespace === undefined ? {} : { namespace }),
    ...(Object.keys(namespaces).length === 0 ? {} : { namespaces }),
    ...(around.length === 0 ? {} : { wrapper: around.join("/"), unknown: "ignore" }),
    root: shape.name,
    ...options,
    ...(rows === undefined ? {} : { rows }),
    ...nonEmpty(drafted),
  };
}

/** The namespaces of an XML sample, each with the prefix that the paths use. */
function addNamespaces(
  namespace: string | undefined,
  namespaces: Readonly<Record<string, string>>,
  choices: Choices,
): void {
  if (namespace !== undefined) {
    choices.add(
      "sure",
      "/namespace",
      `names without a prefix are in ${namespace}`,
      "the outermost element is",
    );
  }
  for (const [prefix, uri] of Object.entries(namespaces)) {
    choices.add(
      "sure",
      `/namespaces/${prefix}`,
      `${prefix}: is ${uri}`,
      "the sample uses that namespace",
    );
  }
}

/** The indentation and the line ends of an XML or a JSON file. */
function layoutOf(sample: SampleText, choices: Choices): Record<string, unknown> {
  const spaces = /\n( +)\S/.exec(sample.text)?.[1]?.length;
  const indent = linesOf(sample.text).length > 2 ? Math.min(spaces ?? 2, 8) : 0;
  choices.add(
    spaces === undefined && indent > 0 ? "guess" : "sure",
    "/indent",
    indent === 0 ? "everything on one line" : `${indent} spaces for each level`,
    "the sample is laid out so; it matters only when Libredi writes the file",
  );
  return { indent, lineEnding: sample.lineEnding };
}

const nonEmpty = ({ fields, records }: ReturnType<typeof describeShape>) => ({
  ...(fields.length > 0 ? { fields } : {}),
  ...(records.length > 0 ? { records } : {}),
});

interface Json {
  readonly values: readonly unknown[];
  readonly lines: boolean;
}

/** The value of a JSON text, or those of its lines. */
function jsonOf(content: string): Json | undefined {
  const parse = (text: string) => {
    try {
      return { value: parseJsonSample(text) };
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof RangeError) return undefined;
      throw error;
    }
  };
  const lines = linesOf(content).filter((line) => line.trim() !== "");
  if (lines.length > 1 && lines.length <= MAX_LINES) {
    const parsed = lines.map(parse);
    if (parsed.every((line) => typeof line?.value === "object" && line.value !== null)) {
      return { values: parsed.map((line) => line?.value), lines: true };
    }
  }
  const whole = parse(content);
  return whole === undefined ? undefined : { values: [whole.value], lines: false };
}

/** JSON is in UTF-8, which its format does not say: another encoding is not JSON. */
function refuseEncoding(sample: SampleText, choices: Choices): void {
  if (sample.encoding !== "utf-8") {
    throw new ProposalError(
      "The sample is JSON in another encoding than UTF-8, which no format reads.",
    );
  }
  const place = choices.list.findIndex(({ at }) => at === "/encoding");
  if (place >= 0) choices.list.splice(place, 1);
  if (sample.bom) choices.add("sure", "/bom", "a byte order mark", "the sample starts with one");
}

function proposeJson(
  sample: SampleText,
  { values, lines }: Json,
  given: string | undefined,
  choices: Choices,
): Record<string, unknown> {
  refuseEncoding(sample, choices);
  const [value] = values;
  let layout: "document" | "array" | "lines";
  let around: readonly string[] = [];
  let nodes: readonly SampleNode[];
  if (lines || Array.isArray(value)) {
    layout = lines ? "lines" : "array";
    nodes = (lines ? values : (value as unknown[])).map((item) => jsonNode("", item, true));
    if (nodes.length === 0)
      throw new ProposalError("The sample is an empty array: give one with a document.");
    choices.add(
      "sure",
      "/layout",
      lines ? "one object on each line" : "an array of objects",
      "the sample is laid out so",
    );
  } else {
    const root = jsonNode("", value);
    const found = findDocuments(
      root,
      given === undefined ? undefined : `/${given}`,
      "/layout",
      choices,
    );
    nodes = found.nodes;
    around = found.around.filter((name) => name !== "");
    layout = nodes[0] === root ? "document" : "array";
    if (layout === "array") around = [...around, nodes[0]?.name as string];
  }
  const shape = shapeOf(nodes, false);
  const signs = signsOf(shape);
  const options: Record<string, unknown> = {};
  addSigns(signs, options, choices);
  const drafted = describeShape(shape, "json", signs, "", choices);
  const rows = layout === "document" ? undefined : groupRows(nodes, drafted.fields, choices);
  if (rows === undefined && around.length === 0 && layout !== "document") {
    const one = lines ? "line" : "item";
    choices.add(
      drafted.records.length > 0 ? "likely" : "guess",
      "/layout",
      `each ${one} is a document`,
      drafted.records.length > 0
        ? "it holds lists of its own"
        : `no value repeats from one ${one} to the next`,
      "rows: { source: rows }, if the whole file is one document",
    );
  }
  if (around.length > 0) {
    choices.add(
      "likely",
      "/unknown",
      "what is around the documents is left out",
      "a mapping seldom needs it",
      "file: [...], for a value of the envelope that it needs; unknown: error, to refuse what is not described",
    );
  }
  return {
    formatVersion: 1,
    format: "json",
    layout,
    ...(sample.bom ? { bom: true } : {}),
    ...(layout === "lines" ? { lineEnding: sample.lineEnding } : layoutOf(sample, choices)),
    ...(around.length === 0 ? {} : { wrapper: around.join("/"), unknown: "ignore" }),
    ...options,
    ...(rows === undefined ? {} : { rows }),
    ...nonEmpty(drafted),
  };
}

/** Reads the sample with the draft, then writes it again. */
function tryOn(config: Record<string, unknown>, name: string, bytes: Uint8Array): Trial {
  try {
    const format = loadFormat(config);
    const documents = readFiles(format, { [name]: bytes });
    const [written] = renderFiles(format, documents, name);
    const again = written?.bytes ?? new Uint8Array();
    const line = firstDifference(bytes, again);
    return {
      reads: true,
      documents: documents.length,
      same: line === undefined,
      ...(line === undefined ? {} : { differsAtLine: line }),
    };
  } catch (error) {
    if (error instanceof FormatError || error instanceof LayoutError) {
      return { reads: false, problem: error.message };
    }
    throw error;
  }
}

/** The line where two files first differ, from 1. A line end after the last line does not count. */
function firstDifference(a: Uint8Array, b: Uint8Array): number | undefined {
  const end = (bytes: Uint8Array) => {
    let length = bytes.length;
    if (bytes[length - 1] === 0x0a) length--;
    if (length < bytes.length && bytes[length - 1] === 0x0d) length--;
    return length;
  };
  const [endOfA, endOfB] = [end(a), end(b)];
  let line = 1;
  for (let index = 0; index < Math.min(endOfA, endOfB); index++) {
    if (a[index] !== b[index]) return line;
    if (a[index] === 0x0a) line++;
  }
  return endOfA === endOfB ? undefined : line;
}
