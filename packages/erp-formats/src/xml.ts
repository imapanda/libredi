import { encode, firstUnencodable, isUnicode, type TextEncoding } from "./encoding.ts";
import { FormatError, type LayoutProblem, type Position } from "./errors.ts";
import { checkJsonValue } from "./json.ts";
import { throwIfAny, validateSchema } from "./layout.ts";
import { toFileText } from "./records.ts";
import {
  DESCRIBED_KEYS,
  descend,
  edgeProblem,
  emptyNode,
  fileValues,
  itemsToWrite,
  onlyItem,
  type ParsedPath,
  type Plan,
  type PlanNode,
  planFields,
  planRecord,
  refusePadding,
  type Step,
  type TreeConfig,
  type TreeLayout,
  treeLayout,
  type WrittenItem,
  wayToDocuments,
  writtenCell,
  writtenItems,
} from "./tree.ts";
import { isObject } from "./values.ts";
import { isName, keyOf } from "./xml-names.ts";

/** An XML format, checked and with its defaults filled in: see contracts/erp-formats. */
export interface XmlFormat {
  format: "xml";
  name?: string;
  root: string;
  wrapper?: string;
  namespace?: string;
  /** The namespaces of the names with a prefix, by prefix. */
  namespaces: ReadonlyMap<string, string>;
  encoding: TextEncoding;
  bom: boolean;
  declaration: boolean;
  indent: number;
  lineEnding: "crlf" | "lf";
  names: ReadonlyMap<string, string>;
  items: ReadonlyMap<string, string>;
  attributes: ReadonlySet<string>;
  /** Whether a missing value leaves its element out, or writes it empty. */
  missingValues: "omit" | "empty";
  /** Whether spaces around a text are padding. */
  trimValues: boolean;
  /** What the documents are made of; without it, the format writes any document and reads none. */
  tree?: TreeLayout;
  plan?: Plan;
}

/** The part of a format that describes its documents, which a reader needs. */
export type DescribedXml = Required<Pick<XmlFormat, "tree" | "plan">>;

interface XmlConfig
  extends Partial<
      Omit<XmlFormat, "names" | "items" | "attributes" | "namespaces" | "tree" | "plan">
    >,
    TreeConfig {
  root: string;
  name?: string;
  namespaces?: Record<string, string>;
  names?: Record<string, string>;
  items?: Record<string, string>;
  attributes?: string[];
}

const DECLARED: Readonly<Partial<Record<TextEncoding, string>>> = {
  cp437: "IBM437",
  cp850: "IBM850",
  cp852: "IBM852",
  cp858: "IBM00858",
};
/** The name that a declaration gives to an encoding, as IANA registers it. */
function declaredName(encoding: TextEncoding, bom: boolean): string {
  // UTF-16 alone promises a byte order mark.
  if (encoding === "utf-16le") return bom ? "UTF-16" : "UTF-16LE";
  const name = DECLARED[encoding] ?? encoding;
  return name.startsWith("windows") ? name : name.toUpperCase();
}
const NAME = /^[A-Za-z_][A-Za-z0-9._-]*$/;
// Characters XML 1.0 allows; any other one, even escaped, makes the file unreadable.
const NOT_XML = /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/u;

/** Checks an XML format configuration and fills in the defaults. Throws a LayoutError. */
export function loadXmlFormat(config: unknown): XmlFormat {
  throwIfAny(validateSchema("xml", config));
  const raw = config as XmlConfig;
  const format: XmlFormat = {
    format: "xml",
    ...(raw.name === undefined ? {} : { name: raw.name }),
    root: raw.root,
    ...(raw.wrapper === undefined ? {} : { wrapper: raw.wrapper }),
    ...(raw.namespace === undefined ? {} : { namespace: raw.namespace }),
    encoding: raw.encoding ?? "utf-8",
    bom: raw.bom ?? false,
    declaration: raw.declaration ?? true,
    indent: raw.indent ?? 2,
    lineEnding: raw.lineEnding ?? "lf",
    names: new Map(Object.entries(raw.names ?? {})),
    items: new Map(Object.entries(raw.items ?? {})),
    attributes: new Set(raw.attributes ?? []),
    // In the order of their prefixes: a flow stored as jsonb does not keep the one of the file.
    namespaces: new Map(
      Object.entries(raw.namespaces ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
    missingValues: raw.missingValues ?? "omit",
    trimValues: raw.trimValues ?? false,
  };
  const problems: LayoutProblem[] = [];
  if (format.bom && !isUnicode(format.encoding)) {
    problems.push({ path: "/bom", message: "a byte order mark exists in utf-8 and utf-16le only" });
  }
  if (!format.declaration && format.encoding !== "utf-8") {
    problems.push({
      path: "/declaration",
      message:
        "an XML file without a declaration is read as UTF-8: keep it to write another encoding",
    });
  }
  const described = raw.fields !== undefined || raw.records !== undefined;
  for (const key of described ? GENERIC_ONLY : DESCRIBED_ONLY) {
    if (raw[key] === undefined) continue;
    problems.push({
      path: `/${key}`,
      message: described
        ? "is for a format that writes documents as they are: with fields or records, each path says its own names"
        : "needs the fields or records that describe a document",
    });
  }
  if (described) Object.assign(format, describe(format, raw, problems));
  else {
    for (const key of ["root", "wrapper"] as const) {
      const name = raw[key];
      if (name === undefined || NAME.test(name)) continue;
      problems.push({
        path: `/${key}`,
        message: "is the name of one element without a prefix, unless fields describe the file",
      });
    }
  }
  throwIfAny(problems);
  return format;
}

/** What describes a document as it is, and what describes one by its fields: never both. */
const GENERIC_ONLY = ["names", "items", "attributes"] as const;
const DESCRIBED_ONLY = [...DESCRIBED_KEYS, "namespaces"] as const;

/** The layout of a format that describes its documents, and its plan of the file. */
function describe(format: XmlFormat, raw: XmlConfig, problems: LayoutProblem[]): DescribedXml {
  const parse = (path: string) => parsePath(path, format);
  const at = (path: string, message: string) => problems.push({ path, message });
  const namespaceProblem = (uri: string) =>
    RESERVED.includes(uri) || /\s/.test(uri) || NOT_XML.test(uri)
      ? "is not a namespace that a file can declare"
      : undefined;
  if (format.namespace !== undefined) {
    const message = namespaceProblem(format.namespace);
    if (message !== undefined) at("/namespace", message);
  }
  for (const [prefix, uri] of format.namespaces) {
    if (/^xml/i.test(prefix) || !isName(prefix) || prefix.includes(":")) {
      at(`/namespaces/${prefix}`, "is not a prefix a format can give");
    }
    const message = namespaceProblem(uri);
    if (message !== undefined) at(`/namespaces/${prefix}`, message);
  }
  const tree = treeLayout(raw, problems, (field, config, place) => {
    for (const key of ["value", "emptyAs"] as const) {
      const text = field[key];
      if (text === undefined) continue;
      const edge = edgeProblem(text);
      if (edge !== undefined) at(`${place}/${key}`, edge);
      if (NOT_XML.test(text))
        at(`${place}/${key}`, "holds a character that XML 1.0 does not allow");
    }
    if (config.value !== undefined && field.value === "") at(`${place}/value`, "is empty");
    return field;
  });
  // The outermost element is the first of the wrapper, or the document itself.
  const top = emptyNode("");
  const plan: Plan = { isDocument: false, fields: tree.file, node: top };
  const outer = format.wrapper === undefined ? [] : stepsOf(format.wrapper, "/wrapper", at, parse);
  const around = descend(top, outer.slice(0, 1)) as PlanNode;
  if (tree.file.length > 0 && outer.length === 0) {
    at("/file", "needs a wrapper: the values of the file are outside the documents");
  } else {
    planFields(tree.file, around, parse, problems, "/file");
  }
  const root = stepsOf(format.root, "/root", at, parse);
  if (root.length > 1) at("/root", "is one element: those around it go in the wrapper");
  if (tree.rows !== undefined && outer.length === 0) {
    at("/rows", "needs a wrapper: a file of rows has an element around them");
  }
  const inner = descend(around, outer.slice(1));
  const taken = "is already the place of a value of the file";
  const place = typeof inner === "string" || inner.field ? undefined : descend(inner, root);
  if (place === undefined) at("/wrapper", typeof inner === "string" ? inner : taken);
  else if (typeof place === "string") at("/root", place);
  else if (place.field || place.children.size > 0 || place.attributes.size > 0 || place.record) {
    at("/root", taken);
  } else {
    place.record = planRecord(tree, emptyNode(place.name), true, parse, problems, "");
  }
  return { tree, plan };
}

/** The steps of a path of elements, such as the wrapper. */
function stepsOf(
  path: string,
  at: string,
  problem: (path: string, message: string) => void,
  parse: (path: string) => ParsedPath | string,
): Step[] {
  const parsed = parse(path);
  if (typeof parsed === "string") problem(at, parsed);
  else if (parsed.attribute !== undefined || parsed.steps.length === 0)
    problem(at, "is an element");
  else return parsed.steps;
  return [];
}

/**
 * Cuts a path: names of elements joined by slashes, then `@` and a name for an attribute. `.` is
 * the element of the record itself. A prefix is one of the format's namespaces.
 */
function parsePath(path: string, format: XmlFormat): ParsedPath | string {
  if (path === ".") return { steps: [] };
  const names = path.split("/");
  const last = names[names.length - 1] as string;
  const steps: Step[] = [];
  let attribute: Step | undefined;
  for (const [index, name] of names.entries()) {
    const isAttribute = name.startsWith("@") && index === names.length - 1;
    const step = stepOf(isAttribute ? last.slice(1) : name, format, isAttribute);
    if (typeof step === "string") return step;
    if (isAttribute) attribute = step;
    else steps.push(step);
  }
  return { steps, ...(attribute === undefined ? {} : { attribute }) };
}

const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
/** The namespaces of XML itself, which no file may declare under a name of its own. */
const RESERVED: readonly string[] = [XML_NAMESPACE, "http://www.w3.org/2000/xmlns/"];

function stepOf(name: string, format: XmlFormat, isAttribute: boolean): Step | string {
  const shown = JSON.stringify(name);
  if (!isName(name)) return `${shown} is not the name of an element or attribute`;
  const bad = firstUnencodable(name, format.encoding);
  if (bad >= 0) return `${shown} cannot be written in ${format.encoding}`;
  const colon = name.indexOf(":");
  if (colon < 0) {
    if (name === "xmlns") return `${shown} declares a namespace: use namespace or namespaces`;
    // An attribute without a prefix is in no namespace, whatever the default one is.
    return { key: keyOf(isAttribute ? "" : (format.namespace ?? ""), name), name };
  }
  const prefix = name.slice(0, colon);
  const uri = prefix === "xml" ? XML_NAMESPACE : format.namespaces.get(prefix);
  if (uri === undefined) return `${prefix} is not a prefix of namespaces`;
  return { key: keyOf(uri, name.slice(colon + 1)), name };
}

/** Escapes text or an attribute value, with a character reference for what the encoding lacks. */
function escapeXml(
  text: string,
  encoding: TextEncoding,
  attribute: boolean,
  where: Position,
): string {
  const invalid = NOT_XML.exec(text);
  if (invalid) {
    const code = (invalid[0].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
    throw new FormatError(`holds U+${code}, which XML 1.0 does not allow`, where);
  }
  let escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  escaped = escaped.replaceAll("\r", "&#xD;");
  if (attribute) {
    escaped = escaped.replaceAll('"', "&quot;").replaceAll("\t", "&#x9;").replaceAll("\n", "&#xA;");
  }
  if (encoding === "utf-8") return escaped;
  return escaped.replace(/[\u{80}-\u{10FFFF}]/gu, (char) =>
    firstUnencodable(char, encoding) < 0
      ? char
      : `&#x${(char.codePointAt(0) ?? 0).toString(16).toUpperCase()};`,
  );
}

/** The text of a scalar; a number JavaScript would write with an exponent is refused. */
function text(value: string | number | boolean, where: Position): string {
  const written = String(value);
  if (typeof value === "number" && (/e/i.test(written) || Object.is(value, -0))) {
    throw new FormatError(
      `${written} would not be written as a plain decimal number: give it as a decimal string`,
      where,
    );
  }
  return written;
}

const scalar = (value: unknown): value is string | number | boolean =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean";

/**
 * Writes documents as one XML file. An object becomes an element with a child per property, in
 * order; a string, a number or a boolean becomes text, or an attribute when the format says so.
 */
export function renderXml(format: XmlFormat, documents: readonly unknown[]): Uint8Array {
  if (isDescribedXml(format)) return renderDescribed(format, documents);
  if (format.wrapper === undefined && documents.length !== 1) {
    throw new FormatError(
      `without a wrapper element, an XML file holds one document, not ${documents.length}`,
    );
  }
  const eol = format.lineEnding === "crlf" ? "\r\n" : "\n";
  const out: string[] = [];
  const line = (depth: number, text: string) => {
    out.push(format.indent > 0 ? `${" ".repeat(depth * format.indent)}${text}${eol}` : text);
  };

  const nameOf = (key: string, where: Position) => {
    const name = format.names.get(key) ?? key;
    if (!NAME.test(name)) {
      throw new FormatError(
        `${JSON.stringify(name)} is not an XML name: give it one in names`,
        where,
      );
    }
    return name;
  };

  const element = (
    name: string,
    value: unknown,
    depth: number,
    where: Position,
    extra = "",
  ): void => {
    const path = where.path ?? "";
    if (scalar(value)) {
      line(
        depth,
        `<${name}${extra}>${escapeXml(text(value, where), format.encoding, false, where)}</${name}>`,
      );
      return;
    }
    if (!isObject(value)) {
      throw new FormatError(
        value === null
          ? "is null, which XML cannot tell from an empty value"
          : "is an array inside an array",
        where,
      );
    }
    let attributes = extra;
    const attributeNames = new Set(extra ? ["xmlns"] : []);
    const children: [string, unknown][] = [];
    for (const [key, child] of Object.entries(value)) {
      const at: Position = { ...where, path: path ? `${path}.${key}` : key };
      if (format.attributes.has(key)) {
        if (!scalar(child))
          throw new FormatError(
            "is an attribute, so it must be a string, a number or a boolean",
            at,
          );
        const attribute = nameOf(key, at);
        if (attribute === "xmlns" || attributeNames.has(attribute)) {
          throw new FormatError(`would be a second attribute named ${attribute}`, at);
        }
        attributeNames.add(attribute);
        attributes += ` ${attribute}="${escapeXml(text(child, at), format.encoding, true, at)}"`;
      } else {
        children.push([key, child]);
      }
    }
    if (children.length === 0) {
      line(depth, `<${name}${attributes}/>`);
      return;
    }
    line(depth, `<${name}${attributes}>`);
    for (const [key, child] of children) {
      const at: Position = { ...where, path: path ? `${path}.${key}` : key };
      const childName = nameOf(key, at);
      if (!Array.isArray(child)) {
        element(childName, child, depth + 1, at);
        continue;
      }
      const itemName = format.items.get(key);
      if (itemName === undefined) {
        child.forEach((item, index) => {
          element(childName, item, depth + 1, { ...at, path: `${at.path}[${index}]` });
        });
      } else if (child.length === 0) {
        line(depth + 1, `<${childName}/>`);
      } else {
        line(depth + 1, `<${childName}>`);
        child.forEach((item, index) => {
          element(itemName, item, depth + 2, { ...at, path: `${at.path}[${index}]` });
        });
        line(depth + 1, `</${childName}>`);
      }
    }
    line(depth, `</${name}>`);
  };

  const xmlns =
    format.namespace === undefined
      ? ""
      : ` xmlns="${escapeXml(format.namespace, format.encoding, true, {})}"`;
  documents.forEach((document, index) => {
    checkJsonValue(document, "", index + 1);
    if (!isObject(document)) throw new FormatError("is not an object", { document: index + 1 });
  });
  if (format.declaration) {
    out.push(`<?xml version="1.0" encoding="${declaredName(format.encoding, format.bom)}"?>${eol}`);
  }
  if (format.wrapper === undefined) {
    element(format.root, documents[0], 0, { document: 1 }, xmlns);
  } else {
    if (documents.length === 0) {
      line(0, `<${format.wrapper}${xmlns}/>`);
    } else {
      line(0, `<${format.wrapper}${xmlns}>`);
      documents.forEach((document, index) => {
        element(format.root, document, 1, { document: index + 1 });
      });
      line(0, `</${format.wrapper}>`);
    }
  }
  if (format.indent === 0) out.push(eol);
  return encode(out.join(""), format.encoding, format.bom);
}

/** Whether a format describes its documents, so that it can read them too. */
export const isDescribedXml = (format: XmlFormat): format is XmlFormat & DescribedXml =>
  format.tree !== undefined && format.plan !== undefined;

/** Writes documents as the fields and records of the format describe them. */
function renderDescribed(
  format: XmlFormat & DescribedXml,
  documents: readonly unknown[],
): Uint8Array {
  const { tree, plan, encoding } = format;
  const eol = format.lineEnding === "crlf" ? "\r\n" : "\n";
  const declarations = [
    ...(format.namespace === undefined ? [] : [["xmlns", format.namespace] as const]),
    ...[...format.namespaces].map(([prefix, uri]) => [`xmlns:${prefix}`, uri] as const),
  ]
    .map(([name, uri]) => ` ${name}="${escapeXml(uri, encoding, true, {})}"`)
    .join("");

  // The elements around the documents are written when there are none too: a file without them is
  // not a file without documents.
  const around = new Set(wayToDocuments(plan.node));
  const out: string[] = [];
  const line = (depth: number, written: string) => {
    out.push(format.indent > 0 ? `${" ".repeat(depth * format.indent)}${written}${eol}` : written);
  };
  /** The text of a field as the file holds it, or undefined when it is left out. */
  const cell = (
    column: Parameters<typeof writtenCell>[0],
    item: WrittenItem,
    attribute: boolean,
  ): string | undefined => {
    const { text: value, at } = writtenCell(column, item);
    if (value === "") return format.missingValues === "empty" ? "" : undefined;
    const text = toFileText(column, value, () => at);
    refusePadding(format.trimValues, column, text, at);
    return escapeXml(text, encoding, attribute, at);
  };
  /**
   * Writes an element and what is in it. An element that holds nothing is left out, unless it is
   * an item itself or the format writes the missing values.
   */
  const element = (
    node: PlanNode,
    item: WrittenItem,
    depth: number,
    keep: boolean,
    extra = "",
  ): void => {
    let start = `<${node.name}${extra}`;
    let attributes = 0;
    for (const { column, name } of node.attributes.values()) {
      const text = cell(column, item, true);
      if (text === undefined) continue;
      start += ` ${name}="${text}"`;
      attributes++;
    }
    const filled = keep || attributes > 0 || format.missingValues === "empty";
    if (node.field) {
      const text = cell(node.field.column, item, false);
      if (text !== undefined && text !== "") line(depth, `${start}>${text}</${node.name}>`);
      else if (text === "" || filled) line(depth, `${start}/>`);
      return;
    }
    const at = out.length;
    line(depth, `${start}>`);
    for (const child of node.children.values()) {
      if (child.record) repeated(child, item, depth + 1);
      else element(child, item, depth + 1, around.has(child));
    }
    if (out.length > at + 1) line(depth, `</${node.name}>`);
    else {
      out.length = at;
      if (filled) line(depth, `${start}/>`);
    }
  };
  const repeated = (node: PlanNode, item: WrittenItem, depth: number): void => {
    const record = node.record as Plan;
    const list = record.isDocument
      ? itemsToWrite(tree, documents)
      : writtenItems(item.value, record.source as string, item.where);
    for (const inner of list) element(record.node, inner, depth, true);
  };

  if (format.declaration) {
    out.push(`<?xml version="1.0" encoding="${declaredName(encoding, format.bom)}"?>${eol}`);
  }
  const top = plan.node.children.values().next().value as PlanNode;
  if (top.record) {
    const item = onlyItem(
      tree,
      documents,
      (found) => `without a wrapper element, an XML file holds one <${format.root}>, not ${found}`,
    );
    element(top.record.node, item, 0, true, declarations);
  } else {
    element(top, { value: fileValues(tree, documents), where: {} }, 0, true, declarations);
  }
  if (format.indent === 0) out.push(eol);
  return encode(out.join(""), encoding, format.bom);
}
