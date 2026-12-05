import type { Components } from "@libredi/contracts/api";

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
  | "name"
  | "source"
  | "destination"
  | "validation"
  | "acknowledgement"
  | "enabled"
  | "mappings"
  | "settings";

export interface DiffRow {
  readonly field: DiffField;
  /** What production will have after the promotion. */
  readonly test: string;
  /** What production has now; undefined when the flow is not in production yet. */
  readonly production: string | undefined;
  readonly changed: boolean;
}

/** JSON with sorted keys, so that two equal settings print the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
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

/**
 * The difference between a test flow and the production flow it will replace, field by field.
 * Endpoints are compared by name, as the promotion finds them in production; mappings by name
 * and version.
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
    validation: flow.validation,
    acknowledgement: flow.acknowledgement,
    enabled: flow.enabled ? context.yes : context.no,
    mappings: chain(flow),
    settings: canonical(flow.settings),
  });
  const after = describe(test, context.testEndpoints);
  const before =
    production === undefined ? undefined : describe(production, context.productionEndpoints);
  return (Object.keys(after) as DiffField[]).map((field) => ({
    field,
    test: after[field],
    production: before?.[field],
    changed: before === undefined || before[field] !== after[field],
  }));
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
