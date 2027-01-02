import fc from "fast-check";
import type { Delimiters, InterchangeData, SegmentData } from "../index.ts";
import { bytesOf, isa } from "./helpers.ts";

/*
 * Random interchanges for the property tests, and a second way to write and to read them: plain string
 * work on the whole file, slow and obvious, that shares no code with the engine.
 */

export interface Model {
  readonly delimiters: Delimiters;
  readonly lineBreak: string;
  readonly groups: readonly (readonly (readonly SegmentData[])[])[];
}

const PUNCTUATION = [..."!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"];
const CONTROLS = ["\x07", "\x1c", "\x1d", "\x1e", "\x1f"];

const code = (character: string): number => character.charCodeAt(0);

const delimiters: fc.Arbitrary<Delimiters> = fc
  .tuple(
    fc.uniqueArray(fc.constantFrom(...PUNCTUATION, ...CONTROLS), { minLength: 4, maxLength: 4 }),
    fc.boolean(),
    fc.option(fc.constantFrom("\n", "\r"), { nil: null, freq: 4 }),
  )
  .map(([characters, repeats, lineTerminator]) => {
    const [element, component, repetition, terminator] = characters as [
      string,
      string,
      string,
      string,
    ];
    return {
      element: code(element),
      component: code(component),
      repetition: repeats ? code(repetition) : null,
      terminator: code(lineTerminator ?? terminator),
    };
  });

/** Characters of data, before the ones that are delimiters are taken out of it. */
const character = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom(..."ABCXYZ019 ") },
  { weight: 2, arbitrary: fc.constantFrom(...PUNCTUATION) },
  { weight: 1, arbitrary: fc.constantFrom(..."éŁ漢😀") },
);

const TAGS = ["QHD", "QP", "QLN", "QT1", "TA1", "ZZZ"];

export const model: fc.Arbitrary<Model> = delimiters.chain((chosen) => {
  const special = new Set(Object.values(chosen).filter((byte) => byte !== null));
  const value = fc
    .array(character, { maxLength: 6 })
    .map((characters) => characters.filter((c) => !special.has(code(c))).join(""));
  // A list of one empty value is an empty element, which is read as no component at all.
  const components = fc
    .array(value, { maxLength: 3 })
    .map((values) => (values.length === 1 && values[0] === "" ? [] : values));
  const element =
    chosen.repetition === null
      ? components
      : fc.oneof(
          { weight: 4, arbitrary: components },
          {
            weight: 1,
            arbitrary: fc
              .array(components, { minLength: 2, maxLength: 3 })
              .map((repetitions) => ({ repetitions })),
          },
        );
  const segment: fc.Arbitrary<SegmentData> = fc.record({
    tag: fc.constantFrom(...TAGS),
    elements: fc.array(element, { maxLength: 5 }),
  });
  return fc.record({
    delimiters: fc.constant(chosen),
    lineBreak: fc.constantFrom("", "\n", "\r\n", "\r", "\n\n"),
    groups: fc.array(fc.array(fc.array(segment, { maxLength: 5 }), { maxLength: 3 }), {
      maxLength: 3,
    }),
  });
});

/** The interchange of a model as data, its envelope right. */
export function dataOf(source: Model, control = "000000001"): InterchangeData {
  const repetition =
    source.delimiters.repetition === null ? "Q" : String.fromCharCode(source.delimiters.repetition);
  const values = isa({
    element: "\u0000",
    repetition,
    component: String.fromCharCode(source.delimiters.component),
    control,
  }).split("\u0000");
  const list = (...elements: string[]): string[][] => elements.map((element) => [element]);
  return {
    delimiters: source.delimiters,
    lineBreak: source.lineBreak,
    encoding: "utf-8",
    bom: false,
    segments: [
      { tag: "ISA", elements: list(...values.slice(1)) },
      ...source.groups.flatMap((sets, g) => [
        {
          tag: "GS",
          elements: list("QQQ", "FROM", "TO", "20301015", "0830", String(g + 1), "Q", "Q1"),
        },
        ...sets.flatMap((segments, s) => [
          { tag: "ST", elements: list("Q50", String(s + 1).padStart(4, "0")) },
          ...segments,
          {
            tag: "SE",
            elements: list(String(segments.length + 2), String(s + 1).padStart(4, "0")),
          },
        ]),
        { tag: "GE", elements: list(String(sets.length), String(g + 1)) },
      ]),
      { tag: "IEA", elements: list(String(source.groups.length), control) },
    ],
  };
}

/** The bytes of an interchange: string concatenation, with nothing of the serializer in it. */
export function written(data: InterchangeData): Uint8Array {
  const chosen = data.delimiters as Delimiters;
  const text = (byte: number | null): string => (byte === null ? "" : String.fromCharCode(byte));
  return bytesOf(
    data.segments
      .map((segment) => {
        const elements = (segment.elements ?? []).map((element) => {
          const repetitions = (
            typeof element === "object" && "repetitions" in element
              ? element.repetitions
              : [element]
          ) as string[][];
          return (
            text(chosen.element) +
            repetitions.map((c) => c.join(text(chosen.component))).join(text(chosen.repetition))
          );
        });
        return segment.tag + elements.join("") + text(chosen.terminator) + (data.lineBreak ?? "");
      })
      .join(""),
  );
}
