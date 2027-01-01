import { SaxesParser } from "saxes";
import { trimBlanks } from "../values.ts";
import { MAX_DEPTH } from "../xml-read.ts";
import { MAX_COLUMNS, ProposalError, refuseLarge } from "./choices.ts";

/*
 * A sample in XML or JSON as one kind of tree: an element, or a property and its value. An array
 * is several children of the same name, each marked as an item of a list.
 */

export type Kind = "string" | "number" | "boolean" | "null";

export interface SampleNode {
  /** As a path of the format writes it, prefix included. */
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: readonly SampleNode[];
  /** What the node itself holds, when it has no children. */
  readonly text: string;
  readonly kind: Kind;
  /** JSON: an item of an array, which repeats even when it is alone. */
  readonly inList: boolean;
}

/** What an XML sample says besides its elements. */
export interface XmlSample {
  readonly root: SampleNode;
  readonly namespace?: string;
  readonly namespaces: Readonly<Record<string, string>>;
}

const XSI = "http://www.w3.org/2001/XMLSchema-instance";
const XMLNS = "http://www.w3.org/2000/xmlns/";

/** Parses an XML sample, with the limits of the reader. */
export function parseXmlSample(text: string): XmlSample {
  interface Building {
    name: string;
    attributes: Map<string, string>;
    children: SampleNode[];
    text: string;
  }
  const open: Building[] = [];
  const prefixes = new Map<string, string>();
  let root: SampleNode | undefined;
  let namespace: string | undefined;
  const fail = (reason: string): never => {
    throw new ProposalError(`The sample is not an XML file that a format reads: ${reason}.`);
  };
  /** The prefix of a namespace in the paths: the one of the file, unless it has two meanings. */
  const prefixOf = (uri: string, written: string): string => {
    for (const [prefix, known] of prefixes) if (known === uri) return prefix;
    let prefix = written === "" ? "ns" : written;
    for (let n = 2; prefixes.has(prefix); n++) prefix = `${written || "ns"}${n}`;
    prefixes.set(prefix, uri);
    return prefix;
  };
  const parser = new SaxesParser({ xmlns: true });
  parser.on("error", (error) => fail(error.message));
  parser.on("doctype", () => fail("it has a document type declaration (DOCTYPE)"));
  parser.on("opentag", (tag) => {
    if (open.length >= MAX_DEPTH) fail(`its elements are more than ${MAX_DEPTH} deep`);
    if (open.length === 0 && tag.uri !== "") namespace = tag.uri;
    const named = (uri: string, prefix: string, local: string) => {
      if (uri === (namespace ?? "")) return local;
      if (uri === "") return fail(`<${local}> is in no namespace, inside elements that have one`);
      return `${prefixOf(uri, prefix)}:${local}`;
    };
    const attributes = new Map<string, string>();
    for (const attribute of Object.values(tag.attributes)) {
      if (attribute.uri === XMLNS || attribute.name === "xmlns" || attribute.uri === XSI) continue;
      const { uri, local, prefix, value } = attribute;
      const name =
        uri === ""
          ? local
          : prefix === "xml"
            ? `xml:${local}`
            : `${prefixOf(uri, prefix)}:${local}`;
      attributes.set(name, value);
    }
    open.push({ name: named(tag.uri, tag.prefix, tag.local), attributes, children: [], text: "" });
  });
  const add = (value: string) => {
    const element = open[open.length - 1];
    if (element) element.text += value;
  };
  parser.on("text", add);
  parser.on("cdata", add);
  parser.on("closetag", () => {
    const element = open.pop() as Building;
    const node: SampleNode = { ...element, kind: "string", inList: false };
    const parent = open[open.length - 1];
    if (parent) parent.children.push(node);
    else root = node;
  });
  parser.write(text).close();
  return {
    root: root as SampleNode,
    ...(namespace === undefined ? {} : { namespace }),
    namespaces: Object.fromEntries(prefixes),
  };
}

/** A JSON number as the file writes it, which JSON.parse gives to its reviver. */
class JsonNumber {
  readonly source: string;
  constructor(source: string) {
    this.source = source;
  }
}

/** Parses a JSON text, keeping its numbers as they are written. */
export function parseJsonSample(text: string): unknown {
  return JSON.parse(text, ((_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" ? new JsonNumber(context?.source ?? String(value)) : value) as (
    this: unknown,
    key: string,
    value: unknown,
  ) => unknown);
}

/** A JSON value as a node. An array of arrays has no description. */
export function jsonNode(name: string, value: unknown, inList = false, depth = 0): SampleNode {
  if (depth > MAX_DEPTH)
    throw new ProposalError(`The sample is more than ${MAX_DEPTH} objects deep.`);
  const leaf = (kind: Kind, text: string): SampleNode => ({
    name,
    attributes: new Map(),
    children: [],
    text,
    kind,
    inList,
  });
  if (value === null || value === undefined) return leaf("null", "");
  if (value instanceof JsonNumber) return leaf("number", value.source);
  if (typeof value === "string") return leaf("string", value);
  if (typeof value === "boolean") return leaf("boolean", String(value));
  if (Array.isArray(value)) {
    throw new ProposalError(
      `The sample has an array directly inside an array (${name || "at its top"}), which no format describes.`,
    );
  }
  const children = Object.entries(value as object).flatMap(([key, item]): SampleNode[] => {
    if (key === "" || key.includes("/")) {
      throw new ProposalError(
        `The sample has a property named ${JSON.stringify(key)}, which the path of a field cannot write.`,
      );
    }
    // An empty list is a list still: one item that holds nothing stands for it.
    if (Array.isArray(item) && item.length === 0) return [jsonNode(key, null, true, depth + 1)];
    return Array.isArray(item)
      ? item.map((each) => jsonNode(key, each, true, depth + 1))
      : [jsonNode(key, item, false, depth + 1)];
  });
  return { ...leaf("null", ""), children };
}

/** Everything the nodes of one place have in common: what a format says of that place. */
export interface Shape {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, readonly string[]>;
  readonly children: ReadonlyMap<string, Shape>;
  /** Whether there are several in one parent, or it is a list in JSON. */
  readonly repeats: boolean;
  /** What the nodes hold themselves, spaces around it left out. */
  readonly texts: readonly string[];
  readonly kinds: ReadonlySet<Kind>;
}

/** The shape of nodes that are at the same place: the items of a list, the same element. */
export function shapeOf(nodes: readonly SampleNode[], repeats: boolean): Shape {
  const attributes = new Map<string, string[]>();
  const children = new Map<string, { nodes: SampleNode[]; repeats: boolean }>();
  for (const node of nodes) {
    for (const [name, value] of node.attributes) {
      const values = attributes.get(name);
      if (values) values.push(value);
      else attributes.set(name, [value]);
    }
    const here = new Set<string>();
    for (const child of node.children) {
      const known = children.get(child.name) ?? { nodes: [], repeats: false };
      if (here.has(child.name) || child.inList) known.repeats = true;
      here.add(child.name);
      known.nodes.push(child);
      children.set(child.name, known);
    }
  }
  refuseLarge(children.size + attributes.size, MAX_COLUMNS, "names in one place");
  const leaves = nodes.filter((node) => node.children.length === 0 || trimBlanks(node.text) !== "");
  return {
    name: nodes[0]?.name ?? "",
    attributes,
    children: new Map(
      [...children].map(([name, child]) => [name, shapeOf(child.nodes, child.repeats)]),
    ),
    repeats,
    texts: leaves.map((node) => trimBlanks(node.text)),
    kinds: new Set(leaves.map((node) => node.kind)),
  };
}
