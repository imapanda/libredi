import { SaxesParser, type SaxesTagNS } from "saxes";
import { charactersBetween, decode, lineStartOf, type TextEncoding } from "./encoding.ts";
import { FormatError, type Position, shown, shownName, TooLargeError } from "./errors.ts";
import { MAX_TEXT, MAX_XML_TEXT } from "./limits.ts";
import type { ReadLimits } from "./records.ts";
import {
  DocumentCollector,
  ItemCounter,
  ItemReader,
  type PlanNode,
  type TreeField,
  wayToDocuments,
} from "./tree.ts";
import { inOnePiece, type JsonObject, trimBlanks } from "./values.ts";
import type { DescribedXml, XmlFormat } from "./xml.ts";
import { keyOf } from "./xml-names.ts";

/*
 * Reads an XML file described by a format. The parser (saxes) checks that the file is well formed
 * and knows no entity but the five of XML and the character references: it never opens a file or
 * an address. What XML allows and no export needs is refused before it costs anything: a document
 * type declaration, which is where entities are defined, and elements without an end in sight.
 * The values go from the parser to the documents as they come, without a tree of the file between.
 */

/** Elements inside one another. */
export const MAX_DEPTH = 100;
/** Attributes of one element. */
export const MAX_ATTRIBUTES = 1000;

/** Characters that the parser takes at a time: it must not build up a text without an end in sight. */
const PIECE = 64 * 1024;

const XSI = "http://www.w3.org/2001/XMLSchema-instance";
const XMLNS = "http://www.w3.org/2000/xmlns/";

/**
 * The names a file may give to each encoding, in lowercase. US-ASCII is a part of all. Many programs
 * on Windows say ISO-8859-1 and write Windows-1252, which is the same but for 27 characters that
 * ISO-8859-1 does not have, the euro sign among them: browsers read the name so too.
 */
const ENCODING_NAMES: Readonly<Partial<Record<TextEncoding, readonly string[]>>> = {
  "utf-8": ["utf8"],
  "utf-16le": ["utf-16"],
  "windows-1250": ["cp1250"],
  "windows-1251": ["cp1251"],
  "windows-1252": ["cp1252", "iso-8859-1", "latin1"],
  "windows-1253": ["cp1253"],
  "windows-1254": ["cp1254", "iso-8859-9", "latin5"],
  "windows-1257": ["cp1257"],
  "iso-8859-1": ["latin1"],
  "iso-8859-2": ["latin2"],
  "iso-8859-9": ["latin5"],
  "iso-8859-15": ["latin-9"],
  cp437: ["ibm437"],
  cp850: ["ibm850"],
  cp852: ["ibm852"],
  cp858: ["ibm858", "ibm00858"],
};
const isNamed = (encoding: TextEncoding, name: string): boolean =>
  name === encoding || (ENCODING_NAMES[encoding] ?? []).includes(name);

/** An element that is open, and what the format says of it. */
interface Open {
  name: string;
  /** Undefined for an element that the format does not describe, and lets the reader leave out. */
  node: PlanNode | undefined;
  /** What its values go to: a document, an item, or the file. */
  item: ItemReader<TreeField> | undefined;
  /** Whether the item starts and ends with this element. */
  owns: boolean;
  /** Where its tag starts. */
  start: number;
  text: string;
  nil: boolean;
  children: Set<PlanNode> | undefined;
}

/** Reads the documents of an XML file. `file` is its name, for the messages. */
export function readXml(
  format: XmlFormat & DescribedXml,
  bytes: Uint8Array,
  file = "file.xml",
  limits: ReadLimits = {},
): JsonObject[] {
  const { text, offsetOf } = decode(bytes, format.encoding, file);
  const { tree, plan } = format;
  const open: Open[] = [];
  const collector = new DocumentCollector(tree, limits);
  const counter = new ItemCounter(limits);
  const fileItem = new ItemReader(plan);

  const placeOf = (elements: readonly Open[], last = "") =>
    `${elements.map((element) => `/${shownName(element.name)}`).join("")}${last}`;
  const position = (index: number, node?: string): Position => {
    const lineStart = lineStartOf(text, index);
    let line = 1;
    for (let i = text.indexOf("\n"); i >= 0 && i < lineStart; i = text.indexOf("\n", i + 1)) line++;
    return {
      file,
      line,
      character: charactersBetween(text, lineStart, index) + 1,
      offset: offsetOf(index),
      ...(node === undefined || node === "" ? {} : { node }),
    };
  };
  const fail = (reason: string, index: number, node?: string): never => {
    throw new FormatError(reason, position(index, node));
  };
  const ignores = tree.unknown === "ignore";
  /** The element around the documents, and whether the file has it. */
  const holder = wayToDocuments(plan.node).at(-1);
  let held = holder === plan.node;
  const leftOut = "; unknown: ignore leaves out what the format does not describe";

  const parser = new SaxesParser({ xmlns: true, position: true });
  /** Where the last tag started: saxes says where it is, not where a tag began. */
  let tagStart = 0;
  let attributes = 0;
  parser.on("error", (error) => {
    // Its message starts with a line and a column, which the position gives with the rest.
    fail(
      `is not well-formed XML: ${error.message.replace(/^(.*?:)?[0-9]+:[0-9]+: /, "")}`,
      Math.max(0, Math.min(parser.position, text.length) - 1),
      placeOf(open),
    );
  });
  let namesEncoding = false;
  parser.on("xmldecl", ({ version, encoding }) => {
    namesEncoding = encoding !== undefined;
    if (version !== undefined && version !== "1.0") fail(`is XML ${version}, not 1.0`, 0);
    const named = encoding?.toLowerCase();
    if (named !== undefined && named !== "us-ascii" && !isNamed(format.encoding, named)) {
      fail(`says its encoding is ${encoding}, and the format says ${format.encoding}`, 0);
    }
  });
  parser.on("doctype", () => {
    fail(
      "has a document type declaration (DOCTYPE), which is refused: it can define entities",
      text.lastIndexOf("<!DOCTYPE", parser.position),
    );
  });
  parser.on("opentagstart", (tag) => {
    tagStart = text.lastIndexOf("<", parser.position - 1);
    attributes = 0;
    if (open.length >= MAX_DEPTH) {
      fail(`<${tag.name}> is inside ${MAX_DEPTH} elements, the most a file may have`, tagStart);
    }
  });
  parser.on("attribute", () => {
    attributes++;
    if (attributes > MAX_ATTRIBUTES) {
      fail(`has more than ${MAX_ATTRIBUTES} attributes`, tagStart, placeOf(open));
    }
  });

  /** The attributes of an element, each to its field. */
  const readAttributes = (element: Open, tag: SaxesTagNS) => {
    const { node } = element;
    for (const attribute of Object.values(tag.attributes)) {
      if (attribute.uri === XMLNS || attribute.name === "xmlns") continue;
      if (attribute.uri === XSI) {
        // The others, such as schemaLocation, are about the file and hold no value of it.
        if (attribute.local === "nil") element.nil = /^(true|1)$/.test(trimBlanks(attribute.value));
        continue;
      }
      const field = node?.attributes.get(keyOf(attribute.uri, attribute.local));
      const at = () => position(element.start, placeOf(open, `/@${shownName(attribute.name)}`));
      if (field !== undefined) setField(element, field, attribute.value, at);
      else if (node !== undefined && !ignores) {
        throw new FormatError(`is an attribute the format does not describe${leftOut}`, at());
      }
    }
  };
  const setField = (
    element: Open,
    field: NonNullable<PlanNode["field"]>,
    value: string,
    at: () => Position,
  ) => {
    if (value.length > MAX_TEXT) throw new TooLargeError("textLength", MAX_TEXT, at());
    if (value !== "") counter.addValue(at);
    // Spaces around a number or a date are never part of it (XML Schema: whiteSpace collapse).
    const { column } = field;
    const exact = column.type === "string" && column.value === undefined && !format.trimValues;
    element.item?.set(field, inOnePiece(exact ? value : trimBlanks(value)), at);
  };

  parser.on("opentag", (tag) => {
    moveOn();
    const parent = open[open.length - 1];
    const element: Open = {
      name: tag.name,
      node: undefined,
      item: parent?.item,
      owns: false,
      start: tagStart,
      text: "",
      nil: false,
      children: undefined,
    };
    const key = keyOf(tag.uri, tag.local);
    const node =
      parent === undefined ? plan.node.children.get(key) : parent.node?.children.get(key);
    open.push(element);
    if (parent === undefined && node === undefined) {
      const expected = plan.node.children.values().next().value as PlanNode;
      const space = tag.uri === "" ? "no namespace" : `the namespace ${shownName(tag.uri)}`;
      fail(
        `is <${shownName(tag.name)}> in ${space}, and the format expects <${expected.name}> in ${namespaceOf(format, expected.name)}`,
        element.start,
      );
    }
    if (node === undefined) {
      // Inside an element that is left out, everything is.
      if (parent?.node === undefined) return;
      if (parent.node.field) {
        fail("is an element where the format reads a text", element.start, placeOf(open));
      }
      if (!ignores) {
        const space = tag.uri === "" ? "" : ` (in the namespace ${tag.uri})`;
        fail(`is not described by the format${space}${leftOut}`, element.start, placeOf(open));
      }
      return;
    }
    if (parent === undefined && !namesEncoding && looksUtf8(bytes, format.encoding)) {
      fail(
        `names no encoding, which means UTF-8 in XML, and its bytes agree; the format says ${format.encoding}`,
        0,
      );
    }
    if (node === holder) held = true;
    element.node = node;
    if (node.record) {
      counter.add(() => position(element.start, placeOf(open)));
      element.item = new ItemReader(node.record);
      element.owns = true;
      element.node = node.record.node;
    } else if (parent !== undefined) {
      parent.children ??= new Set();
      if (parent.children.has(node)) {
        fail(
          "comes a second time: an element that repeats is described in records",
          element.start,
          placeOf(open),
        );
      }
      parent.children.add(node);
    } else {
      element.item = fileItem;
    }
    readAttributes(element, tag);
  });

  /** Where the text, the tag or the comment that the parser is reading starts. */
  let reached = 0;
  const checkReach = () => {
    if (parser.position - reached > MAX_XML_TEXT) {
      throw new TooLargeError("textLength", MAX_XML_TEXT, position(reached, placeOf(open)));
    }
  };
  const moveOn = () => {
    checkReach();
    reached = parser.position;
  };

  const onText = (value: string) => {
    moveOn();
    const element = open[open.length - 1];
    if (element?.node === undefined) return;
    if (element.node.field) {
      if (element.text.length + value.length > MAX_TEXT) {
        throw new TooLargeError("textLength", MAX_TEXT, position(element.start, placeOf(open)));
      }
      element.text += value;
    } else if (!ignores && trimBlanks(value) !== "") {
      fail(
        `holds the text ${shown(trimBlanks(value))}, which the format does not describe${leftOut}`,
        element.start,
        placeOf(open),
      );
    }
  };
  parser.on("text", onText);
  parser.on("cdata", onText);
  parser.on("comment", moveOn);
  parser.on("processinginstruction", moveOn);

  parser.on("closetag", () => {
    moveOn();
    const element = open[open.length - 1] as Open;
    const { node, item, start } = element;
    const depth = open.length;
    // The elements that are open now: the last one is closed before its item is finished.
    const at = () => position(start, placeOf([...open.slice(0, depth - 1), element]));
    if (node?.field) {
      const value = element.text;
      if (element.nil && value !== "") {
        throw new FormatError("holds a value, and says it has none (xsi:nil)", at());
      }
      setField(element, node.field, value, at);
    }
    open.pop();
    if (!element.owns || item === undefined) return;
    item.finish(at);
    const { source, isDocument } = item.plan;
    if (isDocument) collector.add(item.value, at);
    else if (source !== undefined) open[open.length - 1]?.item?.add(source, item.value);
  });

  for (let from = 0; from < text.length; from += PIECE) {
    parser.write(text.slice(from, from + PIECE));
    checkReach();
  }
  parser.close();
  const root = () => text.indexOf("<");
  // Without it there are no documents, which would look like a file that has none.
  if (!held) fail(`has no ${format.wrapper}, where the format has its documents`, root());
  fileItem.finish(() => position(root(), undefined));
  return collector.finish(fileItem.value);
}

/** Whether bytes that a format reads in another encoding hold characters of UTF-8, all valid. */
function looksUtf8(bytes: Uint8Array, encoding: TextEncoding): boolean {
  if (encoding === "utf-8" || !bytes.some((byte) => byte >= 0x80)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** The namespace that the format gives to a name it writes, in words. */
function namespaceOf(format: XmlFormat, name: string): string {
  const colon = name.indexOf(":");
  const uri = colon < 0 ? format.namespace : format.namespaces.get(name.slice(0, colon));
  return uri === undefined ? "no namespace" : `the namespace ${uri}`;
}
