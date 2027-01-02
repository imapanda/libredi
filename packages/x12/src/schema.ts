import type { IssueCode } from "./issues.ts";

/*
 * What a schema document says (contracts/x12-schema), and the shape in which the validator walks it:
 * references resolved, limits as numbers, codes as sets.
 *
 * The only way to an `X12Schema` is `loadSchema` of `@libredi/x12/schema`, which checks the document
 * first: the code that walks a schema does not ask itself whether a reference exists.
 */

// --- The document ---------------------------------------------------------------------------

export type ElementType = "text" | "integer" | "decimal" | "date" | "time";
export type Max = number | "unlimited";

export interface ElementDocument {
  readonly name?: string;
  readonly type: ElementType;
  readonly impliedDecimals?: number;
  readonly minLength: number;
  readonly maxLength: number;
  readonly codes?: readonly string[] | Readonly<Record<string, string>>;
}

export type RuleDocument =
  | { readonly allOrNone: readonly number[] }
  | { readonly atLeastOne: readonly number[] }
  | { readonly atMostOne: readonly number[] }
  | { readonly ifPresent: number; readonly thenAll: readonly number[] }
  | { readonly ifPresent: number; readonly thenAtLeastOne: readonly number[] };

export interface CompositeDocument {
  readonly name?: string;
  readonly components: readonly { readonly element: string; readonly required?: boolean }[];
  readonly rules?: readonly RuleDocument[];
}

export interface PositionDocument {
  readonly element?: string;
  readonly composite?: string;
  readonly required?: boolean;
  readonly maxRepeat?: Max;
}

export interface SegmentDocument {
  readonly name?: string;
  readonly elements: readonly PositionDocument[];
  readonly rules?: readonly RuleDocument[];
}

export interface NodeDocument {
  readonly segment?: string;
  readonly loop?: string;
  readonly structure?: readonly NodeDocument[];
  readonly required?: boolean;
  readonly max?: Max;
  readonly when?: { readonly element: number; readonly is: readonly string[] };
}

export interface TransactionSetDocument {
  readonly name?: string;
  readonly group?: string;
  readonly structure: readonly NodeDocument[];
}

/** What an acknowledgement can say: facts about what was received, by name. */
export type Fact =
  | `group.${"type" | "controlNumber" | "version" | "status" | "error" | "declaredCount" | "receivedCount" | "acceptedCount"}`
  | `transactionSet.${"type" | "controlNumber" | "convention" | "status" | "error" | "errorCount"}`
  | `segment.${"tag" | "position" | "loop" | "error"}`
  | `element.${"position" | "component" | "repetition" | "id" | "error"}`;

export type TemplateValue =
  { readonly from: Fact; readonly number?: number } | { readonly text: string };

export interface SegmentTemplate {
  readonly tag: string;
  readonly elements: readonly (TemplateValue | { readonly components: readonly TemplateValue[] })[];
}

export type ErrorCodes = Readonly<
  Partial<
    Record<IssueCode | "default" | "notTaken" | "withElementErrors" | "withSegmentErrors", string>
  >
>;

/** Where in an acknowledgement a template is written. */
export type TemplatePlace =
  | "groupStart"
  | "transactionSetStart"
  | "segmentError"
  | "elementError"
  | "transactionSetEnd"
  | "groupEnd";

export interface AcknowledgementDocument {
  readonly transactionSet: string;
  readonly group: string;
  readonly version?: string;
  readonly agency?: string;
  readonly statuses: {
    readonly transactionSet: { readonly accepted: string; readonly rejected: string };
    readonly group: {
      readonly accepted: string;
      readonly partlyAccepted: string;
      readonly rejected: string;
    };
  };
  readonly errorCodes?: {
    readonly group?: ErrorCodes;
    readonly transactionSet?: ErrorCodes;
    readonly segment?: ErrorCodes;
    readonly element?: ErrorCodes;
  };
  readonly segments: Readonly<Partial<Record<TemplatePlace, readonly SegmentTemplate[]>>>;
}

export interface SchemaDocument {
  readonly formatVersion: 1;
  readonly name?: string;
  readonly description?: string;
  readonly versions: readonly string[];
  readonly elements: Readonly<Record<string, ElementDocument>>;
  readonly composites?: Readonly<Record<string, CompositeDocument>>;
  readonly segments: Readonly<Record<string, SegmentDocument>>;
  readonly transactionSets: Readonly<Record<string, TransactionSetDocument>>;
  readonly acknowledgement?: AcknowledgementDocument;
}

// --- What the validator walks ---------------------------------------------------------------

export interface ElementDef {
  readonly id: string;
  /** How a message names it: the name of the document, or the identifier. */
  readonly label: string;
  readonly type: ElementType;
  readonly impliedDecimals: number;
  readonly min: number;
  readonly max: number;
  readonly codes: ReadonlySet<string> | null;
}

export interface CompositeDef {
  readonly id: string;
  readonly label: string;
  readonly components: readonly { readonly element: ElementDef; readonly required: boolean }[];
  readonly rules: readonly RuleDocument[];
}

/** A position of a segment: a simple element or a composite. */
export type PositionDef = {
  readonly required: boolean;
  /** Infinity for an element that may be repeated without limit. */
  readonly maxRepeat: number;
} & (
  | { readonly element: ElementDef; readonly composite: null }
  | { readonly element: null; readonly composite: CompositeDef }
);

export interface SegmentDef {
  readonly tag: string;
  readonly label: string;
  readonly positions: readonly PositionDef[];
  readonly rules: readonly RuleDocument[];
}

/** A segment of a structure, or a loop seen by the segment that opens it. */
export interface NodeDef {
  readonly tag: string;
  /**
   * Its name in a transaction set read as JSON: the identifier of a loop, the tag of a segment. A tag that is
   * there already in the same object is `QTX_2`, then `QTX_3`.
   */
  readonly key: string;
  readonly segment: SegmentDef;
  /** The identifier of a loop, null for a segment. */
  readonly loop: string | null;
  readonly required: boolean;
  readonly max: number;
  readonly when: { readonly element: number; readonly is: ReadonlySet<string> } | null;
  /** What follows the first segment of a loop; empty for a segment. */
  readonly inside: StructureDef;
}

export interface StructureDef {
  readonly nodes: readonly NodeDef[];
  /** The places of each tag in `nodes`, in order. */
  readonly byTag: ReadonlyMap<string, readonly number[]>;
}

export interface TransactionSetDef {
  readonly type: string;
  readonly label: string;
  readonly group: string | null;
  readonly structure: StructureDef;
  /** Every tag that is somewhere in the structure: tells a segment out of place from a stranger. */
  readonly segments: ReadonlyMap<string, SegmentDef>;
}

declare const LOADED: unique symbol;

/** A schema that was loaded. Made by `loadSchema` only: an object written by hand is no schema. */
export interface X12Schema {
  readonly [LOADED]: true;
  readonly document: SchemaDocument;
  readonly versions: ReadonlySet<string>;
  readonly transactionSets: ReadonlyMap<string, TransactionSetDef>;
}

const limit = (max: Max | undefined): number =>
  max === "unlimited" ? Number.POSITIVE_INFINITY : (max ?? 1);

const codesOf = (codes: ElementDocument["codes"]): ReadonlySet<string> | null =>
  codes === undefined
    ? null
    : new Set(Array.isArray(codes) ? (codes as readonly string[]) : Object.keys(codes));

/** Turns a document into what the validator walks. The document has been checked: see `loadSchema`. */
export function compileSchema(document: SchemaDocument): X12Schema {
  const elements = new Map<string, ElementDef>();
  for (const [id, element] of Object.entries(document.elements)) {
    elements.set(id, {
      id,
      label: element.name ?? id,
      type: element.type,
      impliedDecimals: element.impliedDecimals ?? 0,
      min: element.minLength,
      max: element.maxLength,
      codes: codesOf(element.codes),
    });
  }
  const composites = new Map<string, CompositeDef>();
  for (const [id, composite] of Object.entries(document.composites ?? {})) {
    composites.set(id, {
      id,
      label: composite.name ?? id,
      components: composite.components.map((component) => ({
        element: known(elements, component.element),
        required: component.required ?? false,
      })),
      rules: composite.rules ?? [],
    });
  }
  const segments = new Map<string, SegmentDef>();
  for (const [tag, segment] of Object.entries(document.segments)) {
    segments.set(tag, {
      tag,
      label: segment.name ?? tag,
      positions: segment.elements.map((position): PositionDef => {
        const common = {
          required: position.required ?? false,
          maxRepeat: limit(position.maxRepeat),
        };
        return position.element === undefined
          ? { ...common, element: null, composite: known(composites, position.composite as string) }
          : { ...common, element: known(elements, position.element), composite: null };
      }),
      rules: segment.rules ?? [],
    });
  }
  const transactionSets = new Map<string, TransactionSetDef>();
  for (const [type, set] of Object.entries(document.transactionSets)) {
    const used = new Map<string, SegmentDef>();
    transactionSets.set(type, {
      type,
      label: set.name ?? type,
      group: set.group ?? null,
      structure: structureOf(set.structure, segments, used, null),
      segments: used,
    });
  }
  const loaded: Omit<X12Schema, typeof LOADED> = {
    document,
    versions: new Set(document.versions),
    transactionSets,
  };
  return loaded as X12Schema;
}

function known<T>(definitions: ReadonlyMap<string, T>, id: string): T {
  const found = definitions.get(id);
  if (found === undefined) {
    throw new Error(`"${id}" is not defined: the document was not checked before it was compiled`);
  }
  return found;
}

function structureOf(
  nodes: readonly NodeDocument[],
  segments: ReadonlyMap<string, SegmentDef>,
  used: Map<string, SegmentDef>,
  /** The tag of the segment that opens the loop: it is in the object of the loop too. */
  first: string | null,
): StructureDef {
  const seen = new Map<string, number>(first === null ? [] : [[first, 1]]);
  const keyOf = (tag: string): string => {
    const count = (seen.get(tag) ?? 0) + 1;
    seen.set(tag, count);
    return count === 1 ? tag : `${tag}_${count}`;
  };
  const compiled = nodes.map((node): NodeDef => {
    // A loop is known by its first segment, which opens it; the rest is what it holds.
    const [first, ...rest] = node.structure ?? [];
    const opener = first ?? node;
    const segment = known(segments, opener.segment as string);
    used.set(segment.tag, segment);
    return {
      tag: segment.tag,
      key: node.loop ?? keyOf(segment.tag),
      segment,
      loop: node.loop ?? null,
      required: node.required ?? false,
      max: limit(node.max),
      when:
        opener.when === undefined
          ? null
          : { element: opener.when.element, is: new Set(opener.when.is) },
      inside: structureOf(rest, segments, used, segment.tag),
    };
  });
  const byTag = new Map<string, number[]>();
  compiled.forEach((node, i) => {
    const places = byTag.get(node.tag);
    if (places === undefined) {
      byTag.set(node.tag, [i]);
    } else {
      places.push(i);
    }
  });
  return { nodes: compiled, byTag };
}

/** The definition of a transaction set in the first schema that has the version and the type. */
export function findTransactionSet(
  schemas: readonly X12Schema[],
  version: string,
  type: string,
): TransactionSetDef | undefined {
  for (const schema of schemas) {
    const found = schema.versions.has(version) ? schema.transactionSets.get(type) : undefined;
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}
