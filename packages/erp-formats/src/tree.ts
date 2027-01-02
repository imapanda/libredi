// The description of a file that is a tree, shared by XML and JSON: which elements or properties
// hold the values of a document, and which repeat. The syntax of a path, and reading and writing
// the characters, are the business of each format.
import { FormatError, type LayoutProblem, type Position, shown, TooLargeError } from "./errors.ts";
import {
  type Column,
  type ColumnConfig,
  columnProblems,
  formatProblems,
  normalizeColumn,
  type ValueDefaults,
} from "./layout.ts";
import { MAX_FILE_VALUES } from "./limits.ts";
import {
  documentAt,
  formatCell,
  fromFileText,
  itemsOf,
  MAX_RECORDS,
  parseCellAt,
  type ReadLimits,
  sharedValue,
} from "./records.ts";
import {
  getPath,
  isObject,
  type JsonObject,
  type JsonValue,
  setPath,
  trimBlanks,
} from "./values.ts";

/** A value of the file: a column whose place is a path, which is also its name in messages. */
export interface TreeField extends Column {
  path: string;
}

/** An element or an array that repeats: each one is an item of the list at `source`. */
export interface TreeRecord<F extends TreeField = TreeField> {
  path: string;
  source: string;
  fields: F[];
  records: TreeRecord<F>[];
}

/** What a format says of its documents, when it describes them: see contracts/erp-formats. */
export interface TreeLayout<F extends TreeField = TreeField> {
  /** Values written once for the file, the same in every document it holds. */
  file: F[];
  fields: F[];
  records: TreeRecord<F>[];
  /**
   * For a file whose repeated part is a row and not a document: the list of the document that the
   * rows are, and the fields whose change starts the next document.
   */
  rows?: { source: string; groupBy: string[] };
  /** Whether a reader leaves out what the format does not describe, or refuses it. */
  unknown: "error" | "ignore";
}

export type TreeFieldConfig = Omit<ColumnConfig, "name" | "value"> & {
  path: string;
  value?: string | number | boolean;
};

export interface TreeRecordConfig {
  path: string;
  source: string;
  fields?: TreeFieldConfig[];
  records?: TreeRecordConfig[];
}

export interface TreeConfig extends ValueDefaults {
  file?: TreeFieldConfig[];
  fields?: TreeFieldConfig[];
  records?: TreeRecordConfig[];
  rows?: { source: string; groupBy?: string[] };
  unknown?: "error" | "ignore";
}

/** One step of a path: what tells it from its siblings, and how the file writes it. */
export interface Step {
  key: string;
  name: string;
}

export interface ParsedPath {
  steps: Step[];
  /** XML: the attribute at the end of the path. */
  attribute?: Step;
}

/** Cuts a path of the format, or says what is wrong with it. */
export type PathParser = (path: string) => ParsedPath | string;

/** A field with its number in its record, for a reader to know which it has seen. */
export interface PlannedField<F extends TreeField = TreeField> {
  index: number;
  column: F;
}

/** A node of the file as the format describes it. */
export interface PlanNode<F extends TreeField = TreeField> {
  /** As the file writes it. */
  name: string;
  /** The value that the node itself holds: the text of an element, a scalar. */
  field?: PlannedField<F>;
  attributes: Map<string, PlannedField<F> & { name: string }>;
  children: Map<string, PlanNode<F>>;
  /** For a node that repeats: what each one is. */
  record?: Plan<F>;
}

/** What one document, one item or the file as a whole holds. */
export interface Plan<F extends TreeField = TreeField> {
  /** The list its items are in; none for the document itself and for the file. */
  source?: string;
  /** Whether each item is a document (or a row of one). */
  isDocument: boolean;
  fields: F[];
  node: PlanNode<F>;
}

const overlaps = (a: string, b: string) =>
  a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

/** The keys of a format that only mean something with fields or records, in XML and in JSON. */
export const DESCRIBED_KEYS = [
  "file",
  "rows",
  "unknown",
  "missingValues",
  "trimValues",
  "decimalMark",
  "thousandsSeparator",
  "sign",
  "datePattern",
  "twoDigitYearsFrom",
] as const;

/** Why a reader would not get back a text that a format always writes, if it would not. */
export const edgeProblem = (text: string): string | undefined =>
  trimBlanks(text) === text ? undefined : "starts or ends with a space, which a reader drops";

/** Refuses a text with spaces around it, when the format takes them for padding. */
export function refusePadding(
  trimValues: boolean,
  column: TreeField,
  text: string,
  where: Position,
): void {
  if (!trimValues || column.type !== "string" || column.value !== undefined) return;
  if (text === column.emptyAs || trimBlanks(text) === text) return;
  throw new FormatError(
    `${shown(text)} starts or ends with a space, which a reader would drop (trimValues)`,
    where,
  );
}

/** Checks the description of a tree and fills in its defaults. Problems are added to the list. */
export function treeLayout<F extends TreeField>(
  raw: TreeConfig,
  problems: LayoutProblem[],
  complete: (field: TreeField, raw: TreeFieldConfig, at: string) => F,
): TreeLayout<F> {
  problems.push(...formatProblems(raw));
  const fieldsOf = (fields: readonly TreeFieldConfig[], at: string): F[] =>
    fields.map((config, index) => {
      const { value, ...rest } = config;
      const column: ColumnConfig = {
        ...rest,
        name: config.path,
        ...(value === undefined ? {} : { value: String(value) }),
      };
      const normalized = normalizeColumn(column, raw);
      for (const { path, message } of columnProblems(normalized, column, raw)) {
        problems.push({ path: `${at}/${index}${path}`, message });
      }
      return complete({ ...normalized, path: config.path }, config, `${at}/${index}`);
    });
  /** No two values of an item may be at the same place in the document, nor one inside another. */
  const checkPlaces = (places: readonly { place: string; at: string }[]) => {
    places.forEach(({ place, at }, index) => {
      const other = places.slice(0, index).find((earlier) => overlaps(earlier.place, place));
      if (other === undefined) return;
      problems.push({
        path: at,
        message:
          other.place === place
            ? `${place} is already given by ${other.at}`
            : `${place} overlaps ${other.place}, given by ${other.at}`,
      });
    });
  };
  const placesOf = (
    fields: readonly F[],
    records: readonly TreeRecord<F>[],
    at: string,
    fieldsAt = `${at}/fields`,
  ) => [
    ...fields.flatMap((field, index) =>
      field.field === undefined ? [] : [{ place: field.field, at: `${fieldsAt}/${index}/field` }],
    ),
    ...records.map((record, index) => ({
      place: record.source,
      at: `${at}/records/${index}/source`,
    })),
  ];
  const recordsOf = (records: readonly TreeRecordConfig[], at: string): TreeRecord<F>[] =>
    records.map((record, index) => {
      const own = `${at}/${index}`;
      const fields = fieldsOf(record.fields ?? [], `${own}/fields`);
      const inner = recordsOf(record.records ?? [], `${own}/records`);
      if (fields.length + inner.length === 0) {
        problems.push({ path: own, message: "has no fields and no records" });
      }
      checkPlaces(placesOf(fields, inner, own));
      return { path: record.path, source: record.source, fields, records: inner };
    });
  const layout: TreeLayout<F> = {
    file: fieldsOf(raw.file ?? [], "/file"),
    fields: fieldsOf(raw.fields ?? [], "/fields"),
    records: recordsOf(raw.records ?? [], "/records"),
    unknown: raw.unknown ?? "error",
  };
  if (layout.fields.length + layout.records.length === 0) {
    problems.push({ path: "", message: "describes no fields and no records" });
  }
  const filePlaces = placesOf(layout.file, [], "", "/file");
  if (raw.rows === undefined) {
    checkPlaces([...filePlaces, ...placesOf(layout.fields, layout.records, "")]);
    return layout;
  }
  // The fields of a row are in the row, and those of the file in the document around it.
  checkPlaces(placesOf(layout.fields, layout.records, ""));
  checkPlaces([...filePlaces, { place: raw.rows.source, at: "/rows/source" }]);
  const groupBy = raw.rows.groupBy ?? [];
  groupBy.forEach((path, index) => {
    if (!layout.fields.some((field) => field.field === path)) {
      problems.push({ path: `/rows/groupBy/${index}`, message: `no field gives ${path}` });
    }
  });
  return { ...layout, rows: { source: raw.rows.source, groupBy } };
}

/**
 * The nodes of the file, from its description. `document` is the node of a document (or of a row)
 * with what is in it. Places that cannot go together are problems, each at its path.
 */
export function planRecord<F extends TreeField>(
  record: Pick<TreeRecord<F>, "fields" | "records"> & { source?: string },
  node: PlanNode<F>,
  isDocument: boolean,
  parse: PathParser,
  problems: LayoutProblem[],
  at: string,
): Plan<F> {
  const plan: Plan<F> = {
    ...(record.source === undefined ? {} : { source: record.source }),
    isDocument,
    fields: record.fields,
    node,
  };
  planFields(record.fields, node, parse, problems, `${at}/fields`);
  for (const [index, inner] of record.records.entries()) {
    const own = `${at}/records/${index}`;
    const found = recordNode(inner.path, node, parse);
    if (typeof found === "string") problems.push({ path: `${own}/path`, message: found });
    else found.record = planRecord(inner, emptyNode(found.name), false, parse, problems, own);
  }
  return plan;
}

/** The node that repeats for a record, or why it cannot be there. */
function recordNode<F extends TreeField>(
  path: string,
  from: PlanNode<F>,
  parse: PathParser,
): PlanNode<F> | string {
  const parsed = parse(path);
  if (typeof parsed === "string") return parsed;
  if (parsed.attribute !== undefined) return "is an attribute, which does not repeat";
  if (parsed.steps.length === 0) return "is the record itself";
  const found = descend(from, parsed.steps);
  if (typeof found === "string") return found;
  return found.record || found.field || found.children.size > 0 || found.attributes.size > 0
    ? "is already the place of something else"
    : found;
}

export const emptyNode = <F extends TreeField>(name: string): PlanNode<F> => ({
  name,
  attributes: new Map(),
  children: new Map(),
});

export function planFields<F extends TreeField>(
  fields: readonly F[],
  node: PlanNode<F>,
  parse: PathParser,
  problems: LayoutProblem[],
  at: string,
): void {
  for (const [index, column] of fields.entries()) {
    const message = placeField({ index, column }, node, parse);
    if (message !== undefined) problems.push({ path: `${at}/${index}/path`, message });
  }
}

/** Puts a field at its place, or says why it cannot be there. */
function placeField<F extends TreeField>(
  field: PlannedField<F>,
  from: PlanNode<F>,
  parse: PathParser,
): string | undefined {
  const parsed = parse(field.column.path);
  if (typeof parsed === "string") return parsed;
  const { steps, attribute } = parsed;
  const found = descend(from, steps);
  if (typeof found === "string") return found;
  if (found.record) return "repeats: its values are described in its record";
  if (attribute !== undefined) {
    if (found.attributes.has(attribute.key)) return "is already the place of another field";
    found.attributes.set(attribute.key, { ...field, name: attribute.name });
    return undefined;
  }
  if (found.field) return "is already the place of another field";
  if (found.children.size > 0) return "holds other fields or records, not a value";
  found.field = field;
  return undefined;
}

/** The node at the end of some steps, made on the way; or why there cannot be one. */
export function descend<F extends TreeField>(
  from: PlanNode<F>,
  steps: readonly Step[],
): PlanNode<F> | string {
  let node = from;
  for (const { key, name } of steps) {
    if (node.field) return `goes through ${node.name}, which holds a value`;
    if (node.record) return `goes through ${node.name}, which repeats: describe it in its record`;
    let next = node.children.get(key);
    if (next === undefined) {
      next = emptyNode(name);
      node.children.set(key, next);
    }
    node = next;
  }
  return node;
}

/** An item being read: a document, a row, an item of a list, or what the file says once. */
export class ItemReader<F extends TreeField> {
  readonly plan: Plan<F>;
  readonly value: JsonObject = {};
  readonly #seen: Uint8Array;

  constructor(plan: Plan<F>) {
    this.plan = plan;
    this.#seen = new Uint8Array(plan.fields.length);
  }

  /** Gives a field the value of its cell in the file. */
  set({ index, column }: PlannedField<F>, text: string, where: () => Position): void {
    this.#seen[index] = 1;
    const value = parseCellAt(column, fromFileText(column, text, where), where);
    if (value !== undefined && column.field !== undefined) setPath(this.value, column.field, value);
  }

  /** The list of an inner record, made when its first item comes. */
  add(source: string, item: JsonObject): void {
    const list = getPath(this.value, source, {});
    if (Array.isArray(list)) list.push(item);
    else setPath(this.value, source, [item]);
  }

  /** Once the item is read: what the format requires must have been there. */
  finish(where: () => Position): void {
    const missing = this.plan.fields.find(
      (column, index) => this.#seen[index] === 0 && (column.required || column.value !== undefined),
    );
    if (missing === undefined) return;
    const at = where();
    throw new FormatError(
      missing.value === undefined
        ? "is required but missing"
        : `is missing: the format expects ${JSON.stringify(missing.value)}`,
      { ...at, column: missing.path },
    );
  }
}

/** Counts the items and the values of a file, and refuses more than it may have (see ReadLimits). */
export class ItemCounter {
  readonly #most: number;
  readonly #mostValues: number;
  #count = 0;
  #values = 0;

  constructor({ maxRecords = MAX_RECORDS, maxValues = MAX_FILE_VALUES }: ReadLimits = {}) {
    this.#most = maxRecords;
    this.#mostValues = maxValues;
  }

  addValue(where: () => Position): void {
    this.#values++;
    if (this.#values <= this.#mostValues) return;
    throw new TooLargeError("maxValues", this.#mostValues, where());
  }

  add(where: () => Position): void {
    this.#count++;
    if (this.#count <= this.#most) return;
    throw new TooLargeError("maxRecords", this.#most, where());
  }
}

/** Puts the items that a file repeats together into documents. */
export class DocumentCollector<F extends TreeField> {
  readonly documents: JsonObject[] = [];
  readonly #most: number;
  readonly #layout: TreeLayout<F>;
  readonly #seen = new Map<string, number>();
  #key: string | undefined;

  constructor(layout: TreeLayout<F>, { maxDocuments = Number.POSITIVE_INFINITY }: ReadLimits = {}) {
    this.#most = maxDocuments;
    this.#layout = layout;
  }

  add(item: JsonObject, where: () => Position): void {
    const { rows } = this.#layout;
    if (rows === undefined) {
      this.#refuseMore(where);
      this.documents.push(item);
      return;
    }
    const key = JSON.stringify(rows.groupBy.map((path) => getPath(item, path, {}) ?? null));
    const current = this.documents[this.documents.length - 1];
    if (current !== undefined && key === this.#key) {
      (getPath(current, rows.source, {}) as JsonValue[]).push(item);
      return;
    }
    const earlier = this.#seen.get(key);
    if (earlier !== undefined) {
      throw new FormatError(
        `continues document ${earlier}, after another document: its rows must follow each other`,
        where(),
      );
    }
    this.#refuseMore(where);
    const document: JsonObject = {};
    setPath(document, rows.source, [item]);
    this.documents.push(document);
    this.#seen.set(key, this.documents.length);
    this.#key = key;
  }

  #refuseMore(where: () => Position): void {
    if (this.documents.length < this.#most) return;
    throw new TooLargeError("maxDocuments", this.#most, where());
  }

  /** Gives each document what the file says once for all. */
  finish(file: JsonObject | undefined): JsonObject[] {
    if (file === undefined) return this.documents;
    for (const document of this.documents) {
      for (const { field } of this.#layout.file) {
        const value = field === undefined ? undefined : getPath(file, field, {});
        if (value !== undefined) setPath(document, field as string, value as JsonValue);
      }
    }
    return this.documents;
  }
}

/** What a writer needs of an item: where it is in the documents, and the item itself. */
export interface WrittenItem {
  value: JsonObject;
  /** Position of the item, its path in the document included. */
  where: Position;
}

/**
 * The items that a file repeats, from its documents: the documents, or their rows. The documents
 * are taken from their list one at a time, and none is kept.
 */
export function* itemsToWrite<F extends TreeField>(
  tree: TreeLayout<F>,
  documents: readonly unknown[],
): Generator<WrittenItem> {
  for (let d = 0; d < documents.length; d++) {
    const where: Position = { document: d + 1 };
    const document = documentAt(documents, d);
    if (tree.rows === undefined) {
      yield { value: document, where };
      continue;
    }
    const { source } = tree.rows;
    let empty = true;
    for (const item of writtenItems(document, source, where)) {
      empty = false;
      yield item;
    }
    // Its rows are all that the file would say of it: nothing would be left.
    if (empty) {
      throw new FormatError("has no rows: nothing of the document would be in the file", {
        ...where,
        path: source,
      });
    }
  }
}

/** The only item of a file that holds one; an error when there are more, or none. */
export function onlyItem<F extends TreeField>(
  tree: TreeLayout<F>,
  documents: readonly unknown[],
  refusal: (found: string) => string,
): WrittenItem {
  const items = itemsToWrite(tree, documents);
  const first = items.next();
  if (first.done) throw new FormatError(refusal("none"));
  if (!items.next().done) throw new FormatError(refusal("several"));
  return first.value;
}

/** The items of a list of `value`, each with its path. */
export function* writtenItems(
  value: JsonObject,
  source: string,
  where: Position,
): Generator<WrittenItem> {
  const prefix = where.path === undefined ? "" : `${where.path}.`;
  for (const [item, path] of itemsOf(value, source, where)) {
    const at = { ...where, path: `${prefix}${path}` };
    if (!isObject(item)) throw new FormatError("is not an object", at);
    yield { value: item, where: at };
  }
}

/** The text of a field of an item, as `formatCell` gives it: empty, or emptyAs, for no value. */
export function writtenCell(column: TreeField, item: WrittenItem): { text: string; at: Position } {
  const prefix = item.where.path === undefined ? "" : `${item.where.path}.`;
  const at: Position = {
    ...item.where,
    column: column.path,
    ...(column.field === undefined ? {} : { path: `${prefix}${column.field}` }),
  };
  const value = column.field === undefined ? undefined : getPath(item.value, column.field, at);
  return { text: formatCell(column, value, at), at };
}

/** An object with the values that the file says once, which every document must share. */
export function fileValues(tree: TreeLayout, documents: readonly unknown[]): JsonObject {
  const values: JsonObject = {};
  for (const { field, path } of tree.file) {
    if (field === undefined) continue;
    const value = sharedValue(documents, field, { record: "file", column: path });
    if (value !== undefined && value !== null) setPath(values, field, value as JsonValue);
  }
  return values;
}

/** The nodes that lead to the documents, the one that holds them last; none when they are at the top. */
export function wayToDocuments(node: PlanNode): PlanNode[] {
  for (const child of node.children.values()) {
    if (child.record?.isDocument) return [node];
    const way = wayToDocuments(child);
    if (way.length > 0) return [node, ...way];
  }
  return [];
}
