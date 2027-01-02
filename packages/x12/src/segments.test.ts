import { describe, expect, it } from "vitest";
import { readSegments, type Segment, type X12ReadError } from "./index.ts";
import { bytesOf, GS, interchange, isa, thrown } from "./testing/helpers.ts";

const read = (text: string, options = {}): Segment[] => [...readSegments(bytesOf(text), options)];
const failure = (text: string, options = {}): X12ReadError => thrown(() => read(text, options));

describe("the ISA segment", () => {
  it("declares the delimiters, in its own positions", () => {
    const [segment] = read(`${isa({ element: "|", repetition: "!", component: ">" })}'`);
    expect(segment?.interchange.delimiters).toEqual({
      element: 0x7c,
      component: 0x3e,
      repetition: 0x21,
      terminator: 0x27,
    });
    expect(segment?.end).toBe(106);
  });

  it.each(["Q", "7", " ", "q"])("has no repetition separator when ISA11 is %j", (repetition) => {
    const [segment] = read(`${isa({ repetition })}~`);
    expect(segment?.interchange.delimiters.repetition).toBeNull();
    expect(segment?.elements[10]?.text()).toBe(repetition);
  });

  it("is never cut into components, not even where it holds the separators", () => {
    const [segment] = read(`${isa()}~`);
    expect(segment?.elementCount).toBe(16);
    expect(segment?.text(11)).toBe("^");
    expect(segment?.text(16)).toBe(":");
    expect(segment?.elements.every((element) => element.components.length === 1)).toBe(true);
  });

  it("gives its values without the spaces that fill them", () => {
    const [segment] = read(`${isa()}~`);
    expect(segment?.interchange.header).toEqual({
      senderQualifier: "QA",
      sender: "SAMPLEBUYER",
      receiverQualifier: "QB",
      receiver: "SAMPLESELLER",
      date: "301015",
      time: "0830",
      repetition: "^",
      version: "00000",
      controlNumber: "000000001",
      acknowledgementRequest: "Q",
      usage: "Q",
    });
  });

  it.each([
    ["a letter", "A", "punctuation mark"],
    ["a digit", "7", "punctuation mark"],
    ["a space", " ", "punctuation mark"],
    ["a line feed", "\n", "line break can only end a segment"],
  ])("cannot use %s as element separator", (_what, element, reason) => {
    const error = failure(`${isa({ element })}~`);
    expect(error).toMatchObject({ code: "INVALID_ISA", offset: 3, segment: 1, tag: "ISA" });
    expect(error.message).toContain(reason);
  });

  it.each([
    ["component and repetition", isa({ repetition: ":" }), "~", 82, 11],
    ["component and terminator", isa(), ":", 105, null],
    ["element and terminator", isa(), "*", 105, null],
  ])("cannot use one character as %s", (_what, header, terminator, offset, element) => {
    const error = failure(`${header}${terminator}`);
    expect(error).toMatchObject({ code: "INVALID_ISA", offset, element });
    expect(error.message).toContain("are both");
  });

  it("says which element is too short, and which too long", () => {
    const short = failure(`${isa().replace("SAMPLEBUYER    ", "SAMPLEBUYER")}~`);
    expect(short).toMatchObject({ code: "INVALID_ISA", element: 6, offset: 46 });
    expect(short.detail).toContain("ISA06 (the sender) has 11 characters, and always takes 15");
    const long = failure(`${isa().replace("SAMPLEBUYER    ", "SAMPLEBUYER     ")}~`);
    expect(long).toMatchObject({ code: "INVALID_ISA", element: 6, offset: 50 });
    expect(long.detail).toContain('" " follows them instead of the element separator "*"');
  });

  it.each([
    ["~", "segment terminator"],
    [":", "component separator"],
    ["^", "repetition separator"],
  ])("is refused when a value holds %s, where another reader would cut it", (byte, name) => {
    const error = failure(
      `${isa().replace("SAMPLEBUYER    ", `QA${byte}IEA${byte}GE${byte}XX   `)}~`,
    );
    expect(error).toMatchObject({ code: "INVALID_ISA", element: 6, offset: 37 });
    expect(error.detail).toContain(`ISA06 (the sender) holds "${byte}", which is the ${name}`);
    // The same characters are only text when they are not the delimiters.
    const other = isa({ element: "|", repetition: "Q", component: ">" });
    expect(read(`${other.replace("SAMPLEBUYER    ", `QA${byte}IEA         `)}'`)).toHaveLength(1);
  });

  it("is refused when a tool has wrapped the file at 80 columns", () => {
    const text = interchange([GS, "GE*0*1"]);
    const error = failure(`${text.slice(0, 80)}\r\n${text.slice(80)}`);
    expect(error).toMatchObject({ code: "INVALID_ISA", offset: 80, line: 1, column: 81 });
    expect(error.detail).toContain("line break inside ISA10 (the time)");
  });

  it("ends too early at any of its characters, never anything else", () => {
    const text = `${isa()}~`;
    for (let length = 1; length < text.length; length++) {
      expect(failure(text.slice(0, length))).toMatchObject({
        code: "UNEXPECTED_END_OF_FILE",
        offset: length,
        segment: 1,
      });
    }
  });
});

describe("where an interchange starts and ends", () => {
  it.each([
    ["an empty file", ""],
    ["a file of line breaks", "\r\n\r\n"],
    ["another format", "UNB+UNOC:3"],
    ["a space in front", ` ${interchange([])}`],
  ])("stops on %s", (_what, text) => {
    expect(failure(text)).toMatchObject({ code: "MISSING_ISA", segment: 1, tag: null });
  });

  it("skips a byte order mark and line breaks in front", () => {
    const bytes = bytesOf(`﻿\r\n${interchange([])}`);
    expect([...readSegments(bytes)].map((segment) => segment.tag)).toEqual(["ISA", "IEA"]);
  });

  it("skips padding after the last segment, and only there", () => {
    const padding = " \t\0\x1a\r\n";
    expect(read(`${interchange([], 0)}${padding}`)).toHaveLength(2);
    // The padding is not at fault: what comes after it is.
    const error = failure(`${interchange([], 0)}${padding}X`);
    expect(error).toMatchObject({
      code: "MISSING_ISA",
      interchange: 1,
      offset: interchange([], 0).length + padding.length,
    });
    expect(error.detail).toContain('goes on with "X"');
    // Before a good interchange it is the padding that is at fault, and not the ISA.
    const between = failure(`${interchange([], 0)}\r\n\0${interchange([], 0)}`);
    expect(between).toMatchObject({
      code: "MISSING_ISA",
      interchange: 1,
      offset: interchange([], 0).length + 2,
    });
    expect(between.detail).toContain("goes on with byte 0x00, where only line breaks");
    expect(read(`${isa()}~${GS}~${padding}`)).toHaveLength(2);
    expect(failure(`${isa()}~ GS~`)).toMatchObject({ code: "INVALID_SEGMENT_TAG", segment: 2 });
  });

  it("gives each interchange its own delimiters, numbers and index", () => {
    const second = `${isa({ element: "|", component: ">", control: "000000002" })}'IEA|0|000000002'`;
    const segments = read(`${interchange([GS, "GE*0*1"])}\n${second}`);
    expect(segments.map((s) => [s.interchange.index, s.number, s.tag])).toEqual([
      [0, 1, "ISA"],
      [0, 2, "GS"],
      [0, 3, "GE"],
      [0, 4, "IEA"],
      [1, 1, "ISA"],
      [1, 2, "IEA"],
    ]);
    expect(segments[5]?.text(2)).toBe("000000002");
  });

  it("starts another interchange at an ISA even without the IEA of the one before", () => {
    const text = `${isa()}~${GS}~${isa({ element: "|" })}'IEA|0|000000001'`;
    expect(read(text).map((s) => [s.interchange.index, s.tag])).toEqual([
      [0, "ISA"],
      [0, "GS"],
      [1, "ISA"],
      [1, "IEA"],
    ]);
  });

  it("takes ISA followed by a letter for a tag that is not valid", () => {
    expect(failure(`${isa()}~ISAX*1~`)).toMatchObject({
      code: "INVALID_SEGMENT_TAG",
      offset: 109,
      segment: 2,
    });
  });
});

describe("segments", () => {
  const one = (text: string, options = {}): Segment =>
    read(`${isa()}~${text}~`, options)[1] as Segment;

  it("has its elements, repetitions and components, with their bytes", () => {
    const segment = one("QLN*A:B*C^D:E**F*");
    expect(segment.elements.map((e) => e.repetitions.map((r) => r.map((c) => c.text())))).toEqual([
      [["A", "B"]],
      [["C"], ["D", "E"]],
      [[]],
      [["F"]],
      [[]],
    ]);
    expect(segment.elements.map((e) => e.components.map((c) => c.text()))).toEqual([
      ["A", "B"],
      ["C"],
      [],
      ["F"],
      [],
    ]);
    expect(segment.elements.map((e) => [e.number, e.start - segment.start, e.text()])).toEqual([
      [1, 4, "A:B"],
      [2, 8, "C^D:E"],
      [3, 14, ""],
      [4, 15, "F"],
      [5, 17, ""],
    ]);
    expect(Buffer.from(segment.elements[0]?.components[1]?.bytes() ?? []).toString()).toBe("B");
  });

  it("answers for what is not there", () => {
    const segment = one("QLN*A:*");
    expect(segment.text(1, 2)).toBe("");
    expect(segment.text(1, 3)).toBeUndefined();
    expect(segment.text(2)).toBeUndefined();
    expect(segment.element(2)?.empty).toBe(true);
    for (const n of [0, 3, -1, 1.5, Number.NaN]) {
      expect(segment.element(n)).toBeUndefined();
    }
  });

  it.each(["QL", "QLN", "Q1", "Q12"])("has the tag %s, with elements or without", (tag) => {
    expect(one(tag)).toMatchObject({ tag, elementCount: 0 });
    expect(one(`${tag}*1`)).toMatchObject({ tag, elementCount: 1 });
  });

  it.each([
    ["Q*1", 1],
    ["1QL*1", 0],
    ["qln*1", 0],
    ["QLNX*1", 3],
    ["*1", 0],
    ["", 0],
    ["QLN:1", 3],
    [" QLN*1", 0],
  ])("does not take %j for a segment", (text, at) => {
    expect(() => one(text)).toThrow(
      expect.objectContaining({ code: "INVALID_SEGMENT_TAG", offset: 106 + at, segment: 2 }),
    );
  });

  it("decodes values with the encoding it is given", () => {
    const bytes = bytesOf(`${isa()}~QPT*ZOÉ~`, "latin1");
    const text = (encoding: "utf-8" | "iso-8859-1"): string | undefined =>
      [...readSegments(bytes, { encoding })][1]?.text(1);
    expect(text("iso-8859-1")).toBe("ZOÉ");
    expect(text("utf-8")).toBe("ZO�");
  });

  it("locates a byte on its line, across blocks of the index", () => {
    const body = Array.from({ length: 20_000 }, (_none, i) => `QTX*NOTE ${i}~`).join("\r\n");
    const segments = read(`${isa()}~\r\n${body}\r\n`);
    for (const at of [1, 2, 9_999, 20_000]) {
      const segment = segments[at] as Segment;
      expect(segment.interchange.locate(segment.start + 4)).toEqual({ line: at + 1, column: 5 });
    }
    // In any order: a lookup that goes on from the last one gives the same as a fresh one.
    for (const at of [20_000, 3, 15_000, 15_001, 14_999, 15_001]) {
      const segment = segments[at] as Segment;
      expect(segment.interchange.locate(segment.start + 9)).toEqual({ line: at + 1, column: 10 });
    }
    expect(() => segments[0]?.interchange.locate(-1)).toThrow(RangeError);
  });

  it("ends with a line feed or a carriage return when ISA says so", () => {
    const lf = read(`${isa()}\n${GS}\n\nIEA*1*000000001\n`);
    expect(lf.map((s) => s.tag)).toEqual(["ISA", "GS", "IEA"]);
    const cr = read(`${isa()}\r\n${GS}\r\nIEA*1*000000001\r\n`);
    expect(cr.map((s) => s.tag)).toEqual(["ISA", "GS", "IEA"]);
    expect(cr[0]?.interchange.delimiters.terminator).toBe(0x0d);
  });
});

describe("limits", () => {
  it("stops on a segment longer than maxSegmentBytes, and not on one of just that length", () => {
    const segment = (length: number): string => `QTX*${"A".repeat(length - 5)}~`;
    const text = (length: number): string => `${isa()}~${segment(length)}${GS}~`;
    expect(read(text(200), { maxSegmentBytes: 200 })).toHaveLength(3);
    const error = failure(text(201), { maxSegmentBytes: 200 });
    expect(error).toMatchObject({ code: "SEGMENT_TOO_LARGE", offset: 106, segment: 2, tag: "QTX" });
    expect(error.detail).toContain('the segments end with "~"');
  });

  it("calls a last segment that is cut a cut file, up to the limit", () => {
    const options = { maxSegmentBytes: 200 };
    expect(failure(`${isa()}~QTX*${"A".repeat(196)}`, options).code).toBe("UNEXPECTED_END_OF_FILE");
    expect(failure(`${isa()}~QTX*${"A".repeat(197)}`, options).code).toBe("SEGMENT_TOO_LARGE");
  });

  it("refuses options and inputs that are not valid, when it is called", () => {
    const bytes = bytesOf(interchange([]));
    expect(() => readSegments(bytes, { maxSegmentBytes: 105 })).toThrow(RangeError);
    expect(() => readSegments(bytes, { maxSegmentBytes: 1.5 })).toThrow(RangeError);
    expect(() => readSegments(bytes, { encoding: "ascii" as "utf-8" })).toThrow(RangeError);
    expect(() => readSegments("ISA" as unknown as Uint8Array)).toThrow(TypeError);
    expect(() => readSegments(new ArrayBuffer(3) as unknown as Uint8Array)).toThrow(TypeError);
  });

  it("searches each byte of a file once, whatever its segments hold", () => {
    // Counts the bytes that are searched: with a search for what a segment does not have that goes on to the
    // end of the file, they would be thousands of times more.
    let searched = 0;
    class Counted extends Uint8Array {
      override indexOf(byte: number, from = 0): number {
        const at = super.indexOf(byte, from);
        searched += (at < 0 ? this.length : at + 1) - from;
        return at;
      }
    }
    const bytes = new Counted(bytesOf(`${isa()}~${"QX~".repeat(20_000)}`));
    let elements = 0;
    for (const segment of readSegments(bytes)) {
      elements += segment.elementCount + segment.elements.length;
    }
    expect(elements).toBe(32);
    expect(searched).toBeGreaterThan(0);
    expect(searched).toBeLessThanOrEqual(bytes.length);
  });
});
