import { isAmbiguousNumber } from "./elements.ts";
import {
  type ElementLayout,
  type MessageLayout,
  messageLayout,
  type NodeLayout,
} from "./layout.ts";
import type { RegistryView } from "./registry.ts";
import type { Component, Message, MessageInterchange, Segment } from "./tree.ts";

/** A message, or what it is built from, as JSON: see layout.ts and the README. */
export type MessageDocument = Record<string, unknown>;

/** Why a message cannot be read as a document, or a document cannot be built into a message. */
export type DocumentErrorCode =
  /** No registry describes the directory or the message type. */
  | "NO_REGISTRY"
  /** A segment does not fit the structure of the message: validate the message first. */
  | "SEGMENT_OUT_OF_PLACE"
  /** A property is not a segment, group, element or component of the message at that place. */
  | "UNKNOWN_PROPERTY"
  /** A value is not of the kind its place needs (text, object, array). */
  | "INVALID_VALUE"
  /** A group occurrence has no trigger segment. */
  | "MISSING_TRIGGER"
  /** A value the registry has no place for: an element, component or repetition too many. */
  | "UNEXPECTED_DATA";

export class DocumentError extends Error {
  readonly code: DocumentErrorCode;
  /** Where in the document, such as `SG28[2].QTY.e1.c2`; empty for the whole document. */
  readonly path: string;

  constructor(code: DocumentErrorCode, path: string, message: string) {
    super(path === "" ? message : `${path}: ${message}`);
    this.name = "DocumentError";
    this.code = code;
    this.path = path;
  }
}

/** The registry for a directory, by agency, version and release (`UN`, `D`, `96A`). */
export function registryFor(
  registries: readonly RegistryView[],
  agency: string,
  version: string,
  release: string,
): RegistryView | undefined {
  return registries.find(
    ({ directory }) =>
      directory.agency === agency && directory.version === version && directory.release === release,
  );
}

/** The layout of a message type in the registries, or a `NO_REGISTRY` error. */
export function layoutFor(
  registries: readonly RegistryView[],
  type: string,
  agency: string,
  version: string,
  release: string,
): MessageLayout {
  const directory = `${version}.${release} (${agency})`;
  const registry = registryFor(registries, agency, version, release);
  if (registry === undefined) {
    throw new DocumentError("NO_REGISTRY", "", `no registry describes the directory ${directory}`);
  }
  const layout = messageLayout(registry, type);
  if (layout === undefined) {
    throw new DocumentError(
      "NO_REGISTRY",
      "",
      `the registry of ${directory} has no ${type} message`,
    );
  }
  return layout;
}

const text = (component: Component | undefined): string | undefined =>
  component === undefined || component.empty ? undefined : component.text();

/** A numeric value as the validator accepts it: a sign, digits, at most one decimal mark. */
const NUMERIC = /^(-?)(\d*)(?:[.,](\d*))?$/;

/**
 * A number of the message in the form of a canonical decimal, whatever the interchange uses: a
 * mapping copies it into a canonical document as it is. A number has at most one mark, and only
 * `.` or `,` can be one, so a comma in a numeric value is the decimal mark. The zeros before the
 * integer part go (`012` → `12`, `02.50` → `2.50`), a mark with no digit after it goes (`24.` →
 * `24`) and one with no digit before it gets a `0` (`.5` → `0.5`, `-.5` → `-0.5`, #534); no other
 * digit changes: no trailing zero goes, nothing is rounded. A number that could be two
 * (`AMBIGUOUS_NUMBER`) stays as it is written: a partner's rules may let the message through, and
 * it is not for this function to choose.
 */
function number(
  value: string | undefined,
  numeric: boolean | undefined,
  interchange: MessageInterchange,
): string | undefined {
  if (!numeric || value === undefined || isAmbiguousNumber(value, interchange)) return value;
  const parts = NUMERIC.exec(value);
  const [, sign = "", whole = "", fraction = ""] = parts ?? [];
  // Not a number (the validator reports it): as written, with a point for a comma.
  if (parts === null || whole + fraction === "") return value.replace(",", ".");
  const integer = whole.replace(/^0+(?=\d)/, "") || "0";
  return fraction === "" ? `${sign}${integer}` : `${sign}${integer}.${fraction}`;
}

/** Leaves out the properties that are undefined. */
function compact(entries: [string, unknown][]): Record<string, unknown> {
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
}

function unexpected(segment: Segment, what: string): DocumentError {
  return new DocumentError(
    "UNEXPECTED_DATA",
    "",
    `segment ${segment.number} (${segment.tag}) has ${what} that the registry has no place for: validate the message first`,
  );
}

function readValue(
  components: Component[],
  layout: ElementLayout,
  segment: Segment,
  interchange: MessageInterchange,
): unknown {
  const extra = components.findIndex(
    (component, i) => i >= Math.max(1, layout.components) && !component.empty,
  );
  if (extra >= 0) throw unexpected(segment, `component ${extra + 1} of an element`);
  if (layout.components === 0) return number(text(components[0]), layout.numeric[0], interchange);
  const value = compact(
    components.map((component, i) => [
      `c${i + 1}`,
      number(text(component), layout.numeric[i], interchange),
    ]),
  );
  return Object.keys(value).length > 0 ? value : undefined;
}

/**
 * The elements of a segment as `e1`, `e2`... A value the registry has no place for is an
 * `UNEXPECTED_DATA` error rather than lost: the validator reports it first.
 */
export function readSegment(
  segment: Segment,
  layout: MessageLayout,
  interchange: MessageInterchange,
): Record<string, unknown> {
  const elements = layout.elements(segment.tag);
  if (elements === undefined) {
    throw new DocumentError("NO_REGISTRY", "", `the registry has no ${segment.tag} segment`);
  }
  return compact(
    segment.elements.map((element, i) => {
      const position = elements[i];
      const values = element.repetitions
        .map((components) =>
          position === undefined
            ? undefined
            : readValue(components, position, segment, interchange),
        )
        .filter((value) => value !== undefined);
      if (position === undefined) {
        if (element.repetitions.some((r) => r.some((c) => !c.empty))) {
          throw unexpected(segment, `element ${i + 1}`);
        }
        return [`e${i + 1}`, undefined];
      }
      if (!position.repeats && values.length > 1) {
        throw unexpected(segment, `a repetition of element ${i + 1}`);
      }
      const value = position.repeats ? (values.length > 0 ? values : undefined) : values[0];
      return [`e${i + 1}`, value];
    }),
  );
}

/** What UNB says, for a mapping: the sender, the recipient, the reference... */
function interchangeOf(unb: Segment | null): Record<string, unknown> {
  if (unb === null) return {};
  const party = (e: number) =>
    compact([
      ["id", unb.text(e, 1)],
      ["qualifier", unb.text(e, 2)],
      ["routingAddress", unb.text(e, 3)],
    ]);
  return compact([
    [
      "syntax",
      compact([
        ["identifier", unb.text(1, 1)],
        ["version", unb.text(1, 2)],
      ]),
    ],
    ["sender", party(2)],
    ["recipient", party(3)],
    ["date", unb.text(4, 1)],
    ["time", unb.text(4, 2)],
    ["reference", unb.text(5)],
    ["applicationReference", unb.text(7)],
    ["acknowledgementRequest", unb.text(9)],
    ["test", unb.text(11)],
  ]);
}

interface Frame {
  readonly nodes: readonly NodeLayout[];
  at: number;
  readonly counts: number[];
  readonly target: Record<string, unknown>;
}

const triggerOf = (node: NodeLayout): string => (node.kind === "segment" ? node.tag : node.trigger);

/** The node from the one the frame is at that a segment fits: the first with room left. */
function ahead(frame: Frame, tag: string): number {
  let full = -1;
  for (let i = frame.at; i < frame.nodes.length; i++) {
    const node = frame.nodes[i] as NodeLayout;
    if (triggerOf(node) !== tag) continue;
    if ((frame.counts[i] as number) < node.max) return i;
    if (full < 0) full = i;
  }
  return full;
}

function put(
  target: Record<string, unknown>,
  node: NodeLayout,
  value: unknown,
  segment: Segment,
): void {
  if (node.many) {
    const list = (target[node.key] ?? []) as unknown[];
    list.push(value);
    target[node.key] = list;
  } else if (Object.hasOwn(target, node.key)) {
    throw new DocumentError(
      "SEGMENT_OUT_OF_PLACE",
      node.key,
      `segment ${segment.number} (${segment.tag}) comes again, and the document has room for one: a partner that sends several needs a rule that lets them come (maxOccurs)`,
    );
  } else {
    target[node.key] = value;
  }
}

/**
 * A parsed message as a document: `interchange` (what UNB says), `message` (what UNH says), and its
 * segments and groups as the structure of its registry places them. The message should have been
 * validated against the same registry: a segment that does not fit, or that comes again where the
 * document has room for one, is a `SEGMENT_OUT_OF_PLACE` error. Nothing of a message is left out.
 */
export function readMessage(
  message: Message,
  registries: readonly RegistryView[],
): MessageDocument {
  const unh = message.unh;
  const [type = "", version = "", release = "", agency = ""] = [1, 2, 3, 4].map(
    (c) => unh.text(2, c) ?? "",
  );
  const layout = layoutFor(registries, type, agency, version, release);
  const document: MessageDocument = {
    interchange: interchangeOf(message.interchange.unb),
    message: compact([
      ["reference", unh.text(1)],
      ["type", type],
      ["version", version],
      ["release", release],
      ["agency", agency],
      ["associationCode", unh.text(2, 5)],
    ]),
  };
  const stack: Frame[] = [
    { nodes: layout.nodes, at: 0, counts: layout.nodes.map(() => 0), target: document },
  ];
  const segments = message.segments.slice(1, message.unt === null ? undefined : -1);
  for (const segment of segments) {
    for (;;) {
      const top = stack[stack.length - 1] as Frame;
      const found = ahead(top, segment.tag);
      if (found >= 0) {
        const node = top.nodes[found] as NodeLayout;
        top.at = found;
        top.counts[found] = (top.counts[found] as number) + 1;
        const value = readSegment(segment, layout, message.interchange);
        if (node.kind === "segment") {
          put(top.target, node, value, segment);
        } else {
          const occurrence: Record<string, unknown> = { [node.trigger]: value };
          put(top.target, node, occurrence, segment);
          stack.push({
            nodes: node.nodes,
            at: 0,
            counts: node.nodes.map(() => 0),
            target: occurrence,
          });
        }
        break;
      }
      const level = stack.findLastIndex(
        (frame, i) => i < stack.length - 1 && ahead(frame, segment.tag) >= 0,
      );
      if (level < 0) {
        throw new DocumentError(
          "SEGMENT_OUT_OF_PLACE",
          "",
          `segment ${segment.number} (${segment.tag}) does not fit the structure of ${type}`,
        );
      }
      stack.length = level + 1;
    }
  }
  return document;
}
