import fc from "fast-check";
import { expect, it } from "vitest";
import { validate } from "./index.ts";
import { X12SchemaError } from "./load-schema.ts";
import type { NodeDocument, X12Schema } from "./schema.ts";
import { schemaOf } from "./testing/fictitious-schema.ts";
import { bytesOf, GS, interchange } from "./testing/helpers.ts";

/*
 * The structure checker against a second opinion that shares nothing with it: a structure is also a
 * regular expression over its tags, `a(bc{0,2}){1,}d?`, and JavaScript has an engine for those, which
 * tries every way to read a list.
 */

interface SegmentNode {
  readonly tag: string;
  readonly required: boolean;
  readonly max: number;
}
interface LoopNode extends SegmentNode {
  readonly inside: readonly Node[];
}
type Node = SegmentNode | LoopNode;

const UNLIMITED = 99;
const LETTERS = [..."ABCDEFGH"];

/** Structures with at most `depth` loops inside each other. */
const structure = (depth: number): fc.Arbitrary<readonly Node[]> => {
  const segment: fc.Arbitrary<Node> = fc.record({
    tag: fc.constantFrom(...LETTERS),
    required: fc.boolean(),
    max: fc.constantFrom(1, 1, 2, UNLIMITED),
  });
  if (depth === 0) {
    return fc.array(segment, { minLength: 1, maxLength: 3 });
  }
  const loop: fc.Arbitrary<Node> = fc.record({
    tag: fc.constantFrom(...LETTERS),
    required: fc.boolean(),
    max: fc.constantFrom(1, 2, UNLIMITED),
    inside: structure(depth - 1),
  });
  return fc.array(fc.oneof(segment, loop), { minLength: 1, maxLength: 3 });
};

/** The structure as an expression: each node is its tag, and the inside of its loop, so many times. */
const expression = (nodes: readonly Node[]): string =>
  nodes
    .map((node) => {
      const inside = "inside" in node ? expression(node.inside) : "";
      const most = node.max === UNLIMITED ? "" : String(node.max);
      return `(?:${node.tag}${inside}){${node.required ? 1 : 0},${most}}`;
    })
    .join("");

const tagsOf = (nodes: readonly Node[]): string[] =>
  nodes.flatMap((node) => [node.tag, ...("inside" in node ? tagsOf(node.inside) : [])]);

let loops = 0;
const written = (nodes: readonly Node[]): NodeDocument[] =>
  nodes.map((node) => {
    const max = node.max === UNLIMITED ? ("unlimited" as const) : node.max;
    return "inside" in node
      ? {
          loop: `l${++loops}`,
          required: node.required,
          max,
          structure: [{ segment: `Q${node.tag}` }, ...written(node.inside)],
        }
      : { segment: `Q${node.tag}`, required: node.required, max };
  });

const load = (nodes: readonly Node[]): X12Schema =>
  schemaOf({
    segments: Object.fromEntries(
      LETTERS.map((tag) => [`Q${tag}`, { elements: [{ element: "any" }] }]),
    ),
    transactionSets: { Q1: { structure: written(nodes) } },
  });

/** The structures that hide a place behind another are refused when they are loaded: no case for these tests. */
function schemaFor(nodes: readonly Node[]): X12Schema {
  try {
    return load(nodes);
  } catch (error) {
    fc.pre(!(error instanceof X12SchemaError));
    throw error;
  }
}

/** A list of tags that the structure allows: a walk through it, `choose` saying how often. */
function walk(nodes: readonly Node[], choose: () => number): string {
  return nodes
    .map((node) => {
      const least = node.required ? 1 : 0;
      const count = least + (choose() % (Math.min(node.max, 3) - least + 1));
      return Array.from(
        { length: count },
        () => node.tag + ("inside" in node ? walk(node.inside, choose) : ""),
      ).join("");
    })
    .join("");
}

/** Walks, and the same with a letter put in, taken out or changed. */
const lists = (nodes: readonly Node[]): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.infiniteStream(fc.nat({ max: 5 })),
      fc.option(fc.tuple(fc.nat(), fc.nat({ max: 1 }), fc.constantFrom("", ...LETTERS))),
    )
    .map(([choices, edit]) => {
      const list = walk(nodes, () => choices.next().value as number);
      if (edit === null) {
        return list;
      }
      const at = edit[0] % (list.length + 1);
      return list.slice(0, at) + edit[2] + list.slice(at + edit[1]);
    });

const issuesOf = (schema: X12Schema, list: string): string[] => {
  const body = [...list].map((tag) => `Q${tag}*1`);
  const file = interchange([GS, "ST*Q1*0001", ...body, `SE*${body.length + 2}*0001`, "GE*1*1"]);
  return validate(bytesOf(file), { schemas: [schema] }).issues.map((issue) => issue.code);
};

const cases = structure(2).chain((nodes) =>
  fc.record({ nodes: fc.constant(nodes), list: lists(nodes) }),
);

it("finds a fault in every list that the structure does not allow", () => {
  fc.assert(
    fc.property(cases, ({ nodes, list }) => {
      const allowed = new RegExp(`^${expression(nodes)}$`).test(list);
      if (!allowed) {
        expect(issuesOf(schemaFor(nodes), list)).not.toEqual([]);
      }
    }),
    { numRuns: 2_000, seed: 20261029 },
  );
});

it("finds none in a list that it allows, when each tag has one place", () => {
  const unambiguous = cases.filter(
    ({ nodes }) => new Set(tagsOf(nodes)).size === tagsOf(nodes).length,
  );
  fc.assert(
    fc.property(unambiguous, ({ nodes, list }) => {
      const allowed = new RegExp(`^${expression(nodes)}$`).test(list);
      expect(issuesOf(schemaFor(nodes), list).length === 0).toBe(allowed);
    }),
    { numRuns: 2_000, seed: 20261029 },
  );
});

it("tells a stranger once, and reads the rest as if it was not there", () => {
  const withStranger = cases.chain(({ nodes, list }) =>
    fc.record({
      nodes: fc.constant(nodes),
      list: fc.constant(list),
      at: fc.nat({ max: list.length }),
    }),
  );
  fc.assert(
    fc.property(withStranger, ({ nodes, list, at }) => {
      const schema = schemaFor(nodes);
      const all = issuesOf(schema, `${list.slice(0, at)}Z${list.slice(at)}`);
      expect(all.sort()).toEqual(["UNKNOWN_SEGMENT", ...issuesOf(schema, list)].sort());
    }),
    { numRuns: 500, seed: 20261029 },
  );
});

it("reads nothing ahead: a tag with two places takes the first, whatever that leaves missing", () => {
  const optional = { tag: "B", required: false, max: 1 };
  const loop: Node = { tag: "A", required: true, max: 1, inside: [optional] };
  const schema = schemaFor([loop, { tag: "B", required: true, max: 1 }]);
  expect(issuesOf(schema, "ABB")).toEqual([]);
  // The structure allows it, as the B after the loop: the contract tells people to write it otherwise.
  expect(issuesOf(schema, "AB")).toEqual(["MISSING_MANDATORY_SEGMENT"]);
});
