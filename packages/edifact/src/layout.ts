import type { NodeView, PositionView, RegistryView } from "./registry.ts";

/*
 * The layout of a message as JSON: what a mapping reads (document.ts) and writes (build.ts). It
 * follows the structure of the message in a registry, so that both sides agree on it:
 *
 * - a segment is a property named by its tag (`BGM`), a group by its id (`SG2`), in the object of
 *   the message or of the group occurrence it is in; a group occurrence holds its trigger segment
 *   under its tag, then the nodes that follow it;
 * - a node that may occur more than once (`maxOccurs` > 1) is an array, otherwise an object;
 * - a tag that stands at two places of one group (UNS on each side of a group, or a group whose
 *   trigger comes back after it) is `UNS` at the first and `UNS_2` at the second;
 * - in a segment, element n is `en` (`e1`, `e2`...): a string for a simple data element, an object
 *   of components `c1`, `c2`... for a composite, and an array of those when the element may
 *   repeat (syntax version 4). An empty element or component is left out.
 */

export interface SegmentLayout {
  readonly kind: "segment";
  readonly key: string;
  readonly tag: string;
  readonly many: boolean;
  readonly max: number;
}

export interface GroupLayout {
  readonly kind: "group";
  readonly key: string;
  readonly trigger: string;
  readonly many: boolean;
  readonly max: number;
  /** The nodes after the trigger. */
  readonly nodes: readonly NodeLayout[];
}

export type NodeLayout = SegmentLayout | GroupLayout;

/** How the elements of a segment are written. */
export interface ElementLayout {
  /** Number of components for a composite; 0 for a simple data element. */
  readonly components: number;
  /**
   * For each component (or for the element itself, when it is simple), whether its data element
   * is a number (`n`): its value is written with the decimal mark of the interchange, and a
   * document holds it with a point.
   */
  readonly numeric: readonly boolean[];
  readonly repeats: boolean;
}

export interface MessageLayout {
  readonly registry: RegistryView;
  readonly nodes: readonly NodeLayout[];
  /** The elements of a segment, by tag; `undefined` for a tag the registry does not have. */
  elements(tag: string): readonly ElementLayout[] | undefined;
}

const cache = new WeakMap<RegistryView, Map<string, MessageLayout>>();

/** The layout of message `type` in `registry`, or undefined when the registry does not have it. */
export function messageLayout(registry: RegistryView, type: string): MessageLayout | undefined {
  let byType = cache.get(registry);
  if (byType === undefined) {
    byType = new Map();
    cache.set(registry, byType);
  }
  let layout = byType.get(type);
  if (layout === undefined) {
    const message = Object.hasOwn(registry.messages, type) ? registry.messages[type] : undefined;
    if (message === undefined) return undefined;
    const segments = new Map<string, readonly ElementLayout[]>();
    layout = {
      registry,
      nodes: layoutNodes(message.nodes),
      elements(tag) {
        let elements = segments.get(tag);
        if (elements === undefined) {
          const segment = Object.hasOwn(registry.segments, tag)
            ? registry.segments[tag]
            : undefined;
          if (segment === undefined) return undefined;
          elements = segment.elements.map((position) => elementLayout(registry, position));
          segments.set(tag, elements);
        }
        return elements;
      },
    };
    byType.set(type, layout);
  }
  return layout;
}

function elementLayout(registry: RegistryView, position: PositionView): ElementLayout {
  const composite = Object.hasOwn(registry.composites, position.ref)
    ? registry.composites[position.ref]
    : undefined;
  const isNumber = (ref: string) =>
    Object.hasOwn(registry.dataElements, ref) && registry.dataElements[ref]?.type === "n";
  return {
    components: composite?.components.length ?? 0,
    numeric: composite
      ? composite.components.map((c) => isNumber(c.ref))
      : [isNumber(position.ref)],
    repeats: (position.maxOccurs ?? 1) > 1,
  };
}

/** `trigger`: the tag of the trigger of the group, which its occurrence already holds. */
function layoutNodes(nodes: readonly NodeView[], trigger?: string): NodeLayout[] {
  const seen = new Map<string, number>(trigger === undefined ? [] : [[trigger, 1]]);
  const keyOf = (name: string): string => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count === 1 ? name : `${name}_${count}`;
  };
  return nodes.map((node): NodeLayout => {
    const max = node.maxOccurs ?? 1;
    if (node.kind === "segment") {
      return { kind: "segment", key: keyOf(node.tag), tag: node.tag, many: max > 1, max };
    }
    return {
      kind: "group",
      key: keyOf(node.id),
      trigger: node.trigger.tag,
      many: max > 1,
      max,
      nodes: layoutNodes(node.nodes ?? [], node.trigger.tag),
    };
  });
}
