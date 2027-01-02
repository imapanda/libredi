import type { Components } from "@libredi/contracts/api";
import { canonical } from "./changes.ts";

type Flow = Components["schemas"]["Flow"];
type Endpoint = Components["schemas"]["Endpoint"];
type Mapping = Components["schemas"]["Mapping"];

/** What decides which production flow a test flow replaces, as the api's promotion does. */
/**
 * Whether two flows handle the same message. Partners belong to one environment, so a test flow
 * and a production flow are compared by the name of their partner, as the promotion finds it:
 * pass `partnerName` for that.
 */
export function sameMessage(
  a: Flow,
  b: Flow,
  partnerName: (flow: Flow) => string = (flow) => flow.partnerId,
): boolean {
  return (
    partnerName(a) === partnerName(b) &&
    a.direction === b.direction &&
    a.messageType === b.messageType &&
    a.messageVersion === b.messageVersion &&
    a.associationCode === b.associationCode
  );
}

export type DiffField =
  "name" | "source" | "destination" | "acknowledgement" | "enabled" | "mappings" | "settings";

export interface DiffRow {
  readonly field: DiffField;
  /** Which of the settings, such as `format.files[0].name`; absent for a field as a whole. */
  readonly path?: string;
  /** What production will have after the promotion; undefined for a setting it loses. */
  readonly test: string | undefined;
  /** What production has now; undefined when the flow is not in production yet. */
  readonly production: string | undefined;
  readonly changed: boolean;
}

export interface CompareContext {
  readonly testEndpoints: readonly Endpoint[];
  readonly productionEndpoints: readonly Endpoint[];
  readonly mappings: readonly Mapping[];
  /** How "none" and booleans read in the console's language. */
  readonly none: string;
  readonly yes: string;
  readonly no: string;
}

/** A key in a path: in quotes when it is no plain name, so that two keys never make one path. */
const member = (path: string, key: string): string =>
  /^[A-Za-z_$][\w$-]*$/.test(key)
    ? path === ""
      ? key
      : `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;

/** What stands for an item of a list in a path: its name when it has one of its own, or its place. */
const itemOf = (name: string | undefined, index: number): string =>
  name === undefined
    ? String(index)
    : `name=${/^[\w .-]+$/.test(name) ? name : JSON.stringify(name)}`;

/** The names of the items of a list, when each has its own: the columns, records and files of a format. */
function namesOf(items: readonly unknown[]): readonly string[] | undefined {
  const names = items.flatMap((item) =>
    isRecord(item) && typeof item["name"] === "string" ? [item["name"]] : [],
  );
  const own = names.length === items.length && new Set(names).size === names.length;
  return own && names.length > 0 ? names : undefined;
}

/**
 * Every value of the settings of a flow, by its path: `format.files[name=orders.csv].encoding`. An
 * item that has a name goes by it, and the order of the names is a value too: one column put first
 * is then one change and its own, and not a change of every column after it.
 */
function leaves(value: unknown, path = "", into = new Map<string, unknown>()) {
  const names = Array.isArray(value) ? namesOf(value) : undefined;
  const entries: [string, unknown][] = Array.isArray(value)
    ? value.map((item, index) => [`${path}[${itemOf(names?.[index], index)}]`, item])
    : isRecord(value)
      ? Object.entries(value).map(([key, item]) => [member(path, key), item])
      : [];
  if (names !== undefined) into.set(`${path}[]`, names);
  if (entries.length === 0) into.set(path, value);
  for (const [name, item] of entries) leaves(item, name, into);
  return into;
}

/**
 * The difference between a test flow and the production flow it will replace, field by field.
 * Endpoints are compared by name, as the promotion finds them in production; mappings by name
 * and version; settings one by one, since those of a flow hold the whole format of a file.
 */
export function compareFlows(
  test: Flow,
  production: Flow | undefined,
  context: CompareContext,
): DiffRow[] {
  const endpoint = (endpoints: readonly Endpoint[], id: string | null) =>
    id === null ? context.none : (endpoints.find((e) => e.id === id)?.name ?? id);
  const chain = (flow: Flow) =>
    flow.mappings.length === 0
      ? context.none
      : flow.mappings
          .map((step) => {
            const name =
              context.mappings.find((m) => m.id === step.mappingId)?.name ?? step.mappingId;
            return `${name} v${step.version}`;
          })
          .join(" → ");
  const describe = (flow: Flow, endpoints: readonly Endpoint[]): Record<DiffField, string> => ({
    name: flow.name,
    source: endpoint(endpoints, flow.sourceEndpointId),
    destination: endpoint(endpoints, flow.destinationEndpointId),
    acknowledgement: flow.acknowledgement,
    enabled: flow.enabled ? context.yes : context.no,
    mappings: chain(flow),
    settings: canonical(flow.settings),
  });
  // Whether it runs is production's own, which a promotion leaves as it is (#736).
  const enabled = production?.enabled ?? test.enabled;
  const after = describe({ ...test, enabled }, context.testEndpoints);
  const before =
    production === undefined ? undefined : describe(production, context.productionEndpoints);
  return (Object.keys(after) as DiffField[]).flatMap((field): DiffRow[] => {
    const changed = before === undefined || before[field] !== after[field];
    if (field === "settings" && changed && production !== undefined) {
      const changes = compareNamed("other", leaves(production.settings), leaves(test.settings));
      // The long one last: what is about the envelope or the parties is not under a whole format.
      const inFormat = ({ name }: PartChange) => /^format\b/.test(name);
      const ordered = [...changes.filter((c) => !inFormat(c)), ...changes.filter(inFormat)];
      // Whatever the paths say, a difference is never passed over: the whole settings otherwise.
      if (ordered.length > 0) {
        return ordered.map(({ name, before: old, after: next }) => ({
          field,
          path: name,
          test: next,
          production: old,
          changed,
        }));
      }
    }
    return [{ field, test: after[field], production: before?.[field], changed }];
  });
}

/** A field of a mapping document (contracts/mapping), as far as a review needs it. */
interface MappingField {
  readonly expression?: string;
  readonly forEach?: string;
  readonly confidence?: "high" | "medium" | "low";
  readonly fields?: Readonly<Record<string, MappingField>>;
}

export interface FieldChange {
  /** Dotted path of the output field, such as `lines.quantity`. */
  readonly path: string;
  readonly change: "added" | "removed" | "changed";
  readonly before?: string | undefined;
  readonly after?: string | undefined;
  /** Confidence in production now, and after the promotion. */
  readonly confidenceBefore?: MappingField["confidence"] | undefined;
  readonly confidenceAfter?: MappingField["confidence"] | undefined;
}

function flatten(
  fields: Readonly<Record<string, MappingField>> | undefined,
  prefix = "",
  into = new Map<string, MappingField>(),
): Map<string, MappingField> {
  for (const [name, field] of Object.entries(fields ?? {})) {
    const path = prefix === "" ? name : `${prefix}.${name}`;
    into.set(path, field);
    flatten(field.fields, path, into);
  }
  return into;
}

const definition = (field: MappingField) =>
  field.forEach !== undefined ? `forEach ${field.forEach}` : (field.expression ?? "");

/**
 * The fields of a mapping that a promotion adds, removes or changes (expression, forEach or
 * confidence), from the document in production to the one in test. Unchanged fields are left out.
 */
export function compareMappingFields(
  production: Readonly<Record<string, unknown>> | undefined,
  test: Readonly<Record<string, unknown>>,
): FieldChange[] {
  const before = flatten(production?.["fields"] as Record<string, MappingField> | undefined);
  const after = flatten(test["fields"] as Record<string, MappingField> | undefined);
  const changes: FieldChange[] = [];
  for (const [path, field] of after) {
    const old = before.get(path);
    if (old === undefined) {
      changes.push({
        path,
        change: "added",
        after: definition(field),
        confidenceAfter: field.confidence,
      });
    } else if (definition(old) !== definition(field) || old.confidence !== field.confidence) {
      changes.push({
        path,
        change: "changed",
        before: definition(old),
        after: definition(field),
        confidenceBefore: old.confidence,
        confidenceAfter: field.confidence,
      });
    }
  }
  for (const [path, field] of before) {
    if (!after.has(path)) {
      changes.push({
        path,
        change: "removed",
        before: definition(field),
        confidenceBefore: field.confidence,
      });
    }
  }
  return changes;
}

/** What else than the fields a promotion changes in a mapping (#688). */
export const MAPPING_PARTS = ["other", "order", "fixture", "lookup", "annotation"] as const;
export interface PartChange {
  readonly part: (typeof MAPPING_PARTS)[number];
  /** The entry of a table (`units.PCE`), the fixture, the field annotated, or the key. */
  readonly name: string;
  readonly change: FieldChange["change"];
  readonly before?: string | undefined;
  readonly after?: string | undefined;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A value as it is read: a text as it is, but in quotes when it would read as something else, such as
 * the text "3" and the number 3, or as nothing, such as a tab.
 */
function written(value: unknown): string {
  if (typeof value !== "string") return canonical(value);
  const seen = value !== "" && value === value.trim() && !/\p{Cc}/u.test(value);
  return seen && !isJson(value) ? value : JSON.stringify(value);
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** What differs between two sets of named values: in the order of the second, then what it lost. */
function compareNamed(
  part: PartChange["part"],
  before: ReadonlyMap<string, unknown>,
  after: ReadonlyMap<string, unknown>,
  /** Whether the values are short enough to be shown: a fixture is a whole document. */
  shown = true,
): PartChange[] {
  const values = (old: unknown, next: unknown) =>
    shown
      ? {
          ...(old === undefined ? {} : { before: written(old) }),
          ...(next === undefined ? {} : { after: written(next) }),
        }
      : {};
  const changes: PartChange[] = [];
  for (const [name, next] of after) {
    const old = before.get(name);
    if (!before.has(name))
      changes.push({ part, name, change: "added", ...values(undefined, next) });
    else if (canonical(old) !== canonical(next)) {
      changes.push({ part, name, change: "changed", ...values(old, next) });
    }
  }
  for (const [name, old] of before) {
    if (!after.has(name))
      changes.push({ part, name, change: "removed", ...values(old, undefined) });
  }
  return changes;
}

/** The entries of the lookup tables, each by its table and its key. */
function lookupEntries(document: Readonly<Record<string, unknown>>): Map<string, unknown> {
  const entries = new Map<string, unknown>();
  for (const [table, values] of Object.entries(
    isRecord(document["lookups"]) ? document["lookups"] : {},
  )) {
    if (!isRecord(values) || Object.keys(values).length === 0) entries.set(table, values);
    else {
      for (const [key, value] of Object.entries(values)) {
        // Two entries never have one name, whatever dots a table or a key has.
        const name = `${table}${key}`.includes(".")
          ? `${table}[${JSON.stringify(key)}]`
          : `${table}.${key}`;
        entries.set(name, value);
      }
    }
  }
  return entries;
}

function namedFixtures(document: Readonly<Record<string, unknown>>): Map<string, unknown> {
  const fixtures: unknown[] = Array.isArray(document["fixtures"]) ? document["fixtures"] : [];
  const named = new Map<string, unknown>();
  for (const fixture of fixtures) {
    const given = isRecord(fixture) && typeof fixture["name"] === "string" ? fixture["name"] : "#";
    // The contract does not make the names unique: the second of a name is "name (2)".
    let name = given;
    for (let n = 2; named.has(name); n++) name = `${given} (${n})`;
    named.set(name, fixture);
  }
  return named;
}

/** What the specification and the note say of each field: they change no output. */
function annotations(document: Readonly<Record<string, unknown>>): Map<string, unknown> {
  const fields = flatten(document["fields"] as Record<string, MappingField> | undefined);
  return new Map(
    [...fields].flatMap(([path, field]) => {
      const { specRef, note } = field as { specRef?: unknown; note?: unknown };
      return specRef === undefined && note === undefined
        ? []
        : [
            [
              path,
              {
                ...(note === undefined ? {} : { note }),
                ...(specRef === undefined ? {} : { specRef }),
              },
            ],
          ];
    }),
  );
}

type Fields = Readonly<Record<string, MappingField>>;

/**
 * The fields that are on both sides in another order, which is the order of the output: one change
 * for each level, with the names from the first that moved to the last.
 */
function orderChanges(before: Fields, after: Fields, parent = ""): PartChange[] {
  const was = Object.keys(before).filter((name) => Object.hasOwn(after, name));
  const is = Object.keys(after).filter((name) => Object.hasOwn(before, name));
  const moved = is.flatMap((name, index) => (name === was[index] ? [] : [index]));
  const between = (names: readonly string[]) =>
    names.slice(moved[0], (moved.at(-1) ?? 0) + 1).join(", ");
  const nested = is.flatMap((name) =>
    orderChanges(before[name]?.fields ?? {}, after[name]?.fields ?? {}, `${parent}${name}.`),
  );
  if (moved.length === 0) return nested;
  const name = `${parent}fields`;
  const change = { part: "order", name, change: "changed" } as const;
  return [{ ...change, before: between(was), after: between(is) }, ...nested];
}
const fieldsOf = (document: Readonly<Record<string, unknown>>) =>
  (isRecord(document["fields"]) ? document["fields"] : {}) as Fields;

/** Compared apart, or always different. */
const COMPARED = new Set(["fields", "lookups", "fixtures", "version"]);

/**
 * What a promotion changes in a mapping besides its fields: their order, each entry of a lookup
 * table, the fixtures, the notes, and any other key of the document, so that nothing that differs
 * is left out of what a person reviews. What may be long comes last, as the page shows the first
 * ones only.
 */
export function compareMappingParts(
  production: Readonly<Record<string, unknown>>,
  test: Readonly<Record<string, unknown>>,
): PartChange[] {
  const rest = (document: Readonly<Record<string, unknown>>) =>
    new Map(Object.entries(document).filter(([key]) => !COMPARED.has(key)));
  return [
    ...compareNamed("other", rest(production), rest(test)),
    ...orderChanges(fieldsOf(production), fieldsOf(test)),
    ...compareNamed("fixture", namedFixtures(production), namedFixtures(test), false),
    ...compareNamed("lookup", lookupEntries(production), lookupEntries(test)),
    ...compareNamed("annotation", annotations(production), annotations(test)),
  ];
}
