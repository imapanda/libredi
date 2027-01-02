import { describe, expect, it } from "vitest";
import { type ValidationReport, validate } from "./index.ts";
import { loadSchema } from "./load-schema.ts";
import type { X12Schema } from "./schema.ts";
import { fictitious, schemaOf } from "./testing/fictitious-schema.ts";
import { bytesOf, GS, interchange, isa } from "./testing/helpers.ts";
import { readSample, samples } from "./testing/samples.ts";

const check = (text: string, schema: X12Schema = fictitious): ValidationReport =>
  validate(bytesOf(text), { schemas: [schema] });

// biome-ignore lint/suspicious/noExplicitAny: a document that the test takes apart
type Loose = Record<string, any>;

/** An interchange with one transaction set, its counts right. */
const file = (body: readonly string[], type = "Q50"): string =>
  interchange([GS, `ST*${type}*0001`, ...body, `SE*${body.length + 2}*0001`, "GE*1*1"]);

const HEADER = "QHD*PO-0001*20301015";
const BUYER = "QPT*BUYER*SAMPLE RETAIL ONE";
const SELLER = "QPT*SELLER*SAMPLE SUPPLIES";
const LINE = "QLN*1*12*EACH*ITEM-100";
const ORDER = [HEADER, BUYER, SELLER, LINE, "QTL*1"];

/** What is wrong: the code, the index of the segment in the body, and the message. */
const wrong = (body: readonly string[], schema?: X12Schema): string[] =>
  check(file(body, schema === undefined ? "Q50" : "Q1"), schema).issues.map(
    ({ code, position, message }) => `${code} ${position.segment - 4}: ${message}`,
  );

describe("which schema a transaction set is checked against", () => {
  it("is the first that has its version and its type", () => {
    expect(check(file(ORDER)).issues).toEqual([]);
    const strict = schemaOf({ transactionSets: { Q50: { structure: [{ segment: "QA" }] } } });
    const both = validate(bytesOf(file(ORDER)), { schemas: [fictitious, strict] });
    expect(both.issues).toEqual([]);
    const other = validate(bytesOf(file(ORDER)), { schemas: [strict, fictitious] });
    expect(other.issues.every((issue) => issue.code === "UNKNOWN_SEGMENT")).toBe(true);
  });

  it("is none for another version or type, which is a warning", () => {
    for (const [text, found] of [
      [file(ORDER).replace("Q00100", "Q00200"), "Q50 in the version Q00200"],
      [file(ORDER, "Q51"), "Q51 in the version Q00100"],
      [file(ORDER, "toString"), "toString in the version Q00100"],
    ] as const) {
      const report = check(text);
      expect(report.issues).toMatchObject([
        { code: "TRANSACTION_SET_NOT_CHECKED", severity: "warning", found },
      ]);
      expect(report.valid).toBe(true);
    }
  });

  it("says nothing when no schema was given, and nothing twice when ST or GS is at fault", () => {
    expect(validate(bytesOf(file(ORDER, "Q51"))).issues).toEqual([]);
    expect(check(file(ORDER, "")).issues.map((issue) => issue.code)).toEqual([
      "MISSING_MANDATORY_ELEMENT",
    ]);
    expect(check(file(ORDER).replace("GS*QQQ", "GS*")).issues).toMatchObject([
      { code: "MISSING_MANDATORY_ELEMENT", position: { tag: "GS", element: 1 } },
    ]);
    const lost = interchange(["ST*Q50*0001", ...ORDER, "SE*7*0001", "GE*1*1"]);
    expect(check(lost).issues.map((issue) => issue.code)).toEqual(["MISSING_ENVELOPE_SEGMENT"]);
  });

  it("must be of the group it says", () => {
    const report = check(file(ORDER).replace("GS*QQQ", "GS*QF"));
    expect(report.issues).toMatchObject([
      {
        code: "WRONG_GROUP",
        layer: "envelope",
        expected: "QQQ",
        found: "QF",
        message: "The Q50 transaction set is in a group QF, and belongs in a group QQQ.",
      },
    ]);
  });
});

it("finds nothing wrong in the samples of the corpus that hold whole orders", () => {
  const whole = samples("valid").filter((name) =>
    /^(order-|several-|terminator|control)/.test(name),
  );
  expect(whole).toHaveLength(7);
  for (const name of whole) {
    const report = validate(readSample("valid", name), { schemas: [fictitious] });
    expect(report.issues, name).toEqual([]);
  }
});

describe("the structure", () => {
  it("misses what is required, at the segment found in its place", () => {
    expect(wrong([BUYER, LINE, "QTL*1"])).toEqual([
      "MISSING_MANDATORY_SEGMENT 0: The required QHD segment is missing before the QPT segment.",
    ]);
    expect(wrong([HEADER, BUYER, LINE])).toEqual([
      "MISSING_MANDATORY_SEGMENT 3: The required QTL segment is missing before the SE segment.",
    ]);
    expect(wrong([HEADER, LINE, "QTL*1"])).toEqual([
      "MISSING_MANDATORY_SEGMENT 1: The required QPT (loop buyer) segment is missing before the QLN segment.",
    ]);
    expect(wrong([])).toHaveLength(4);
  });

  it("misses nothing of a file that is cut, and the rest of a transaction set without SE", () => {
    const text = `${isa()}~${GS}~ST*Q50*0001~${HEADER}~${BUYER}~${LINE}~`;
    expect(check(text.slice(0, -1)).issues.map((issue) => issue.code)).toEqual([
      "UNEXPECTED_END_OF_FILE",
    ]);
    const report = check(text);
    expect(
      report.issues.map(({ code, expected, position }) => [code, expected, position.segment]),
    ).toEqual([
      ["MISSING_ENVELOPE_SEGMENT", "SE", 7],
      ["MISSING_MANDATORY_SEGMENT", "QTL", 7],
      ["MISSING_ENVELOPE_SEGMENT", "GE", 7],
      ["MISSING_ENVELOPE_SEGMENT", "IEA", 7],
    ]);
    expect(report.issues[1]?.message).toBe("The required QTL segment is missing at the end.");
  });

  it("counts within each occurrence of a loop", () => {
    const note = "QTX*NOTE";
    expect(wrong([HEADER, BUYER, LINE, note, note, note, LINE, note, note, note, "QTL*2"])).toEqual(
      [],
    );
    expect(wrong([HEADER, BUYER, LINE, note, note, note, note, LINE, "QTL*2"])).toEqual([
      "TOO_MANY_REPETITIONS 6: QTX occurs more often than allowed: 4 occurrences, and at most 3 occurrences.",
    ]);
  });

  it("says once that a segment or a loop comes too often", () => {
    const sellers = Array(7).fill(SELLER);
    expect(wrong([HEADER, BUYER, ...sellers, LINE, "QTL*1"])).toEqual([
      "TOO_MANY_REPETITIONS 7: QPT (loop party) occurs more often than allowed: 6 occurrences, and at most 5 occurrences.",
    ]);
  });

  it("names the innermost of the places that are full", () => {
    const structure = [{ loop: "pair", structure: [{ segment: "QA" }, { segment: "QA" }] }];
    const schema = schemaOf({ transactionSets: { Q1: { structure } } });
    expect(wrong(["QA", "QA"], schema)).toEqual([]);
    expect(wrong(["QA", "QA", "QA"], schema)).toEqual([
      "TOO_MANY_REPETITIONS 2: QA occurs more often than allowed: 2 occurrences, and at most 1 occurrence.",
    ]);
  });

  it("tells what could come when a segment is out of order", () => {
    expect(wrong([HEADER, BUYER, HEADER, LINE, "QTL*1"])).toEqual([
      "SEGMENT_OUT_OF_ORDER 2: The QHD segment is out of order: at this point the transaction set can go on with QTX, QPT (loop party) or QLN (loop line).",
    ]);
    expect(wrong([...ORDER, LINE])).toEqual([
      "SEGMENT_OUT_OF_ORDER 5: The QLN segment is out of order: nothing more can come at this point of the transaction set.",
    ]);
  });

  it("looks at the next 50 places only to tell what could come", () => {
    const elements = [{ element: "any" }];
    const places = Array.from({ length: 30 }, () => [{ segment: "QA" }, { segment: "QB" }]).flat();
    const schema = schemaOf({
      segments: { QA: { elements }, QB: { elements }, QC: { elements }, QD: { elements } },
      transactionSets: { Q1: { structure: [{ segment: "QD" }, ...places, { segment: "QC" }] } },
    });
    const [message] = wrong(["QA", "QD"], schema);
    expect(message).toMatch(/can go on with (QA or QB|QB or QA)\.$/);
    expect(wrong(["QA", "QC"], schema)).toEqual([]);
  });

  it("says which value is at fault when the segment could come with another", () => {
    const text = [HEADER, BUYER.replace("BUYER", "BUYR"), LINE, "QTL*1"];
    const schema = structuredClone(fictitious.document) as never as Loose;
    schema["transactionSets"].Q50.structure[3].structure[0].when = { element: 1, is: ["SELLER"] };
    const report = check(file(text), loadSchema(schema));
    expect(report.issues[0]).toMatchObject({
      code: "SEGMENT_OUT_OF_ORDER",
      position: { segment: 5, element: 1 },
      message:
        "The QPT segment has no place here with BUYR in QPT01: the places it could take ask for BUYER, SELLER.",
    });
  });

  it("does not check the values of a segment that has no place", () => {
    expect(
      wrong([HEADER, BUYER, LINE, "QTL*1", "QPT*NOBODY"]).map((one) => one.split(":")[0]),
    ).toEqual(["SEGMENT_OUT_OF_ORDER 4"]);
    expect(wrong([HEADER, BUYER, "QZZ*1", LINE, "QTL*1"])).toEqual([
      "UNKNOWN_SEGMENT 2: The QZZ segment is not part of this transaction set.",
    ]);
  });

  it("prefers a place with room, however far out, to one that is full", () => {
    // The third QB is the one at the end, and not one too many of the loop.
    const schema = schemaOf({
      segments: { QA: { elements: [{ element: "any" }] }, QB: { elements: [{ element: "any" }] } },
      transactionSets: {
        Q1: {
          structure: [
            { loop: "outer", max: 2, structure: [{ segment: "QA" }, { segment: "QB", max: 2 }] },
            { segment: "QB", required: true },
          ],
        },
      },
    });
    expect(wrong(["QA", "QB", "QB", "QB"], schema)).toEqual([]);
    expect(wrong(["QA", "QB", "QA", "QB", "QB", "QB"], schema)).toEqual([]);
    expect(wrong(["QA", "QB"], schema)).toEqual([
      "MISSING_MANDATORY_SEGMENT 2: The required QB segment is missing before the SE segment.",
    ]);
    expect(wrong(["QA", "QB", "QB", "QB", "QB"], schema)).toEqual([
      "TOO_MANY_REPETITIONS 4: QB occurs more often than allowed: 2 occurrences, and at most 1 occurrence.",
    ]);
  });

  it("tells levels that open with the same segment apart by a value", () => {
    const level = (is: string, ...inside: object[]): object => ({
      loop: is,
      max: "unlimited",
      structure: [{ segment: "QA", when: { element: 1, is: [is] } }, ...inside],
    });
    const schema = schemaOf({
      transactionSets: {
        Q1: { structure: [level("TRUCK", level("ORDER", { ...level("ITEM"), required: true }))] },
      } as never,
    });
    const levels = (...names: string[]): string[] => names.map((name) => `QA*${name}`);
    expect(
      wrong(
        levels("TRUCK", "ORDER", "ITEM", "ITEM", "ORDER", "ITEM", "TRUCK", "ORDER", "ITEM"),
        schema,
      ),
    ).toEqual([]);
    expect(wrong(levels("TRUCK", "ORDER", "ORDER", "ITEM"), schema)).toEqual([
      "MISSING_MANDATORY_SEGMENT 2: The required QA (loop ITEM) segment is missing before the QA segment.",
    ]);
    expect(wrong(levels("TRUCK", "ITEM"), schema)[0]).toMatch(/^SEGMENT_OUT_OF_ORDER 1/);
    expect(wrong(["QA"], schema)[0]).toMatch(/^SEGMENT_OUT_OF_ORDER 0/);
  });
});

describe("the elements", () => {
  const line = (text: string): string[] => wrong([HEADER, BUYER, text, "QTL*1"]);

  it("must be there when they are required, with more than spaces", () => {
    for (const text of ["QLN**12*EACH*ITEM", "QLN* *12*EACH*ITEM"]) {
      expect(line(text)).toEqual([
        "MISSING_MANDATORY_ELEMENT 2: Line number (QLN01) of the QLN segment is empty.",
      ]);
    }
    expect(line("QLN*1")).toEqual([
      "MISSING_MANDATORY_ELEMENT 2: Item (QLN04) of the QLN segment is empty.",
    ]);
    expect(line("QLN*1***:BLUE")).toEqual([
      "MISSING_MANDATORY_ELEMENT 2: Item number (component 1 of QLN04) of the QLN segment is empty.",
    ]);
  });

  it("are not called empty when their value is in a component that has no definition", () => {
    expect(line("QLN*:1*12*EACH*ITEM")).toEqual([
      "UNEXPECTED_COMPONENT 2: The QLN segment has 2 components in line number (QLN01), which is defined as a simple value.",
    ]);
    expect(line("QLN*1*12*EACH*:::X")).toEqual([
      "MISSING_MANDATORY_ELEMENT 2: Item number (component 1 of QLN04) of the QLN segment is empty.",
      "UNEXPECTED_COMPONENT 2: The QLN segment has 4 components in item (QLN04), which is defined as 3 components.",
    ]);
  });

  it.each([
    [
      "QLN*A*12*EACH*ITEM",
      "INVALID_DATA_TYPE",
      "A for line number (QLN01), but the value must be a whole number.",
    ],
    [
      "QLN*1.*12*EACH*ITEM",
      "INVALID_DATA_TYPE",
      "1. for line number (QLN01), but the value must be a whole number.",
    ],
    [
      "QLN*1*1,5*EACH*ITEM",
      "INVALID_DATA_TYPE",
      "1,5 for quantity (QLN02), but the value must be a number, with a point if need be.",
    ],
    [
      "QLN*1*.*EACH*ITEM",
      "INVALID_DATA_TYPE",
      ". for quantity (QLN02), but the value must be a number, with a point if need be.",
    ],
    [
      "QLN*1234567*12*EACH*ITEM",
      "VALUE_TOO_LONG",
      "7 digits in line number (QLN01), which allows 6 digits at most.",
    ],
    [
      "QLN*1*12*PIECE*ITEM",
      "UNKNOWN_CODE",
      "the code PIECE in unit (QLN03), which is not in its list.",
    ],
    [
      "QLN*1*12*each*ITEM",
      "UNKNOWN_CODE",
      "the code each in unit (QLN03), which is not in its list.",
    ],
    [
      "QLN*1*12*EACH*ITEM:A COLOUR TOO LONG",
      "VALUE_TOO_LONG",
      "17 characters in colour (component 2 of QLN04), which allows 10 characters at most.",
    ],
    [
      "QLN*1*12*EACH*ITEM:BLUE:L:X",
      "UNEXPECTED_COMPONENT",
      "4 components in item (QLN04), which is defined as 3 components.",
    ],
    [
      "QLN*1:2*12*EACH*ITEM",
      "UNEXPECTED_COMPONENT",
      "2 components in line number (QLN01), which is defined as a simple value.",
    ],
    [
      "QLN*1*12*EACH*ITEM*100*X",
      "UNEXPECTED_ELEMENT",
      "6 elements, and its definition has 5 elements.",
    ],
    [
      "QLN*1^2*12*EACH*ITEM",
      "ELEMENT_REPEATED_TOO_OFTEN",
      "line number (QLN01) 2 times, and it is allowed once.",
    ],
    [
      "QLN*1*12**ITEM",
      "ELEMENT_RULE_BROKEN",
      "QLN02 and QLN03 together, or none of them, and has QLN01, QLN02 and QLN04.",
    ],
    [
      "QLN*1*12*EACH*ITEM::L",
      "ELEMENT_RULE_BROKEN",
      "component 2 of QLN04 with component 3 of QLN04, and has component 1 of QLN04 and component 3 of QLN04.",
    ],
  ])("of %s: %s", (text, code, message) => {
    const [issue, ...others] = line(text);
    expect(others).toEqual([]);
    expect(issue).toMatch(new RegExp(`^${code} 2: The QLN segment (has|needs) `));
    expect(issue?.replace(/^.*?: The QLN segment (has|needs) /, "")).toBe(message);
  });

  it.each([
    "QLN*000001*-12.50*EACH*ITEM",
    "QLN*-123456*.5*CASE*ITEM",
    "QLN*1*12.*EACH*ITEM:BLUE:L",
    "QLN*1***ITEM:",
    "QLN*1***ITEM****",
    "QLN*1*-1234567.89*EACH*ITEM*-123456789",
    "QLN*1***ABCDEFGHIJKLMNOPQRST",
    "QLN*1***ÉÉÉÉÉÉÉÉÉÉÉÉÉÉÉÉÉÉÉÉ",
    "QLN*1***😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀",
  ])("of %s are right", (text) => {
    expect(line(text)).toEqual([]);
  });

  it.each([
    ["20301015", true],
    ["20240229", true],
    ["20000229", true],
    ["20230229", false],
    ["21000229", false],
    ["20301301", false],
    ["20300001", false],
    ["20300431", false],
    ["20300400", false],
    ["2030-4-1", false],
  ])("has %s as a date: %s", (date, right) => {
    const issues = wrong([`QHD*PO-0001*${date}`, BUYER, LINE, "QTL*1"]);
    expect(issues.length === 0).toBe(right);
  });

  it.each([
    ["0000", true],
    ["2359", true],
    ["235959", true],
    ["2359599", true],
    ["23595999", true],
    ["2400", false],
    ["2360", false],
    ["235960", false],
    ["23595", false],
    ["12:30", false],
  ])("has %s as a time: %s", (time, right) => {
    const issues = wrong([`${HEADER}*${time}`, BUYER, LINE, "QTL*1"]);
    expect(issues.length === 0).toBe(right);
  });

  it("are read in one pass, however long a wrong value is", () => {
    // A pattern that tries every way to cut the digits in two would take minutes here.
    const digits = "1".repeat(250_000);
    for (const value of [`${digits}x`, `-${digits}.${digits.slice(0, 9)}x`, digits]) {
      expect(line(`QLN*1*${value.slice(0, 250_000)}x*EACH*ITEM`)).toHaveLength(1);
      expect(line(`QLN*${value.slice(0, 250_000)}x*12*EACH*ITEM`)).toHaveLength(1);
    }
  });

  it("do not mind separators and spaces that separate nothing", () => {
    for (const text of [
      "QLN*1*12*EACH*ITEM^",
      "QLN*1*12*EACH*ITEM^^ ",
      "QLN*1*12*EACH*ITEM:::",
      "QLN*1*12*EACH*ITEM::: ",
      "QLN*1: *12*EACH*ITEM",
      "QLN*1*12*EACH*ITEM** *  ",
    ]) {
      expect(line(text), text).toEqual([]);
    }
    // A space that is not the one of ASCII is a character like any other.
    expect(line("QLN*1*12*EACH*\u00a0")).toEqual([]);
  });

  it("is repeated as often as it may be, and each repetition is checked", () => {
    const text = (notes: string): string[] => wrong([HEADER, BUYER, `QTX*${notes}`, LINE, "QTL*1"]);
    expect(text("A^B^C^D^E")).toEqual([]);
    expect(text("A^B^C^D^E^F")).toEqual([
      "ELEMENT_REPEATED_TOO_OFTEN 2: The QTX segment has note (QTX01) 6 times, and it is allowed 5 times.",
    ]);
    const long = "N".repeat(41);
    const report = check(file([HEADER, BUYER, `QTX*A^${long}^C^${long}`, LINE, "QTL*1"]));
    expect(report.issues.map((issue) => [issue.code, issue.position])).toMatchObject([
      ["VALUE_TOO_LONG", { element: 1, repetition: 2, component: null }],
      ["VALUE_TOO_LONG", { element: 1, repetition: 4, component: null }],
    ]);
  });

  it("obeys the rules between them", () => {
    const schema = (rule: object): X12Schema =>
      schemaOf({
        segments: { QA: { elements: Array(4).fill({ element: "any" }), rules: [rule as never] } },
      });
    const cases: [object, string[], string[]][] = [
      [{ allOrNone: [1, 3] }, ["QA", "QA**X", "QA*X**X"], ["QA*X", "QA***X"]],
      [{ atLeastOne: [1, 3] }, ["QA*X", "QA***X", "QA*X**X"], ["QA", "QA**X"]],
      [{ atMostOne: [1, 2, 3] }, ["QA", "QA*X", "QA***X"], ["QA*X*X", "QA**X*X"]],
      [{ ifPresent: 1, thenAll: [2, 3] }, ["QA", "QA**X", "QA*X*X*X"], ["QA*X", "QA*X*X"]],
      [{ ifPresent: 1, thenAtLeastOne: [2, 3] }, ["QA", "QA*X*X", "QA*X**X"], ["QA*X", "QA*X***X"]],
    ];
    for (const [rule, right, broken] of cases) {
      for (const text of right) {
        expect(wrong([text], schema(rule)), `${JSON.stringify(rule)} ${text}`).toEqual([]);
      }
      for (const text of broken) {
        expect(wrong([text], schema(rule)), `${JSON.stringify(rule)} ${text}`).toMatchObject([
          expect.stringMatching(/^ELEMENT_RULE_BROKEN 0: /),
        ]);
      }
    }
  });
});

it("reads a large transaction set a segment at a time, and finds the last of its faults", () => {
  const lines = Array.from({ length: 50_000 }, (_none, i) => `QLN*${i + 1}*1*EACH*ITEM-${i}`);
  const report = check(file([HEADER, BUYER, ...lines, "QTL*MANY"]));
  expect(report.issues).toMatchObject([
    { code: "INVALID_DATA_TYPE", position: { segment: 50_006 } },
  ]);
});
