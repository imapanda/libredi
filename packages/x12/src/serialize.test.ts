import { describe, expect, it } from "vitest";
import {
  type InterchangeData,
  readInterchanges,
  type SegmentData,
  serializeData,
  type X12WriteError,
} from "./index.ts";
import { bytesOf, GS, interchange, isa, textOf, thrown } from "./testing/helpers.ts";

const ISA: SegmentData = {
  tag: "ISA",
  elements: [
    "Q0",
    "",
    "Q0",
    "",
    "QA",
    "SAMPLEBUYER",
    "QB",
    "SAMPLESELLER",
    "301015",
    "0830",
    "",
    "00000",
    "1",
    "Q",
    "Q",
    "",
  ],
};
const data = (segments: SegmentData[], more: Partial<InterchangeData> = {}): InterchangeData => ({
  segments: [ISA, ...segments],
  ...more,
});
const write = (input: InterchangeData, options = {}): string =>
  textOf(serializeData(input, options));
const refused = (input: InterchangeData, options = {}): X12WriteError =>
  thrown(() => serializeData(input, options));
const withIsa = (element: number, value: string | string[]): InterchangeData => ({
  segments: [{ tag: "ISA", elements: (ISA.elements ?? []).with(element - 1, value) }],
});

describe("serializeData", () => {
  it("fills ISA to its widths, and writes the delimiters in it", () => {
    expect(write(data([]))).toBe(`${isa()}~`);
  });

  it("writes elements, composites and repetitions, and every empty one", () => {
    const segment: SegmentData = {
      tag: "QLN",
      elements: [
        "1",
        "",
        [],
        ["A", "", "C"],
        { repetitions: [["X"], [], ["Y", "Z"]] },
        bytesOf("RAW"),
        "",
      ],
    };
    expect(write(data([segment, { tag: "QT" }])).slice(106)).toBe("QLN*1***A::C*X^^Y:Z*RAW*~QT~");
  });

  it("uses the delimiters, the line break and the byte order mark it is given", () => {
    const delimiters = { element: 0x7c, component: 0x3e, repetition: null, terminator: 0x27 };
    const text = write(
      data([{ tag: "QLN", elements: [["A", "B"]] }], { delimiters, lineBreak: "\r\n", bom: true }),
    );
    expect(text).toBe(`﻿${isa({ element: "|", repetition: " ", component: ">" })}'\r\nQLN|A>B'\r\n`);
  });

  it("keeps the letter of ISA11 when there is no repetition separator", () => {
    const delimiters = { element: 0x2a, component: 0x3a, repetition: null, terminator: 0x7e };
    expect(write({ ...withIsa(11, "Q"), delimiters })).toBe(`${isa({ repetition: "Q" })}~`);
    const error = refused({ ...withIsa(11, "^"), delimiters });
    expect(error).toMatchObject({ code: "INVALID_DELIMITERS", position: { element: 11 } });
  });

  it("writes ISO 8859-1 when told to", () => {
    const input = data([{ tag: "QPT", elements: ["CAFÉ"] }], { encoding: "iso-8859-1" });
    expect(Buffer.from(serializeData(input)).toString("latin1").slice(106)).toBe("QPT*CAFÉ~");
  });

  it.each([
    ["no segment at all", { segments: [] }, "MISSING_ISA", 0],
    ["a fragment without ISA", { segments: [{ tag: "GS" }] }, "MISSING_ISA", 0],
    ["a second ISA", data([ISA]), "INVALID_TAG", 2],
    [
      "a segment after IEA",
      data([{ tag: "IEA", elements: ["0", "1"] }, { tag: "QLN" }]),
      "INVALID_TAG",
      3,
    ],
    ["a tag of four characters", data([{ tag: "QLNX" }]), "INVALID_TAG", 2],
    ["a tag in small letters", data([{ tag: "qln" }]), "INVALID_TAG", 2],
    ["a tag that starts with a digit", data([{ tag: "1QL" }]), "INVALID_TAG", 2],
    ["a line break of something else", data([], { lineBreak: " \n" }), "INVALID_LINE_BREAK", 0],
    [
      "a repetition without a separator",
      data([{ tag: "QTX", elements: [{ repetitions: [["A"], ["B"]] }] }], {
        delimiters: { element: 0x2a, component: 0x3a, repetition: null, terminator: 0x7e },
      }),
      "REPETITION_NOT_ALLOWED",
      2,
    ],
    [
      "an ISA of 15 elements",
      { segments: [{ tag: "ISA", elements: (ISA.elements ?? []).slice(1) }] },
      "INVALID_ISA",
      1,
    ],
    ["a composite in ISA", withIsa(6, ["A", "B"]), "INVALID_ISA", 1],
    ["a value too long for ISA", withIsa(6, "A".repeat(16)), "VALUE_TOO_LONG", 1],
    ["a control number too long", withIsa(13, "1234567890"), "VALUE_TOO_LONG", 1],
  ] as [string, InterchangeData, string, number][])("refuses %s", (_what, input, code, segment) => {
    expect(refused(input)).toMatchObject({ code, position: { segment } });
  });

  it.each(["A*B", "A~B", "A^B", "A:B"])("refuses %j, which holds a delimiter", (value) => {
    const error = refused(data([{ tag: "QTX", elements: ["", ["A", value]] }]));
    expect(error).toMatchObject({
      code: "DELIMITER_IN_VALUE",
      position: { segment: 2, tag: "QTX", element: 2, component: 2 },
    });
    expect(error.message).toContain("no escape character");
    // With other delimiters the same value is only text.
    const delimiters = { element: 0x1d, component: 0x1f, repetition: 0x1e, terminator: 0x1c };
    expect(write(data([{ tag: "QTX", elements: [value] }], { delimiters }))).toContain(value);
    expect(refused(withIsa(6, value)).code).toBe("DELIMITER_IN_VALUE");
  });

  it.each([
    ["the same character twice", { component: 0x2a }],
    ["a letter", { element: 0x41 }],
    ["a space", { repetition: 0x20 }],
    ["a line break between elements", { element: 0x0a }],
    ["a byte outside ASCII", { terminator: 0x85 }],
    ["something that is not a byte", { terminator: 126.5 }],
  ])("refuses delimiters with %s", (_what, change) => {
    const delimiters = { element: 0x2a, component: 0x3a, repetition: 0x5e, terminator: 0x7e };
    expect(refused(data([], { delimiters: { ...delimiters, ...change } })).code).toBe(
      "INVALID_DELIMITERS",
    );
  });

  it("refuses control characters and what the encoding cannot hold", () => {
    const text = (value: string | Uint8Array, more = {}): InterchangeData =>
      data([{ tag: "QTX", elements: [value] }], more);
    for (const input of [
      text("A\nB"),
      text("A\x00"),
      text("\uD800"),
      text("\uDC00A"),
      text("€", { encoding: "iso-8859-1" }),
      text(Uint8Array.of(0xe9)),
    ]) {
      expect(refused(input)).toMatchObject({ code: "INVALID_CHARACTER", position: { element: 1 } });
    }
    expect(write(text("A\nB"), { checkCharacters: false })).toContain("QTX*A\nB~");
    expect(refused(withIsa(6, "A\nB"), { checkCharacters: false }).code).toBe("INVALID_CHARACTER");
  });

  it.each([
    ["a number", 5],
    ["a number in a composite", [5, "x"]],
    ["nothing", null],
    ["an object", { value: "x" }],
    ["repetitions that are not lists", { repetitions: ["AB"] }],
    ["a list in a composite", [["A"]]],
    ["other numbers than bytes", new Float64Array([42.9])],
    ["wide characters", [new Uint16Array([0x012a])]],
  ])("refuses %s in the place of a value, and does not write it as nothing", (_what, value) => {
    const error = refused(data([{ tag: "QTX", elements: ["A", value as never] }]), {
      checkCharacters: false,
    });
    expect(error).toMatchObject({ code: "INVALID_VALUE", position: { segment: 2, element: 2 } });
    expect(refused(withIsa(6, value as never)).code).toBe("INVALID_VALUE");
  });

  it("refuses a tag that only looks like a text", () => {
    const tag = { toString: () => "QTX" } as unknown as string;
    expect(refused(data([{ tag }])).code).toBe("INVALID_TAG");
  });

  it("stops at maxBytes, before it writes past it", () => {
    const input = data([{ tag: "QTX", elements: ["A".repeat(94)] }]);
    expect(write(input, { maxBytes: 205 })).toHaveLength(205);
    expect(refused(input, { maxBytes: 204 }).code).toBe("OUTPUT_TOO_LARGE");
    expect(() => serializeData(input, { maxBytes: 0 })).toThrow(RangeError);
    expect(() => serializeData({ ...input, encoding: "ascii" as "utf-8" })).toThrow(RangeError);
  });
});

describe("readInterchanges", () => {
  it("gives data that can be edited and written again", () => {
    const text = interchange([GS, "ST*Q50*0001", "QHD*PO-0001", "SE*3*0001", "GE*1*1"]);
    const [read] = readInterchanges(bytesOf(text)) as [InterchangeData];
    const segments = read.segments.map((segment) =>
      segment.tag === "QHD" ? { ...segment, elements: ["PO-0002"] } : segment,
    );
    expect(write({ ...read, segments })).toBe(text.replace("PO-0001", "PO-0002"));
  });

  it("follows a change of the delimiters, in ISA too", () => {
    const [read] = readInterchanges(bytesOf(interchange([GS, "GE*0*1"]))) as [InterchangeData];
    const delimiters = { element: 0x7c, component: 0x3e, repetition: 0x21, terminator: 0x27 };
    const text = write({ ...read, delimiters });
    expect(text.slice(0, 106)).toBe(`${isa({ element: "|", repetition: "!", component: ">" })}'`);
  });

  it("does not give text that would be written as other bytes", () => {
    const bytes = bytesOf(interchange(["TA1*OK*A:ZO\u00c9"], 0), "latin1");
    expect(thrown(() => readInterchanges(bytes))).toMatchObject({
      code: "NOT_TEXT",
      segment: 2,
      tag: "TA1",
      element: 2,
      offset: 106 + "TA1*OK*A:ZO".length,
    });
    expect(readInterchanges(bytes, { encoding: "iso-8859-1" })).toHaveLength(1);
    // U+FFFD itself is text, and a control character is too.
    const odd = bytesOf(interchange(["TA1*\uFFFD\u0085\x07"], 0));
    const [read] = readInterchanges(odd) as [InterchangeData];
    expect(serializeData(read, { checkCharacters: false })).toEqual(odd);
  });

  it("keeps bytes that are not text when asked for bytes", () => {
    const bytes = bytesOf(interchange(["TA1*CAFÉ"], 0), "latin1");
    const [read] = readInterchanges(bytes, { values: "bytes" }) as [InterchangeData];
    expect(serializeData(read, { checkCharacters: false })).toEqual(bytes);
    expect(refused(read).code).toBe("INVALID_CHARACTER");
  });

  it("keeps the byte order mark on the first interchange only", () => {
    const one = interchange([], 0);
    const read = readInterchanges(bytesOf(`﻿${one}${one}`));
    expect(read.map((data) => data.bom)).toEqual([true, false]);
  });

  it("stops on a file with more values than maxValues", () => {
    const text = interchange([`QTX${"*".repeat(50)}`], 0);
    // ISA counts 19 (its tag, 16 elements and the two separators it holds), QTX 51, IEA 3.
    expect(readInterchanges(bytesOf(text), { maxValues: 73 })).toHaveLength(1);
    expect(thrown(() => readInterchanges(bytesOf(text), { maxValues: 69 }))).toMatchObject({
      code: "TOO_MANY_VALUES",
      segment: 2,
      tag: "QTX",
    });
    expect(() => readInterchanges(bytesOf(text), { maxValues: 0 })).toThrow(RangeError);
  });
});
