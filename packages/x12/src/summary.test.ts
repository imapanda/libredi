import { describe, expect, it } from "vitest";
import { type InterchangeSummary, validate } from "./index.ts";
import { fictitious, schemaOf } from "./testing/fictitious-schema.ts";
import { bytesOf, GS, interchange } from "./testing/helpers.ts";

const summaries = (text: string, schema = fictitious): readonly InterchangeSummary[] =>
  validate(bytesOf(text), { schemas: [schema], summary: true }).interchanges;
const only = (text: string, schema = fictitious): InterchangeSummary => {
  const [one, ...others] = summaries(text, schema);
  expect(others).toEqual([]);
  return one as InterchangeSummary;
};

const ORDER = [
  "QHD*PO-0001*20301015",
  "QPT*BUYER*SAMPLE RETAIL ONE",
  "QLN*1*12*EACH*ITEM-100",
  "QTL*1",
];
const SET = ["ST*Q50*0001", ...ORDER, "SE*6*0001"];

it("is kept only when it is asked for", () => {
  expect(validate(bytesOf(interchange([GS, ...SET, "GE*1*1"]))).interchanges).toEqual([]);
});

describe("an error is told of what it is about", () => {
  it("and of nothing else when it is inside a transaction set", () => {
    const schema = schemaOf({
      segments: { QA: { elements: [{ element: "any" }] }, QB: { elements: [{ element: "any" }] } },
      transactionSets: {
        Q1: {
          structure: [
            { loop: "pair", structure: [{ segment: "QA" }, { segment: "QB", required: true }] },
          ],
        },
      },
    });
    const one = only(interchange([GS, "ST*Q1*0001", "QA*1", "SE*3*0001", "GE*1*1"]), schema);
    expect(one).toMatchObject({ errorCount: 0, errors: [], truncated: false });
    expect(one.groups).toMatchObject([{ errorCount: 0, errors: [], opened: true }]);
    expect(one.groups[0]?.transactionSets).toMatchObject([
      { errorCount: 1, errors: [], detailCount: 1 },
    ]);
    // A segment that is missing is named with the loop it is missing from.
    expect(one.groups[0]?.transactionSets[0]?.details).toMatchObject([
      { code: "MISSING_MANDATORY_SEGMENT", level: "segment", tag: "QB", position: 3, loop: "pair" },
    ]);
  });

  it("and with the loop that comes too often, for the segment that opens it", () => {
    const body = [
      ...ORDER.slice(0, 2),
      ...Array<string>(6).fill("QPT*SELLER*A"),
      ...ORDER.slice(2),
    ];
    const one = only(interchange([GS, "ST*Q50*0001", ...body, "SE*12*0001", "GE*1*1"]));
    expect(one.groups[0]?.transactionSets[0]?.details).toMatchObject([
      { code: "TOO_MANY_REPETITIONS", tag: "QPT", position: 9, loop: "party" },
    ]);
  });

  it("of a transaction set in a group of another kind, of the transaction set", () => {
    const one = only(interchange([GS.replace("QQQ", "QXX"), ...SET, "GE*1*1"]));
    expect(one.groups).toMatchObject([
      { errorCount: 0, transactionSets: [{ errorCount: 1, errors: ["WRONG_GROUP"] }] },
    ]);
  });

  it("when an envelope segment is missing, of the one that it would have closed", () => {
    const noSe = only(interchange([GS, ...SET, "ST*Q50*0002", ...ORDER, "GE*2*1"]));
    expect(noSe.groups[0]).toMatchObject({ errorCount: 0, errors: [] });
    expect(noSe.groups[0]?.transactionSets).toMatchObject([
      { errorCount: 0 },
      { errorCount: 1, errors: ["MISSING_ENVELOPE_SEGMENT"] },
    ]);
    const noGe = only(interchange([GS, ...SET]));
    expect(noGe).toMatchObject({ errorCount: 0, errors: [] });
    expect(noGe.groups).toMatchObject([{ errorCount: 1, errors: ["MISSING_ENVELOPE_SEGMENT"] }]);
  });

  it("when the reader stops, of the interchange it stopped in, and not of the one before", () => {
    const good = interchange([GS, ...SET, "GE*1*1"]);
    expect(summaries(`${good}X`)).toMatchObject([{ errorCount: 0, errors: [] }]);
    expect(summaries(good.slice(0, -1))).toMatchObject([
      { errorCount: 1, errors: ["UNEXPECTED_END_OF_FILE"] },
    ]);
  });

  it("each code once, and every error counted", () => {
    const one = only(interchange([GS, "ST**", ...ORDER, "SE*6*", "GE*1*1"]));
    const [set] = one.groups[0]?.transactionSets ?? [];
    expect(set?.errorCount).toBeGreaterThan(1);
    expect(set?.errors).toEqual(["MISSING_MANDATORY_ELEMENT"]);
  });
});

describe("the memory it takes", () => {
  it("does not follow what the envelope says: 80 characters of a value are kept, and more is an error", () => {
    const text = (sender: string, number: string, convention: string): string =>
      interchange([
        GS.replace("BUYERAPP", sender),
        `ST*Q50*${number}*${convention}`,
        ...ORDER,
        `SE*6*${number}`,
        "GE*1*1",
      ]);
    const most = "B".repeat(80);
    expect(validate(bytesOf(text(most, most, most))).issues).toEqual([]);
    const report = validate(bytesOf(text(`${most}B`, `${most}B`, `${most}B`)), { summary: true });
    expect(
      report.issues.map(({ code, position }) => [code, position.tag, position.element]),
    ).toEqual([
      ["VALUE_TOO_LONG", "GS", 2],
      ["VALUE_TOO_LONG", "ST", 2],
      ["VALUE_TOO_LONG", "ST", 3],
      ["VALUE_TOO_LONG", "SE", 2],
    ]);
    expect(report.issues[0]?.message).toBe(
      "The GS segment has 81 characters in the sending application (GS02), which allows 80 characters at most.",
    );
    const [group] = report.interchanges[0]?.groups ?? [];
    expect(group).toMatchObject({ sender: most, errors: ["VALUE_TOO_LONG"] });
    expect(group?.transactionSets[0]).toMatchObject({ controlNumber: most, convention: most });
  });

  it("does not follow the length of a value, and cuts none in the middle of a character", () => {
    const sender = `${"B".repeat(79)}😀😀`;
    const text = interchange([GS.replace("BUYERAPP", sender), ...SET, "GE*1*1"]);
    expect(only(text).groups[0]?.sender).toBe("B".repeat(79));
    const wide = "漢".repeat(200);
    expect(only(text.replace(sender, wide)).groups[0]?.sender).toBe("漢".repeat(80));
  });

  it("does not follow the errors: the first 100 of a transaction set, 100,000 of a file", () => {
    const wrong = [GS, "ST*Q50*1", ...Array<string>(150).fill("QZ*1"), "SE*152*1"];
    const [set] = only(interchange([...wrong, "GE*1*1"])).groups[0]?.transactionSets ?? [];
    expect(set?.details).toHaveLength(100);
    // ... and the four segments that an order must have.
    expect(set).toMatchObject({ errorCount: 154, detailCount: 154 });

    const sets = Array.from({ length: 1_010 }, (_none, i) => [
      `ST*Q50*${i + 1}`,
      ...Array<string>(100).fill("QZ*1"),
      `SE*102*${i + 1}`,
    ]).flat();
    const all = only(interchange([GS, ...sets, "GE*1010*1"])).groups[0]?.transactionSets ?? [];
    expect(all.reduce((sum, { details }) => sum + details.length, 0)).toBe(100_000);
    expect(all.at(-1)).toMatchObject({ errorCount: 104, details: [] });
  });
});
