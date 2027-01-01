import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkSchema, loadSchema, X12SchemaError } from "./load-schema.ts";
import { fictitiousDocument } from "./testing/fictitious-schema.ts";

// biome-ignore lint/suspicious/noExplicitAny: a test breaks a document in any way it can be broken
type Loose = any;

/** The problems of the example after an edit, as "path: message". */
function problems(edit: (document: Loose) => void): string[] {
  const document = structuredClone(fictitiousDocument()) as Loose;
  edit(document);
  return checkSchema(document).map(({ path, message }) => `${path}: ${message}`);
}

describe("the fictitious schema", () => {
  it("is right, says that it is invented, and is not changed by loading it", () => {
    const document = fictitiousDocument();
    const before = structuredClone(document);
    const schema = loadSchema(document);
    expect([...schema.versions]).toEqual(["Q00100"]);
    expect([...schema.transactionSets.keys()]).toEqual(["Q50"]);
    expect(document).toEqual(before);
    const path = "../../../contracts/x12-schema/examples/fictitious-orders.x12-schema.yaml";
    const text = readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
    expect(text).toContain("# INVENTED. This is not an X12 transaction set");
  });
});

describe("the shape of a document", () => {
  it.each([
    [
      "a misspelt key",
      (d) => (d.segments.QHD.element = []),
      '/segments/QHD: unknown property "element"',
    ],
    ["a missing key", (d) => delete d.versions, ': missing property "versions"'],
    ["another version of the format", (d) => (d.formatVersion = 2), "/formatVersion: must be 1"],
    [
      "a type that does not exist",
      (d) => (d.elements.price.type = "money"),
      "/elements/price/type: must be one of text, integer, decimal, date, time",
    ],
    [
      "decimals that are implied in a text",
      (d) => (d.elements.note.impliedDecimals = 2),
      "/elements/note: impliedDecimals is for an element of type integer only",
    ],
    [
      "a segment of the envelope",
      (d) => (d.segments.GS = { elements: [{ element: "note" }] }),
      '/segments: "GS" is a segment of the envelope, which a schema does not describe',
    ],
    [
      "a tag that cannot be one",
      (d) => (d.segments.qhd = { elements: [{ element: "note" }] }),
      '/segments: "qhd" does not match ^[A-Z][A-Z0-9]{1,2}$',
    ],
    [
      "a maximum of zero",
      (d) => (d.transactionSets.Q50.structure[1].max = 0),
      '/transactionSets/Q50/structure/1/max: must be a whole number of at least 1, or "unlimited"',
    ],
    [
      "an element and a composite at one position",
      (d) => (d.segments.QLN.elements[0].composite = "item"),
      "/segments/QLN/elements/0: must have either `element` or `composite`, and not both",
    ],
    [
      "a loop without a structure",
      (d) => delete d.transactionSets.Q50.structure[2].structure,
      "/transactionSets/Q50/structure/2: must be either a `segment`, or a `loop` with its `structure` (the `when` of a loop goes to its first segment)",
    ],
    [
      "a fact that does not exist",
      (d) => (d.acknowledgement.segments.groupStart[0].elements[0].from = "group.name"),
      "/acknowledgement/segments/groupStart/0/elements/0: must be a fact (`from`, one of those in the README), a `text`, or `components`",
    ],
  ] as [string, (document: Loose) => void, string][])(
    "refuses %s, with one problem",
    (_what, edit, problem) => {
      expect(problems(edit)).toEqual([problem]);
    },
  );

  it("refuses a code that YAML reads as something else, and says to quote it", () => {
    for (const code of [1, true, null]) {
      const [problem, ...others] = problems((d) => (d.elements.unit.codes = ["EACH", code]));
      expect(others).toEqual([]);
      expect(problem).toMatch(/^\/elements\/unit\/codes: must be a list of codes.*quote a code/);
    }
  });

  it("refuses a rule with a misspelt name, two names or one position", () => {
    for (const rule of [
      { allOrNon: [1, 2] },
      { allOrNone: [1, 2], atLeastOne: [1, 2] },
      { atMostOne: [1] },
      { ifPresent: 1 },
      { ifPresent: 1, thenAll: [] },
    ]) {
      const [problem, ...others] = problems((d) => (d.segments.QLN.rules = [rule]));
      expect(others).toEqual([]);
      expect(problem).toMatch(/^\/segments\/QLN\/rules\/0: must be one rule/);
    }
  });

  it("refuses what is no document at all", () => {
    for (const nothing of [undefined, null, 1, "text", [], {}]) {
      expect(checkSchema(nothing)).not.toEqual([]);
    }
  });

  it("does not take a name that objects have of their own for a definition", () => {
    expect(problems((d) => (d.segments.QHD.elements[0].element = "constructor"))).toEqual([
      '/segments/QHD/elements/0/element: there is no element "constructor"',
    ]);
  });
});

describe("the meaning of a document", () => {
  it.each([
    [
      "an element that is not defined",
      (d) => (d.segments.QHD.elements[0].element = "order"),
      '/segments/QHD/elements/0/element: there is no element "order"',
    ],
    [
      "a composite that is not defined",
      (d) => (d.segments.QLN.elements[3].composite = "article"),
      '/segments/QLN/elements/3/composite: there is no composite "article"',
    ],
    [
      "a component that is not defined",
      (d) => (d.composites.item.components[1].element = "hue"),
      '/composites/item/components/1/element: there is no element "hue"',
    ],
    [
      "a name used twice",
      (d) => (d.composites.note = d.composites.item),
      '/composites/note: "note" is the name of a simple element too',
    ],
    [
      "lengths that exclude each other",
      (d) => (d.elements.note.minLength = 41),
      "/elements/note: minLength (41) is more than maxLength (40)",
    ],
    [
      "a date that is too short to be one",
      (d) => (d.elements["order-date"].minLength = 5),
      "/elements/order-date: a date has 6 to 8 digits: set minLength and maxLength within that",
    ],
    [
      "a code longer than its element",
      (d) => (d.elements.unit.codes = ["EACH", "PALLET"]),
      '/elements/unit/codes: the code "PALLET" is not a value of the element: it has 6 characters, and at most 4 characters are allowed',
    ],
    [
      "a code of another type",
      (d) => (d.elements.count.codes = ["ONE"]),
      '/elements/count/codes: the code "ONE" is not a value of the element: it must be a whole number',
    ],
    [
      "a rule about a position that is not there",
      (d) => (d.segments.QPT.rules = [{ atLeastOne: [2, 4] }]),
      "/segments/QPT/rules/0: there is no position 4: there are 3",
    ],
    [
      "a rule that asks for what it starts from",
      (d) => (d.composites.item.rules = [{ ifPresent: 2, thenAll: [1, 2] }]),
      "/composites/item/rules/0: position 2 is on both sides of the rule",
    ],
    [
      "a segment that is not defined",
      (d) => (d.transactionSets.Q50.structure[1].segment = "QZZ"),
      '/transactionSets/Q50/structure/1/segment: there is no segment "QZZ"',
    ],
    [
      "a loop that starts with a loop",
      (d) => {
        const [, , buyer] = d.transactionSets.Q50.structure;
        buyer.structure = [{ loop: "inner", structure: buyer.structure }];
      },
      "/transactionSets/Q50/structure/2/structure/0: a loop must start with a segment, which opens it, and not with another loop",
    ],
    [
      "a first segment that repeats",
      (d) => (d.transactionSets.Q50.structure[4].structure[0].max = 2),
      "/transactionSets/Q50/structure/4/structure/0: the first segment of a loop opens it, and is there once in each: say how often the loop occurs on the loop itself",
    ],
    [
      "two loops of one name side by side",
      (d) => (d.transactionSets.Q50.structure[3].loop = "buyer"),
      '/transactionSets/Q50/structure/3/loop: there is another loop "buyer" at this level',
    ],
    [
      "a condition on a code that does not exist",
      (d) => (d.transactionSets.Q50.structure[2].structure[0].when.is = ["AGENT"]),
      '/transactionSets/Q50/structure/2/structure/0/when/is: "AGENT" is not a code of "role"',
    ],
    [
      "a condition on a composite",
      (d) => (d.transactionSets.Q50.structure[4].structure[0].when = { element: 4, is: ["ITEM"] }),
      "/transactionSets/Q50/structure/4/structure/0/when/element: element 4 of QLN is a composite, and `when` looks at a simple element",
    ],
    [
      "a condition on an element that is not there",
      (d) => (d.transactionSets.Q50.structure[4].structure[0].when = { element: 9, is: ["1"] }),
      "/transactionSets/Q50/structure/4/structure/0/when/element: QLN has no element 9: it has 5",
    ],
    [
      "a code for an issue that does not exist",
      (d) => (d.acknowledgement.errorCodes.segment.UNKNOWN_THING = "S5"),
      '/acknowledgement/errorCodes/segment/UNKNOWN_THING: "UNKNOWN_THING" is not a code of docs/x12-validation-errors.md',
    ],
    [
      "a special code at the wrong level",
      (d) => (d.acknowledgement.errorCodes.element.withElementErrors = "S5"),
      '/acknowledgement/errorCodes/element/withElementErrors: "withElementErrors" is not a code of docs/x12-validation-errors.md',
    ],
  ] as [string, (document: Loose) => void, string][])("refuses %s", (_what, edit, problem) => {
    expect(problems(edit)).toEqual([problem]);
  });

  it("accepts a first segment that says what it is anyway", () => {
    expect(
      problems((d) =>
        Object.assign(d.transactionSets.Q50.structure[4].structure[0], { required: true, max: 1 }),
      ),
    ).toEqual([]);
  });

  it("limits how deep loops go and how large a structure is", () => {
    const nested = (depth: number): Loose =>
      depth === 0
        ? { segment: "QTX" }
        : { loop: "deeper", structure: [{ segment: "QTX" }, nested(depth - 1)] };
    expect(problems((d) => (d.transactionSets.Q50.structure = [nested(19)]))).toEqual([]);
    expect(problems((d) => (d.transactionSets.Q50.structure = [nested(20)]))[0]).toContain(
      "loops are nested more than 20 deep",
    );
    const wide = { loop: "wide", structure: Array(500).fill({ segment: "QTX" }) };
    expect(
      problems((d) => {
        d.transactionSets.Q50.structure = Array.from({ length: 20 }, (_none, i) => ({
          ...wide,
          loop: `wide${i}`,
        }));
      }),
    ).toEqual([
      "/transactionSets/Q50/structure: the structure has 10020 segments and loops, more than 10000",
    ]);
  });
});

it("throws an error that says what is wrong, all of it in `problems`", () => {
  const document = structuredClone(fictitiousDocument()) as Loose;
  for (const tag of ["QHD", "QPT", "QLN", "QTX", "QTL"]) {
    document.segments[tag].elements[0].element = "nothing";
  }
  document.elements.note.minLength = 41;
  let error: unknown;
  try {
    loadSchema(document);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(X12SchemaError);
  expect((error as X12SchemaError).problems).toHaveLength(6);
  expect((error as X12SchemaError).message).toMatch(
    /^The X12 schema cannot be used: \/elements\/note: minLength.* \(and 1 more\)$/,
  );
});
