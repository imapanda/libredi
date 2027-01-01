import { type Choices, ProposalError, quoted } from "./choices.ts";
import { fieldName, UniqueNames } from "./names.ts";
import { type SampleNode, type Shape, shapeOf } from "./sample-tree.ts";
import { guessColumn, type NumberSigns, numberSigns } from "./values.ts";

/*
 * Drafts the fields and records of an XML or a JSON file: which element is a document, which
 * repeat in it, and what each value is.
 */

type Draft = Record<string, unknown>;

/** Where the documents of a tree are. */
export interface Documents {
  /** The names around the documents, outermost first. */
  readonly around: readonly string[];
  readonly nodes: readonly SampleNode[];
}

const names = (node: SampleNode) => new Set(node.children.map(({ name }) => name));

/** Whether something repeats inside a node, at any depth. */
const holdsLists = (node: SampleNode): boolean =>
  node.children.length > names(node).size ||
  node.children.some((child) => child.inList || holdsLists(child));

/** The first list under a node that is reached by elements that do not repeat. */
function firstList(node: SampleNode): { path: string[]; items: SampleNode[] } | undefined {
  for (const name of names(node)) {
    const items = node.children.filter((child) => child.name === name);
    if (items.length > 1 || items[0]?.inList) return { path: [name], items };
  }
  for (const child of node.children) {
    const found = firstList(child);
    if (found) return { path: [child.name, ...found.path], items: found.items };
  }
  return undefined;
}

/** The nodes at a path of names, for an author who says where the documents are. */
function nodesAt(root: SampleNode, path: readonly string[]): SampleNode[] {
  const [first, ...rest] = path;
  if (root.name !== first) return [];
  return rest.reduce<SampleNode[]>(
    (nodes, name) => nodes.flatMap((node) => node.children.filter((child) => child.name === name)),
    [root],
  );
}

/**
 * Finds the documents of a tree: a list whose items hold lists of their own, or that is alone in
 * the file; otherwise the whole file is one document, and its lists are its lines.
 */
export function findDocuments(
  root: SampleNode,
  given: string | undefined,
  at: string,
  choices: Choices,
): Documents {
  if (given !== undefined) {
    const path = given.split("/").filter((name) => name !== "");
    const nodes = nodesAt(root, path);
    if (nodes.length === 0) {
      throw new ProposalError(
        `The sample has nothing at ${given}: give the names from the outermost one, such as Export/Orders/Order.`,
      );
    }
    choices.add("sure", at, `each ${path[path.length - 1]} is a document`, "you said so");
    return { around: path.slice(0, -1), nodes };
  }
  const list = firstList(root);
  const whole = { around: [], nodes: [root] };
  if (list === undefined) {
    choices.add(
      "guess",
      at,
      "the whole file is one document",
      "nothing repeats in the sample",
      "one document out of several, in a wrapper, if a file may hold more",
    );
    return whole;
  }
  const name = list.path[list.path.length - 1] as string;
  const path = [root.name, ...list.path].filter((step) => step !== "");
  const alone = firstContent(root, list.path);
  if (list.items.some(holdsLists)) {
    choices.add(
      "likely",
      at,
      `each ${name} is a document`,
      `it repeats, and holds lists of its own`,
      `the whole file is one document, and ${name} is a list in it`,
    );
  } else if (alone) {
    choices.add(
      "guess",
      at,
      `each ${name} is a document`,
      "it repeats, and there is nothing else in the file",
      `a row of a document, or the whole file is one document`,
    );
  } else {
    choices.add(
      "guess",
      at,
      "the whole file is one document",
      `${name} repeats, holds no list of its own, and is next to other values`,
      `each ${name} is a document: --document ${path.join("/")}`,
    );
    return whole;
  }
  return { around: path.slice(0, -1), nodes: list.items };
}

/** Whether nothing but the way to a list is in a tree. */
function firstContent(root: SampleNode, path: readonly string[]): boolean {
  let node = root;
  for (const name of path) {
    if (names(node).size !== 1 || node.attributes.size > 0) return false;
    node = node.children.find((child) => child.name === name) as SampleNode;
  }
  return true;
}

/** Every text of a shape and of what is in it, to see how its numbers are written. */
function* textsOf(shape: Shape): Generator<string> {
  for (const values of shape.attributes.values()) yield* values;
  if (!shape.kinds.has("number")) yield* shape.texts;
  for (const child of shape.children.values()) yield* textsOf(child);
}

/** The decimal mark and the thousands separator that the texts of some documents show. */
export const signsOf = (shape: Shape): ReturnType<typeof numberSigns> =>
  numberSigns(textsOf(shape));

/** Drafts the fields and the records of a shape. `at` is where they go in the description. */
export function describeShape(
  shape: Shape,
  syntax: "xml" | "json",
  signs: NumberSigns,
  at: string,
  choices: Choices,
): { fields: Draft[]; records: Draft[] } {
  const fields: Draft[] = [];
  const records: Draft[] = [];
  const unique = new UniqueNames();
  const field = (path: string, values: readonly string[], kinds: ReadonlySet<string>) => {
    const index = fields.length;
    const draft = {
      path,
      field: unique.take(fieldName(path.replace(/[@/:.]+/g, " ").trim(), "value")),
    };
    const options = valueOptions(
      path,
      values,
      kinds,
      syntax,
      signs,
      `${at}/fields/${index}`,
      choices,
    );
    fields.push({ ...draft, ...options });
  };
  const walk = (node: Shape, path: string) => {
    for (const [name, values] of node.attributes)
      field(path === "" ? `@${name}` : `${path}/@${name}`, values, new Set(["string"]));
    const holds = node.texts.some((text) => text !== "");
    if (node.children.size === 0) {
      // An element that is always empty and has attributes holds nothing itself.
      if (holds || node.attributes.size === 0)
        field(path === "" ? "." : path, node.texts, node.kinds);
      return;
    }
    if (holds) {
      choices.add(
        "guess",
        at,
        `the text of ${path || "the document"} is left out`,
        "it holds other elements too, and a format reads one or the other",
        "unknown: ignore, so that a reader passes over it",
      );
    }
    for (const child of node.children.values()) {
      const inner = path === "" ? child.name : `${path}/${child.name}`;
      if (!child.repeats) {
        walk(child, inner);
        continue;
      }
      const own = `${at}/records/${records.length}`;
      const container = inner.split("/");
      // Lines/Line gives lines: the element around a list has its name.
      const named =
        node.children.size === 1 && container.length > 1
          ? container[container.length - 2]
          : child.name;
      const source = unique.take(fieldName(named as string, "items"));
      choices.add(
        "sure",
        own,
        `${inner} repeats: each one is an item of ${source}`,
        `the sample has ${child.texts.length + child.children.size > 1 ? "several" : "a list"} in one parent`,
      );
      const place = records.length;
      records.push({});
      const described = describeShape({ ...child, repeats: false }, syntax, signs, own, choices);
      records[place] = {
        path: inner,
        source,
        ...(described.fields.length > 0 ? { fields: described.fields } : {}),
        ...(described.records.length > 0 ? { records: described.records } : {}),
      };
    }
  };
  walk(shape, "");
  return { fields, records };
}

/** What a value is: as JSON says it, or from its texts. */
function valueOptions(
  path: string,
  values: readonly string[],
  kinds: ReadonlySet<string>,
  syntax: "xml" | "json",
  signs: NumberSigns,
  at: string,
  choices: Choices,
): Draft {
  const real = new Set([...kinds].filter((kind) => kind !== "null"));
  if (real.size > 1) {
    choices.add(
      "guess",
      at,
      `${path} is a text`,
      `it is a ${[...real].join(" here and a ")} there, and a format reads one of them: the sample is not read until the export always writes the same`,
      "type: decimal, integer or boolean, if that is the one it keeps",
    );
    return {};
  }
  if (real.has("boolean")) {
    choices.add("sure", at, `${path} is true or false`, "JSON says so");
    return { type: "boolean" };
  }
  const filled = values.filter((value) => value !== "");
  if (real.has("number")) {
    const shown = quoted(filled[0] as string);
    const large = filled.find(
      (value) => !Number.isSafeInteger(Number(value)) && /^-?[0-9]+$/.test(value),
    );
    if (large !== undefined) {
      choices.add(
        "likely",
        at,
        `${path} is a decimal number`,
        `${quoted(large)} is larger than a whole number can be without losing digits`,
      );
      return { type: "decimal" };
    }
    const whole = filled.every((value) => /^-?[0-9]+$/.test(value));
    if (whole) {
      choices.add(
        "guess",
        at,
        `${path} is a whole number`,
        `the sample has ${shown}`,
        "type: decimal, for a quantity or an amount that may have decimals",
      );
      return { type: "integer" };
    }
    choices.add(
      "sure",
      at,
      `${path} is a decimal number`,
      `the sample has ${quoted(filled.find((value) => !/^-?[0-9]+$/.test(value)) as string)}`,
    );
    return { type: "decimal" };
  }
  if (
    syntax === "xml" &&
    kinds.has("string") &&
    filled.length > 0 &&
    filled.every((value) => value === "true" || value === "false")
  ) {
    choices.add("likely", at, `${path} is true or false`, "the sample has nothing else", "a text");
    return { type: "boolean" };
  }
  const guess = guessColumn(values, signs);
  choices.add(guess.confidence, at, `${path} is ${guess.choice}`, guess.because, guess.otherwise);
  const number = guess.options.type === "decimal" || guess.options.type === "integer";
  // In JSON, a number between quotes is a text that holds one.
  return number && syntax === "json" ? { ...guess.options, numbers: "string" } : guess.options;
}

/** Rows: items without lists, several of which have the same value in a field at the start. */
export function groupRows(
  nodes: readonly SampleNode[],
  fields: readonly Draft[],
  choices: Choices,
): Draft | undefined {
  if (nodes.length < 2 || nodes.some(holdsLists)) return undefined;
  const valueAt = (node: SampleNode, path: string): string => {
    let current: SampleNode | undefined = node;
    for (const name of path.split("/")) {
      if (name.startsWith("@")) return current?.attributes.get(name.slice(1)) ?? "";
      current = current?.children.find((child) => child.name === name);
    }
    return current?.text.trim() ?? "";
  };
  for (const { path, field } of fields as readonly { path: string; field: string }[]) {
    const values = nodes.map((node) => valueAt(node, path));
    if (values.includes("")) continue;
    const runs = values.filter((value, index) => index === 0 || value !== values[index - 1]);
    if (runs.length === values.length || new Set(runs).size !== runs.length || runs.length === 1)
      continue;
    choices.add(
      "guess",
      "/rows",
      `each one is a row, and the rows with the same ${path} are one document`,
      "its value repeats on rows that follow each other",
      "no rows, if each one is a document of its own",
    );
    return { source: "rows", groupBy: [field] };
  }
  return undefined;
}

export { shapeOf };
