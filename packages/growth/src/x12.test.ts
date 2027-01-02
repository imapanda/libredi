import {
  readInterchanges,
  readSegments,
  serializeData,
  validate,
  X12ReadError,
  X12WriteError,
} from "@libredi/x12";
import { describe, expect, it } from "vitest";
import { reading, repeat, tooFast } from "./growth.ts";

/*
 * Every function of the X12 engine that reads a file, over the shapes that a partner's file can
 * take. The codes and the tags are invented: nothing of the standard is in the repository (ADR 7).
 */

const isa = (control = 1) =>
  [
    "ISA*Q0*          *Q0*          *QA*SAMPLEBUYER    *QB*SAMPLESELLER   *301015*0830*^*00000",
    String(control).padStart(9, "0"),
    "Q*Q*:~",
  ].join("*");
const iea = (groups: number, control = 1) => `IEA*${groups}*${String(control).padStart(9, "0")}~`;
const gs = (control: number) => `GS*QQQ*BUYERAPP*SELLERAPP*20301015*0830*${control}*Q*Q00100~`;
/** A transaction set of `segments` segments, ST and SE left out. */
const set = (control: number, body: string, segments: number) => {
  const number = String(control).padStart(4, "0");
  return `ST*Q50*${number}~${body}SE*${segments + 2}*${number}~`;
};
const ORDER = "QHD*PO1*20301015~QLN*1*1*EACH*A1~QTL*1~";
const inOne = (body: string, segments = 1) =>
  `${isa()}${gs(1)}${set(1, body, segments)}GE*1*1~${iea(1)}`;

const SHAPES: Readonly<Record<string, (size: number) => string>> = {
  "many transaction sets": (n) =>
    `${isa()}${gs(1)}${repeat(n, (i) => set(i, ORDER, 3))}GE*${n}*1~${iea(1)}`,
  "many groups": (n) =>
    `${isa()}${repeat(n, (i) => `${gs(i)}${set(1, ORDER, 3)}GE*1*${i}~`)}${iea(n)}`,
  "many interchanges": (n) =>
    repeat(n, (i) => `${isa(i)}${gs(1)}${set(1, ORDER, 3)}GE*1*1~${iea(1, i)}`),
  "many segments in a set": (n) =>
    inOne(
      repeat(n, (i) => `QLN*${i}*1*EACH*A${i}~`),
      n,
    ),
  "sets that do not end": (n) =>
    `${isa()}${gs(1)}${repeat(n, (i) => `ST*Q50*${i}~QHD*1~`)}GE*${n}*1~${iea(1)}`,
  "groups that do not end": (n) =>
    `${isa()}${repeat(n, (i) => `${gs(i)}${set(1, ORDER, 3)}`)}${iea(n)}`,
  "counts and references that are wrong": (n) =>
    `${isa()}${gs(1)}${repeat(n, (i) => `ST*Q50*${i}~${ORDER}SE*99*X~`)}GE*1*9~${iea(7)}`,
  "segments outside sets": (n) => `${isa()}${"QHD*1~".repeat(n)}${iea(0)}`,
  "acknowledgements of the interchange": (n) => `${isa()}${"TA1*Q*Q~".repeat(n)}${iea(0)}`,
  "line breaks between segments": (n) =>
    `${isa()}${"\r\n".repeat(n * 5)}${gs(1)}${set(1, ORDER, 3)}GE*1*1~${iea(1)}${"\n".repeat(n * 5)}`,
  "many elements in a segment": (n) => inOne(`QHD${"*1".repeat(n)}~`),
  "many empty elements": (n) => inOne(`QHD${"*".repeat(n)}~`),
  "many components in an element": (n) => inOne(`QLN*A${":1".repeat(n)}~`),
  "many repetitions of an element": (n) => inOne(`QTX*a${"^b".repeat(n)}~`),
  "a long value": (n) => inOne(`QTX*${"a".repeat(n * 10)}~`),
  "characters that are not allowed": (n) => inOne("QTX*a\u0001b~".repeat(n), n),
};

const refused =
  (read: (bytes: Uint8Array) => unknown) =>
  (bytes: Uint8Array): unknown => {
    try {
      return read(bytes);
    } catch (error) {
      if (error instanceof X12ReadError || error instanceof X12WriteError) return error;
      throw error;
    }
  };

const FUNCTIONS: Readonly<Record<string, (bytes: Uint8Array) => unknown>> = {
  readSegments: (bytes) => {
    let segments = 0;
    for (const _segment of readSegments(bytes)) segments++;
    return segments;
  },
  validate: (bytes) => validate(bytes, { summary: true, maxIssues: 1_000_000 }),
  write: (bytes) => {
    for (const interchange of readInterchanges(bytes)) serializeData(interchange);
  },
};

/** The shapes of one segment, whose cost is bounded where the engine bounds a segment. */
const IN_ONE_SEGMENT: ReadonlySet<string> = new Set([
  "many elements in a segment",
  "many empty elements",
  "many components in an element",
  "many repetitions of an element",
  "a long value",
]);

describe("the X12 engine takes a time in proportion to the file, with", () => {
  const functions = new Set<string>();

  it.each(Object.entries(SHAPES))(
    "%s",
    async (shape, text) => {
      // The file is what its name says, read to its end, and not refused at its first segment.
      expect(validate(new TextEncoder().encode(text(500))).complete).toBe(true);
      const works = Object.fromEntries(
        Object.entries(FUNCTIONS).map(([name, read]) => [name, reading(text, refused(read))]),
      );
      const measured = new Set<string>();
      expect(await tooFast(works, { measured })).toEqual([]);
      if (!IN_ONE_SEGMENT.has(shape)) expect([...measured]).not.toEqual([]);
      for (const name of measured) functions.add(name);
    },
    180_000,
  );

  it("and each of its functions cost enough to be measured", () => {
    expect([...functions].toSorted()).toEqual(Object.keys(FUNCTIONS).toSorted());
  });
});
