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
    expect(text).toContain("# INVENTED, and written without the X12 standard");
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
      (d) => (d.elements.note.type = "money"),
      "/elements/note/type: must be one of text, integer, decimal, date, time",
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
      "a segment that is a loop too",
      (d) => (d.transactionSets.Q50.structure[1].loop = "notes"),
      "/transactionSets/Q50/structure/1: must be either a `segment`, or a `loop` with its `structure` (the `when` of a loop goes to its first segment)",
    ],
    [
      "a loop that is a segment too",
      (d) => (d.transactionSets.Q50.structure[3].segment = "QPT"),
      "/transactionSets/Q50/structure/3: must be either a `segment`, or a `loop` with its `structure` (the `when` of a loop goes to its first segment)",
    ],
    [
      "a fact that does not exist",
      (d) => (d.acknowledgement.segments.groupStart[0].elements[0].from = "group.name"),
      "/acknowledgement/segments/groupStart/0/elements/0: must be one of a fact (`from`, with a name of the table in contracts/x12-schema/README.md), a `text`, or `components`",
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
      expect(problem).toContain(`; number 2 of the list is ${code}, not a text`);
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

  it("reads a document with thousands of mistakes in one pass, and lists the first 100", () => {
    const bad = (d: Loose): void => {
      for (let i = 0; i < 64; i++) {
        d.transactionSets[`Q${i}`] = { structure: Array(500).fill({ bogus: 1 }) };
      }
    };
    expect(problems(bad)).toHaveLength(100);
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
      "/transactionSets/Q50/structure/4/structure/0: the first segment of a loop opens it, and is there once in each: say on the loop itself whether it is required and how often it occurs",
    ],
    [
      "a first segment that is required, which says nothing of the loop",
      (d) => (d.transactionSets.Q50.structure[4].structure[0].required = true),
      "/transactionSets/Q50/structure/4/structure/0: the first segment of a loop opens it, and is there once in each: say on the loop itself whether it is required and how often it occurs",
    ],
    [
      "a place that the one before hides, as it takes any number",
      (d) => {
        d.transactionSets.Q50.structure[1].max = "unlimited";
        d.transactionSets.Q50.structure.splice(2, 0, { segment: "QTX" });
      },
      "/transactionSets/Q50/structure/2: QTX can go to the place just before, which takes what is meant for this one: write them as one, or tell them apart with `when`",
    ],
    [
      "a required place after an optional one for the same segment",
      (d) => d.transactionSets.Q50.structure.splice(5, 0, { segment: "QTL" }),
      "/transactionSets/Q50/structure/6: QTL can go to the place just before, which takes what is meant for this one: write them as one, or tell them apart with `when`",
    ],
    [
      "a loop that another one hides",
      (d) => {
        delete d.transactionSets.Q50.structure[2].structure[0].when;
        d.transactionSets.Q50.structure[2].required = false;
        d.transactionSets.Q50.structure[3].required = true;
      },
      "/transactionSets/Q50/structure/3: QPT can go to the place just before, which takes what is meant for this one: write them as one, or tell them apart with `when`",
    ],
    [
      "more implied decimals than digits",
      (d) => Object.assign(d.elements.price, { maxLength: 1 }),
      "/elements/price: impliedDecimals (2) is more than maxLength (1)",
    ],
    [
      "a condition on a value that the element cannot have",
      (d) => (d.transactionSets.Q50.structure[4].structure[0].when = { element: 1, is: ["ONE"] }),
      '/transactionSets/Q50/structure/4/structure/0/when/is: "ONE" is not a value of "line-number": it must be a whole number',
    ],
    [
      "two loops of one name side by side",
      (d) => (d.transactionSets.Q50.structure[3].loop = "buyer"),
      '/transactionSets/Q50/structure/3/loop: there is another loop "buyer" at this level',
    ],
    [
      "a loop with the name of what describes the transaction set",
      (d) => (d.transactionSets.Q50.structure[4].loop = "group"),
      '/transactionSets/Q50/structure/4/loop: "group" has another meaning in a transaction set read as JSON: give the loop another name',
    ],
    [
      "a loop with the name of a segment beside it",
      (d) => (d.transactionSets.Q50.structure[4].loop = "QTL"),
      '/transactionSets/Q50/structure/4/loop: "QTL" has another meaning in a transaction set read as JSON: give the loop another name',
    ],
    [
      "a loop with the name of the second place of a segment",
      (d) => (d.transactionSets.Q50.structure[4].loop = "QTX_2"),
      '/transactionSets/Q50/structure/4/loop: "QTX_2" has another meaning in a transaction set read as JSON: give the loop another name',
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
      (d) => (d.acknowledgement.errorCodes.segment.UNKNOWN_THING = "CODE"),
      '/acknowledgement/errorCodes/segment/UNKNOWN_THING: "UNKNOWN_THING" is not a code of docs/x12-validation-errors.md',
    ],
    [
      "a special code at the wrong level",
      (d) => (d.acknowledgement.errorCodes.element.withElementErrors = "CODE"),
      '/acknowledgement/errorCodes/element/withElementErrors: "withElementErrors" is not a code of docs/x12-validation-errors.md',
    ],
  ] as [string, (document: Loose) => void, string][])("refuses %s", (_what, edit, problem) => {
    expect(problems(edit)).toEqual([problem]);
  });

  it("takes no name of the language for a name of the document", () => {
    for (const name of ["constructor", "toString", "hasOwnProperty", "valueOf"]) {
      const edits: ((d: Loose) => void)[] = [
        // The element that the `when` of the loop buyer looks at.
        (d) => (d.segments.QPT.elements[0].element = name),
        (d) => (d.segments.QLN.elements[3].composite = name),
        (d) => (d.composites.item.components[0].element = name),
      ];
      for (const edit of edits) {
        const [problem, ...others] = problems(edit);
        expect(problem).toMatch(new RegExp(`: there is no (element|composite) "${name}"$`));
        expect(others).toEqual([]);
      }
    }
  });

  it("accepts two places of one segment that cannot be taken for each other", () => {
    const edits: ((d: Loose) => void)[] = [
      // Both are required, so that the second one always has its own.
      (d) => {
        Object.assign(d.transactionSets.Q50.structure[1], { required: true });
        d.transactionSets.Q50.structure.splice(2, 0, { segment: "QTX", required: true });
      },
      // The first one takes a buyer only, and leaves the others to the second.
      (d) => {
        d.transactionSets.Q50.structure[2].required = false;
        d.transactionSets.Q50.structure[3].required = true;
      },
      // The one that opens a loop is there once, and the next is another one.
      (d) =>
        d.transactionSets.Q50.structure[4].structure.splice(1, 0, {
          segment: "QLN",
          required: true,
        }),
    ];
    for (const edit of edits) {
      expect(problems(edit)).toEqual([]);
    }
  });

  it.each([
    [
      "a code at a level where its issue is never found",
      (d) => (d.acknowledgement.errorCodes.element.UNKNOWN_SEGMENT = "CODE"),
      '/acknowledgement/errorCodes/element/UNKNOWN_SEGMENT: "UNKNOWN_SEGMENT" is never found at this level, but at: segment',
    ],
    [
      "a code for an issue of a file that gets no answer",
      (d) => (d.acknowledgement.errorCodes.group.MISSING_ISA = "CODE"),
      '/acknowledgement/errorCodes/group/MISSING_ISA: "MISSING_ISA" is never told in an acknowledgement',
    ],
    [
      "a fact where it is not known",
      (d) => (d.acknowledgement.segments.groupStart[0].elements[1].from = "segment.tag"),
      '/acknowledgement/segments/groupStart/0/elements/1: "segment.tag" is not known in groupStart: it would always be empty',
    ],
    [
      "a fact where it is not known, inside a composite",
      (d) =>
        (d.acknowledgement.segments.segmentError[0].elements[1].components[0].from = "element.id"),
      '/acknowledgement/segments/segmentError/0/elements/1/components/0: "element.id" is not known in segmentError: it would always be empty',
    ],
    [
      "the second of a fact that there is one of",
      (d) => (d.acknowledgement.segments.groupStart[0].elements[1].number = 2),
      '/acknowledgement/segments/groupStart/0/elements/1: "group.version" has one value: `number` is for group.error and transactionSet.error',
    ],
    [
      "a group that holds orders too, which nobody would acknowledge",
      (d) => (d.acknowledgement.group = "QQQ"),
      '/acknowledgement/group: "QQQ" is the group of the transaction set Q50 too, which would then never be acknowledged',
    ],
    [
      "no segment at all",
      (d) => (d.acknowledgement.segments = {}),
      "/acknowledgement/segments: must NOT have fewer than 1 properties",
    ],
  ] as [string, (document: Loose) => void, string][])(
    "refuses an acknowledgement with %s",
    (_what, edit, problem) => {
      expect(problems(edit)).toEqual([problem]);
    },
  );

  it("accepts a description of the acknowledgement itself, in its group", () => {
    expect(
      problems((d) => {
        d.transactionSets.QRE = { group: "QF", structure: [{ segment: "QTL" }] };
      }),
    ).toEqual([]);
  });

  it("limits how deep loops go and how large a structure is", () => {
    let deep: Loose = { segment: "QTX" };
    for (let depth = 0; depth < 20_000; depth++) {
      deep = { loop: "deeper", structure: [{ segment: "QTX" }, deep] };
    }
    const document = { ...(fictitiousDocument() as Loose) };
    document.transactionSets = { Q50: { structure: [deep] } };
    expect(checkSchema(document)).toEqual([
      { path: "", message: "the document is nested too deeply" },
    ]);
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
      "/transactionSets/Q50/structure: the structure has more than 10000 segments and loops",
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
