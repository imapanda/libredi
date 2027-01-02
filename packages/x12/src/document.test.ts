import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildInterchange,
  DocumentError,
  type InterchangeToBuild,
  readDocument,
  readTransactionSets,
  type TransactionSet,
  validate,
} from "./index.ts";
import type { NodeDocument, X12Schema } from "./schema.ts";
import { fictitious, schemaOf } from "./testing/fictitious-schema.ts";
import { bytesOf, GS, interchange, textOf } from "./testing/helpers.ts";

const file = (body: readonly string[], type = "Q50"): string =>
  interchange([GS, `ST*${type}*0001`, ...body, `SE*${body.length + 2}*0001`, "GE*1*1"]);
const setOf = (text: string): TransactionSet =>
  [...readTransactionSets(bytesOf(text))][0] as TransactionSet;
const documentOf = (body: readonly string[], schema?: X12Schema): Record<string, unknown> => {
  const text = file(body, schema === undefined ? "Q50" : "Q1");
  const {
    interchange: _i,
    group: _g,
    transactionSet: _t,
    ...rest
  } = readDocument(setOf(text), [schema ?? fictitious]);
  return rest;
};

const settings: Omit<InterchangeToBuild, "groups"> = {
  sender: { qualifier: "QA", id: "SAMPLEBUYER" },
  receiver: { qualifier: "QB", id: "SAMPLESELLER" },
  preparedAt: new Date("2030-10-15T08:30:00Z"),
  version: "00000",
  controlNumber: "1",
  usage: "Q",
  agreement: {
    authorization: { qualifier: "Q0" },
    password: { qualifier: "Q0" },
    acknowledgementRequest: "Q",
  },
  schemas: [fictitious],
};
const build = (
  document: Record<string, unknown>,
  { schema = fictitious, type = "Q50" }: { schema?: X12Schema; type?: string } = {},
): Uint8Array =>
  buildInterchange({
    ...settings,
    schemas: [schema],
    groups: [
      {
        type: "QQQ",
        sender: "BUYERAPP",
        receiver: "SELLERAPP",
        controlNumber: "1",
        agency: "Q",
        version: "Q00100",
        transactionSets: [{ type, controlNumber: "0001", document }],
      },
    ],
  });
/** The segments between ST and SE. */
const bodyOf = (bytes: Uint8Array): string[] => textOf(bytes).split("~").slice(3, -4);

const ORDER = [
  "QHD*PO-0001*20301015*0830",
  "QTX*HANDLE WITH CARE^CALL FIRST",
  "QPT*BUYER*SAMPLE RETAIL ONE*LYON",
  "QPT*SELLER*SAMPLE SUPPLIES",
  "QPT*PAYER**PARIS",
  "QLN*1*12*EACH*ITEM-100:BLUE:L*1250",
  "QTX*GIFT",
  "QLN*2*3.5*CASE*ITEM-200*5",
  "QTL*2",
];

describe("a transaction set read as a document", () => {
  it("has its envelope, its segments by tag and its loops by name", () => {
    expect(readDocument(setOf(file(ORDER)), [fictitious])).toEqual({
      interchange: {
        sender: { qualifier: "QA", id: "SAMPLEBUYER" },
        receiver: { qualifier: "QB", id: "SAMPLESELLER" },
        date: "301015",
        time: "0830",
        version: "00000",
        controlNumber: "000000001",
        usage: "Q",
      },
      group: {
        type: "QQQ",
        sender: "BUYERAPP",
        receiver: "SELLERAPP",
        date: "20301015",
        time: "0830",
        controlNumber: "1",
        agency: "Q",
        version: "Q00100",
      },
      transactionSet: { type: "Q50", controlNumber: "0001" },
      QHD: { e1: "PO-0001", e2: "20301015", e3: "0830" },
      QTX: [{ e1: ["HANDLE WITH CARE", "CALL FIRST"] }],
      buyer: { QPT: { e1: "BUYER", e2: "SAMPLE RETAIL ONE", e3: "LYON" } },
      party: [
        { QPT: { e1: "SELLER", e2: "SAMPLE SUPPLIES" } },
        { QPT: { e1: "PAYER", e3: "PARIS" } },
      ],
      line: [
        {
          QLN: {
            e1: "1",
            e2: "12",
            e3: "EACH",
            e4: { c1: "ITEM-100", c2: "BLUE", c3: "L" },
            e5: "12.50",
          },
          QTX: [{ e1: ["GIFT"] }],
        },
        { QLN: { e1: "2", e2: "3.5", e3: "CASE", e4: { c1: "ITEM-200" }, e5: "0.05" } },
      ],
      QTL: { e1: "2" },
    });
  });

  it.each([
    ["000120", "120", "1.20"],
    ["0", "0", "0.00"],
    ["-5", "-5", "-0.05"],
    ["-001250", "-1250", "-12.50"],
    ["-000", "0", "0.00"],
  ])("has the number %s as %s, and as %s with two implied decimals", (written, whole, implied) => {
    const schema = schemaOf({
      elements: {
        whole: { type: "integer", minLength: 1, maxLength: 9 },
        implied: { type: "integer", impliedDecimals: 2, minLength: 1, maxLength: 9 },
      },
      segments: { QA: { elements: [{ element: "whole" }, { element: "implied" }] } },
    });
    expect(documentOf([`QA*${written}*${written}`], schema)).toEqual({
      QA: { e1: whole, e2: implied },
    });
  });

  it.each([
    [".5", "0.5"],
    ["-.50", "-0.50"],
    ["012.", "12"],
    ["12.50", "12.50"],
    ["00", "0"],
  ])("has the decimal %s as %s", (written, read) => {
    const body = ORDER.map((segment) => segment.replace("*3.5*", `*${written}*`));
    expect(documentOf(body)["line"]).toMatchObject([{}, { QLN: { e2: read } }]);
  });

  it("numbers the second place of a segment in one object, and the one after the first of a loop", () => {
    const schema = schemaOf({
      segments: { QA: { elements: [{ element: "any" }] }, QB: { elements: [{ element: "any" }] } },
      transactionSets: {
        Q1: {
          structure: [
            { segment: "QA" },
            { loop: "pair", max: 2, structure: [{ segment: "QB" }, { segment: "QB" }] },
            { segment: "QA" },
          ],
        },
      },
    });
    const document = {
      QA: { e1: "1" },
      pair: [{ QB: { e1: "2" }, QB_2: { e1: "3" } }, { QB: { e1: "4" } }],
      QA_2: { e1: "5" },
    };
    const body = ["QA*1", "QB*2", "QB*3", "QB*4", "QA*5"];
    // The third QB has room in no place of its loop, and opens the next one.
    expect(documentOf(body, schema)).toEqual(document);
    expect(bodyOf(build(document, { schema, type: "Q1" }))).toEqual(body);
  });

  it("takes no name of the language for a name of the schema, both ways", () => {
    for (const loop of ["constructor", "toString", "valueOf"]) {
      for (const max of [1, "unlimited"] as const) {
        const schema = schemaOf({
          transactionSets: { Q1: { structure: [{ loop, max, structure: [{ segment: "QA" }] }] } },
        });
        const occurrence = { QA: { e1: "1" } };
        const document = documentOf(["QA*1"], schema);
        expect(document).toEqual({ [loop]: max === 1 ? occurrence : [occurrence] });
        expect(bodyOf(build(document, { schema, type: "Q1" }))).toEqual(["QA*1"]);
        expect(bodyOf(build({}, { schema, type: "Q1" }))).toEqual([]);
      }
    }
  });

  it("is not read when it is larger than the limit", () => {
    const set = setOf(file(ORDER));
    // 9 segments, their elements (an empty one between two others too) or repetitions, 2 composites of 3.
    const values = 9 + (3 + 2 + 3 + 2 + 3 + 5 + 1 + 5 + 1) + 6;
    expect(readDocument(set, [fictitious], { maxValues: values })).toHaveProperty("QTL");
    expect(() => readDocument(set, [fictitious], { maxValues: values - 1 })).toThrow(
      `the transaction set has more than ${values - 1} segments, elements and components at segment 12`,
    );
    expect(() => readDocument(set, [fictitious], { maxValues: 0 })).toThrow(RangeError);
  });

  it("reads what the validator accepts: separators and spaces that separate nothing", () => {
    const loose = [
      "QHD*PO-0001^*20301015*0830*^ * ",
      "QPT*BUYER*SAMPLE RETAIL ONE*LYON::",
      "QPT*SELLER*SAMPLE SUPPLIES",
      "QLN*1*12*EACH*ITEM-100:::: *1250*",
      "QTL*1* ",
    ];
    const strict = [
      "QHD*PO-0001*20301015*0830",
      "QPT*BUYER*SAMPLE RETAIL ONE*LYON",
      "QPT*SELLER*SAMPLE SUPPLIES",
      "QLN*1*12*EACH*ITEM-100*1250",
      "QTL*1",
    ];
    expect(validate(bytesOf(file(loose)), { schemas: [fictitious] }).issues).toEqual([]);
    expect(documentOf(loose)).toEqual(documentOf(strict));
  });

  it("keeps the spaces of a text, and those that are not of ASCII", () => {
    const document = documentOf(["QHD* PO 1 *20301015", "QPT*BUYER*\u00a0", "QLN*1***I", "QTL*1"]);
    expect(document).toMatchObject({ QHD: { e1: " PO 1 " }, buyer: { QPT: { e2: "\u00a0" } } });
  });

  it("leaves a number that is none as it is, since the validator has refused it", () => {
    const body = ORDER.map((segment) => segment.replace("*1250", "*1.5"));
    expect(documentOf(body)["line"]).toMatchObject([{ QLN: { e5: "1.5" } }, {}]);
  });

  it("leaves out a composite and a list that hold nothing", () => {
    const schema = schemaOf({
      composites: { pair: { components: [{ element: "any" }, { element: "any" }] } },
      segments: {
        QA: {
          elements: [{ element: "any" }, { composite: "pair" }, { element: "any", maxRepeat: 3 }],
        },
      },
    });
    expect(documentOf(["QA*1*:*^"], schema)).toEqual({ QA: { e1: "1" } });
  });

  it("has the last segment of a transaction set that has no SE", () => {
    const text = interchange([GS, "ST*Q50*0001", ...ORDER, "GE*1*1"]);
    expect(readDocument(setOf(text), [fictitious])["QTL"]).toEqual({ e1: "2" });
  });

  it("leaves out a repetition that is empty, as EDIFACT messages do", () => {
    const body = ORDER.map((segment) => segment.replace("CARE^CALL", "CARE^^ ^CALL"));
    expect(documentOf(body)["QTX"]).toEqual([{ e1: ["HANDLE WITH CARE", "CALL FIRST"] }]);
  });

  it("refuses what it would have to leave out", () => {
    for (const [change, code, what] of [
      ["QHD*PO-0001*20301015*0830*MORE", "UNEXPECTED_DATA", "an element 4"],
      ["QHD*PO-0001:X*20301015", "UNEXPECTED_DATA", "a component 2 in element 1"],
      ["QHD*PO-0001^X*20301015", "UNEXPECTED_DATA", "a repetition of element 1"],
      ["QZZ*1", "SEGMENT_OUT_OF_PLACE", "segment 4 (QZZ) does not fit the structure of Q50"],
      ["QTL*1", "SEGMENT_OUT_OF_PLACE", "segment 5 (QTX) does not fit"],
    ] as const) {
      const text = file([change, ...ORDER.slice(1)]);
      let error: unknown;
      try {
        readDocument(setOf(text), [fictitious]);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(DocumentError);
      expect(error).toMatchObject({ code });
      expect((error as Error).message).toContain(what);
    }
    const other = setOf(file(ORDER).replace("Q00100", "Q00200"));
    expect(() => readDocument(other, [fictitious])).toThrow(
      "no schema describes the transaction set Q50 in the version Q00200",
    );
  });
});

describe("a document written as an interchange", () => {
  it("gives back the file it was read from", () => {
    const text = file(ORDER);
    const bytes = build(readDocument(setOf(text), [fictitious]));
    expect(textOf(bytes)).toBe(text);
    expect(validate(bytes, { schemas: [fictitious] }).issues).toEqual([]);
  });

  it("takes one object where there can be several, whole numbers, and leaves out what is empty", () => {
    const line = {
      QLN: { e1: 1, e2: "", e4: { c1: "ITEM", c2: "" }, e5: "12.5" },
      QTX: { e1: ["", "GIFT", "", "CALL"] },
    };
    const document = {
      QHD: { e1: "PO", e2: "20301015", e3: undefined },
      QTX: undefined,
      buyer: { QPT: { e1: "BUYER", e2: "A" } },
      line,
      QTL: { e1: 1 },
    };
    expect(bodyOf(build(document))).toEqual([
      "QHD*PO*20301015",
      "QPT*BUYER*A",
      "QLN*1***ITEM*1250",
      "QTX*GIFT^CALL",
      "QTL*1",
    ]);
  });

  it.each([
    ["12.50", "1250"],
    ["12", "1200"],
    ["0.05", "5"],
    ["-0.5", "-50"],
    ["12.500", "1250"],
    ["0", "0"],
  ])("writes %s with two implied decimals as %s", (value, written) => {
    const document = documentOf(ORDER) as { line: { QLN: Record<string, unknown> }[] };
    (document.line[0] as { QLN: Record<string, unknown> }).QLN["e5"] = value;
    expect(bodyOf(build(document))[5]).toBe(`QLN*1*12*EACH*ITEM-100:BLUE:L*${written}`);
  });

  it("fills a number with zeros to its least length", () => {
    const element = (type: "integer" | "decimal", impliedDecimals?: number) => ({
      type,
      minLength: 4,
      maxLength: 9,
      ...(impliedDecimals === undefined ? {} : { impliedDecimals }),
    });
    const schema = schemaOf({
      elements: { a: element("integer"), b: element("integer", 2), c: element("decimal") },
      segments: { QA: { elements: [{ element: "a" }, { element: "b" }, { element: "c" }] } },
    });
    const bytes = build({ QA: { e1: "7", e2: "-0.5", e3: "1.5" } }, { schema, type: "Q1" });
    expect(bodyOf(bytes)).toEqual(["QA*0007*-0050*001.5"]);
    expect(validate(bytes, { schemas: [schema] }).issues).toEqual([]);
  });

  it.each([
    [{ QHX: {} }, "UNKNOWN_PROPERTY", "QHX: is no segment or loop of the schema at this place"],
    [{ QHD: { e9: "1" } }, "UNKNOWN_PROPERTY", "QHD.e9: QHD has the elements e1 to e3"],
    [{ QHD: { e0: "1" } }, "UNKNOWN_PROPERTY", "QHD.e0: "],
    [{ QHD: "PO" }, "INVALID_VALUE", "QHD: expected an object: QHD has the elements e1 to e3"],
    [
      { QHD: { e1: 1.5 } },
      "INVALID_VALUE",
      "QHD.e1: expected text or a whole number, not the number 1.5",
    ],
    [{ QHD: { e1: null } }, "INVALID_VALUE", "QHD.e1: expected text or a whole number, not null"],
    [{ QHD: { e1: true } }, "INVALID_VALUE", "not a value of type boolean"],
    [{ QHD: { e1: ["A", "B"] } }, "INVALID_VALUE", "QHD.e1: this element is not repeated"],
    [{ QTL: { e1: "two" } }, "INVALID_VALUE", "QTL.e1: expected a number, not two"],
    [{ QTL: { e1: "1.5" } }, "INVALID_VALUE", "QTL.e1: expected a whole number, not 1.5"],
    [
      { line: [{ QLN: {} }, { QTX: {} }] },
      "MISSING_FIRST_SEGMENT",
      "line[1]: the loop line starts with its QLN segment",
    ],
    [{ line: ["X"] }, "INVALID_VALUE", "line[0]: an occurrence of a loop is an object"],
    [
      { line: { QLN: { e4: "ITEM" } } },
      "INVALID_VALUE",
      "line.QLN.e4: expected an object: the composite has the components c1 to c3",
    ],
    [{ line: { QLN: { e4: { c4: "X" } } } }, "UNKNOWN_PROPERTY", "line.QLN.e4.c4: "],
    [
      { buyer: [{ QPT: { e1: "BUYER" } }, { QPT: { e1: "BUYER" } }] },
      "INVALID_VALUE",
      "buyer: the schema allows 1 here, and the document has 2",
    ],
    [
      { QTX: { e1: ["1", "2", "3", "4", "5", "6"] } },
      "INVALID_VALUE",
      "QTX.e1: the schema allows 5 here, and the document has 6",
    ],
    [
      { line: { QLN: { e5: "1.255" } } },
      "INVALID_VALUE",
      "line.QLN.e5: 1.255 has more than 2 decimals, and is not rounded",
    ],
  ])("refuses %j and says where", (document, code, message) => {
    let error: unknown;
    try {
      build(document);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DocumentError);
    expect((error as DocumentError).code).toBe(code);
    expect((error as Error).message).toContain(message);
  });

  it("takes the type of the group from the schema, counts what it writes, and needs a type", () => {
    const document = documentOf(ORDER);
    const group = {
      sender: "A",
      receiver: "B",
      controlNumber: "7",
      agency: "Q",
      version: "Q00100",
      transactionSets: ["0001", "0002"].map((controlNumber) => ({
        type: "Q50",
        controlNumber,
        document,
      })),
    };
    const bytes = buildInterchange({
      ...settings,
      groups: [group, { ...group, controlNumber: "8" }],
    });
    expect(textOf(bytes)).toContain("~GS*QQQ*A*B*20301015*0830*7*Q*Q00100~");
    expect(validate(bytes, { schemas: [fictitious] })).toMatchObject({
      issues: [],
      groupCount: 2,
      transactionSetCount: 4,
      checkedCount: 4,
    });
    const without = schemaOf({});
    expect(() =>
      buildInterchange({
        ...settings,
        schemas: [without],
        groups: [{ ...group, transactionSets: [{ type: "Q1", controlNumber: "1", document: {} }] }],
      }),
    ).toThrow("the group has no type");
  });

  it("is written for tens of thousands of segments", () => {
    const line = Array.from({ length: 130_000 }, (_none, i) => ({
      QLN: { e1: i % 1000, e4: { c1: "ITEM" } },
    }));
    const bytes = build({ ...documentOf(ORDER), line });
    expect(validate(bytes, { schemas: [fictitious] }).issues).toEqual([]);
  });
});

/*
 * Any document that the schema has a place for, written and read again, is the same document: on random
 * structures, with values that need no normal form.
 */
it("is the same after being written and read, whatever the structure", () => {
  const value = fc.stringMatching(/^[A-Z0-9 .]{0,6}[A-Z0-9]$/);
  const TAGS = ["QA", "QB", "QC", "QD", "QE"];
  interface Plan {
    readonly structure: NodeDocument[];
    readonly document: Record<string, unknown>;
  }
  const segment = fc
    .record({ e1: value, e2: fc.option(value, { nil: undefined }) })
    .map(({ e1, e2 }) => (e2 === undefined ? { e1 } : { e1, e2 }));
  // Each tag is in one place of each object, so that no segment can be taken for another.
  const plan = (tags: readonly string[], depth: number): fc.Arbitrary<Plan> =>
    fc
      .tuple(
        ...tags.map((tag, i) =>
          fc.oneof(
            fc.record({
              node: fc.constant<NodeDocument>({ segment: tag, max: "unlimited" }),
              value: fc.array(segment, { minLength: 1, maxLength: 3 }),
              key: fc.constant(tag),
            }),
            fc.record({
              node: fc.constant<NodeDocument>({ segment: tag }),
              value: segment,
              key: fc.constant(tag),
            }),
            ...(depth === 0
              ? []
              : [
                  plan([`${tag}1`, `${tag}2`], depth - 1).chain((inside) =>
                    segment.map((first) => ({
                      node: {
                        loop: `loop${i}`,
                        max: "unlimited" as const,
                        structure: [{ segment: tag }, ...inside.structure],
                      } as NodeDocument,
                      value: [{ [tag]: first, ...inside.document }, { [tag]: first }] as unknown,
                      key: `loop${i}`,
                    })),
                  ),
                ]),
          ),
        ),
      )
      .map((nodes) => ({
        structure: nodes.map(({ node }) => node),
        document: Object.fromEntries(nodes.map(({ key, value: one }) => [key, one])),
      }));
  fc.assert(
    fc.property(plan(TAGS, 1), ({ structure, document }) => {
      const names = TAGS.flatMap((tag) => [tag, `${tag}1`, `${tag}2`]);
      const schema = schemaOf({
        segments: Object.fromEntries(
          names.map((tag) => [tag, { elements: [{ element: "any" }, { element: "any" }] }]),
        ),
        transactionSets: { Q1: { structure } },
      });
      const bytes = build(document, { schema, type: "Q1" });
      expect(validate(bytes, { schemas: [schema] }).issues).toEqual([]);
      const [set] = readTransactionSets(bytes);
      const {
        interchange: _i,
        group: _g,
        transactionSet: _t,
        ...again
      } = readDocument(set as TransactionSet, [schema]);
      expect(again).toEqual(document);
    }),
    { numRuns: 300, seed: 20261029 },
  );
});
