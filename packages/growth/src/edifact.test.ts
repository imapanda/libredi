import {
  acknowledge,
  checkParties,
  correlate,
  DocumentError,
  interchangeData,
  ParseError,
  parseInterchanges,
  parseMessages,
  readContrl,
  readMessage,
  serializeData,
  splitMessages,
  TokenizeError,
  validate,
  writeInterchange,
} from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { describe, expect, it } from "vitest";
import { filesOf, reading, repeat, tooFast, type Work } from "./growth.ts";

/*
 * Every function of the engine that reads a file, over the shapes that a partner's file can take:
 * many of each thing, good or bad. Fictitious content.
 */

const UNB = "UNB+UNOC:3+9520000000011:14+9520000000035:14+301015:0830+R1++++1'";
const message = (number: number, body: string, segments: number) =>
  `UNH+${number}+ORDERS:D:96A:UN'${body}UNT+${segments + 2}+${number}'`;
const ORDER = "BGM+220+PO+9'DTM+137:20301015:102'UNS+S'";
/** An interchange of one message, whose body is the one thing of the shape. */
const inOne = (body: string, segments = 1) => `${UNB}${message(1, body, segments)}UNZ+1+R1'`;
const contrl = (body: string, segments: number) =>
  `${UNB}UNH+1+CONTRL:D:3:UN'${body}UNT+${segments + 2}+1'UNZ+1+R1'`;
const UCI = "UCI+R1+A:14+B:14+4'";
const UCM = "UCM+1+ORDERS:D:96A:UN+4'";

/** The segments of a line of an order, with the groups it may hold. */
const groupedLine = (i: number) =>
  `LIN+${i}++9520000010010:EN'PIA+1+A${i}:SA'IMD+F++:::TEST'QTY+21:${i}:PCE'QTY+11:1:PCE'PRI+AAA:1.50'PRI+AAB:2.50'`;

const SHAPES: Readonly<Record<string, (size: number) => string>> = {
  "many messages": (n) => `${UNB}${repeat(n, (i) => message(i, ORDER, 3))}UNZ+${n}+R1'`,
  "many lines in a message": (n) =>
    inOne(
      `BGM+220+PO+9'DTM+137:20301015:102'${repeat(n, (i) => `LIN+${i}++9520000010010:EN'QTY+21:${i}:PCE'`)}UNS+S'`,
      3 + 2 * n,
    ),
  "many lines, each with groups of its own": (n) =>
    inOne(`BGM+220+PO+9'DTM+137:20301015:102'${repeat(n, groupedLine)}UNS+S'`, 3 + 7 * n),
  "many lines in UTF-8": (n) =>
    `UNB+UNOW:4+A:14+B:14+20301015:0830+R1'${message(1, `BGM+220+PO+9'DTM+137:20301015:102'${repeat(n, (i) => `LIN+${i}'IMD+F++:::é€${i}'`)}UNS+S'`, 3 + 2 * n)}UNZ+1+R1'`,
  "messages of as many types": (n) =>
    `${UNB}${repeat(n, (i) => `UNH+${i}+T${i}:D:96A:UN'BGM+220'UNT+3+${i}'`)}UNZ+${n}+R1'`,
  "counts and references that are wrong": (n) =>
    `${UNB}${repeat(n, (i) => `UNH+${i}+ORDERS:D:96A:UN'${ORDER}UNT+99+X'`)}UNZ+0+X'`,
  "empty segments": (n) => inOne("BGM'".repeat(n), n),
  "many interchanges": (n) =>
    repeat(
      n,
      (i) => `UNB+UNOC:3+A:14+B:14+301015:0830+R${i}++++1'${message(1, ORDER, 3)}UNZ+1+R${i}'`,
    ),
  "many interchanges, each with other service characters": (n) =>
    repeat(
      n,
      (i) =>
        `UNA:+.${i % 2 === 0 ? "?" : "!"} 'UNB+UNOC:3+A:14+B:14+301015:0830+R${i}'${message(1, "BGM+220'", 1)}UNZ+1+R${i}'`,
    ),
  "many groups": (n) =>
    `${UNB}${repeat(n, (i) => `UNG+ORDERS+A+B+301015:0830+${i}+UN+D:96A'${message(1, ORDER, 3)}UNE+1+${i}'`)}UNZ+${n}+R1'`,
  "interchanges that do not end": (n) =>
    repeat(n, (i) => `UNB+UNOC:3+A:14+B:14+301015:0830+R${i}'${message(1, "BGM+220'", 1)}`),
  "messages that do not end": (n) =>
    `${UNB}${repeat(n, (i) => `UNH+${i}+ORDERS:D:96A:UN'BGM+220+PO+9'`)}UNZ+${n}+R1'`,
  "groups that do not end": (n) =>
    `${UNB}${repeat(n, (i) => `UNG+ORDERS+A+B+301015:0830+${i}+UN+D:96A'${message(1, "BGM+220'", 1)}`)}UNZ+${n}+R1'`,
  "segments outside messages": (n) => `${UNB}${"BGM+220+PO+9'".repeat(n)}UNZ+0+R1'`,
  "unknown segments": (n) => inOne(`BGM+220+PO+9'${"XYZ+1'".repeat(n)}`, n + 1),
  "segments out of order": (n) =>
    inOne(`BGM+220+PO+9'UNS+S'${"DTM+137:20301015:102'".repeat(n)}`, n + 2),
  "values that break the rules": (n) =>
    inOne(`BGM+220+PO+9'${repeat(n, (i) => `LIN+X${i}++${"9".repeat(44)}:ENNN'`)}`, n + 1),
  "characters that are not allowed": (n) => inOne("FTX+AAI+++a\u0001b'".repeat(n), n),
  "many elements in a segment": (n) => inOne(`BGM${"+1".repeat(n)}'`),
  "many components in an element": (n) => inOne(`BGM+1${":1".repeat(n)}'`),
  "many empty components": (n) => inOne(`BGM+1${":".repeat(n)}'`),
  "many repetitions of an element": (n) =>
    `UNB+UNOC:4+A:14+B:14+20301015:0830+R1'${message(1, `BGM+1${"*1".repeat(n)}'`, 1)}UNZ+1+R1'`,
  "a long value": (n) => inOne(`FTX+AAI+++${"a".repeat(n * 10)}'`),
  "a value full of release characters": (n) => inOne(`FTX+AAI+++${"?+".repeat(n * 5)}'`),
  "line breaks and padding": (n) =>
    `${UNB}${"\r\n".repeat(n * 5)}${message(1, `BGM+220'${"\n".repeat(n * 5)}`, 1)}UNZ+1+R1'${" ".repeat(n)}`,
  "many parties, none expected": (n) => inOne(`BGM+220+PO+9'${"NAD+BY+1::9'".repeat(n)}`, n + 1),
  "many parties, all expected": (n) => inOne(`BGM+220+PO+9'${"NAD+BY+2::9'".repeat(n)}`, n + 1),
  "a CONTRL of many interchanges": (n) =>
    contrl(
      repeat(n, (i) => `UCI+R${i}+A:14+B:14+7'`),
      n,
    ),
  "a CONTRL of many messages": (n) =>
    contrl(UCI + repeat(n, (i) => `UCM+${i}+ORDERS:D:96A:UN+4'`), n + 1),
  "a CONTRL of many segments": (n) => contrl(UCI + UCM + repeat(n, (i) => `UCS+${i}+12'`), n + 2),
  "a CONTRL of many elements": (n) => contrl(`${UCI}${UCM}UCS+2'${"UCD+12+2:1'".repeat(n)}`, n + 3),
};

/** A file that cannot be read, or is past a limit, is answered by an error of the engine. */
const refused =
  (read: (bytes: Uint8Array) => unknown) =>
  (bytes: Uint8Array): unknown => {
    try {
      return read(bytes);
    } catch (error) {
      if (error instanceof TokenizeError || error instanceof ParseError) return error;
      throw error;
    }
  };

const registries = [...corpusRegistries];

/** The shapes of which `readMessage` refuses a message: it has no place for a part of it. */
const NOT_A_TREE: ReadonlySet<string> = new Set([
  "messages of as many types",
  "empty segments",
  "unknown segments",
  "segments out of order",
  "many elements in a segment",
  "many components in an element",
  "many repetitions of an element",
  "a CONTRL of many interchanges",
  "a CONTRL of many messages",
  "a CONTRL of many segments",
  "a CONTRL of many elements",
]);

const FUNCTIONS: Readonly<Record<string, (bytes: Uint8Array) => unknown>> = {
  splitMessages: (bytes) => [...splitMessages(bytes)].length,
  parseInterchanges,
  validate: (bytes) =>
    validate(bytes, { registries, summary: true, codeLists: "all", maxIssues: 100_000 }),
  acknowledge: (bytes) =>
    acknowledge(bytes, { reference: "1", always: true, validate: { registries } }),
  readContrl,
  write: (bytes) =>
    parseInterchanges(bytes).interchanges.map((interchange) =>
      serializeData(interchangeData(interchange), { checkCharacters: false }),
    ),
  readMessage: (bytes) => {
    let refusal: unknown;
    for (const unit of parseMessages(bytes)) {
      try {
        readMessage(unit, registries);
      } catch (error) {
        if (!(error instanceof DocumentError)) throw error;
        refusal = error;
      }
    }
    return refusal;
  },
  checkParties: (bytes) =>
    checkParties(parseMessages(bytes), [{ function: "BY", identifiers: ["2"] }]),
};

describe("the EDIFACT engine takes a time in proportion to the file, with", () => {
  const measured = new Set<string>();

  it.each(Object.entries(SHAPES))(
    "%s",
    async (shape, text) => {
      // The file is what its name says, read to its end, and not refused at its first segment.
      const file = filesOf(text);
      expect(validate(file(250)).complete).toBe(true);
      expect(FUNCTIONS["readMessage"]?.(file(250)) instanceof DocumentError).toBe(
        NOT_A_TREE.has(shape),
      );
      const works = Object.fromEntries(
        Object.entries(FUNCTIONS).map(([name, read]) => [name, reading(file, refused(read))]),
      );
      expect(await tooFast(works, { measured })).toEqual([]);
    },
    180_000,
  );

  it("and each of its functions cost enough to be measured", () => {
    expect([...measured].toSorted()).toEqual(Object.keys(FUNCTIONS).toSorted());
  });
});

describe("what the engine does with what it read takes a time in proportion to it:", () => {
  it("the interchange built from the documents of many messages, or of one of many lines", async () => {
    const envelope = {
      syntax: { identifier: "UNOC", version: 3 },
      sender: { id: "9520000000011", qualifier: "14" },
      recipient: { id: "9520000000035", qualifier: "14" },
      reference: "R1",
      preparedAt: "2030-10-15T08:30",
    } as const;
    const building =
      (shape: string): Work =>
      (size) => {
        const file = new TextEncoder().encode(SHAPES[shape]?.(size));
        const messages = [...parseMessages(file)].map((unit, i) => ({
          reference: String(i + 1),
          type: "ORDERS",
          version: "D",
          release: "96A",
          agency: "UN",
          document: readMessage(unit, registries),
        }));
        return () => writeInterchange(envelope, messages, registries);
      };
    const works = {
      messages: building("many messages"),
      lines: building("many lines, each with groups of its own"),
    };
    const measured = new Set<string>();
    expect(await tooFast(works, { most: 16_000, measured })).toEqual([]);
    expect([...measured]).toEqual(Object.keys(works));
  }, 180_000);

  it("the acknowledgements matched with the interchanges that were sent", async () => {
    const [acknowledged] = readContrl(
      new TextEncoder().encode(contrl("UCI+R1+A:14+B:14+8'", 1)),
    ).acknowledgements;
    if (acknowledged === undefined) throw new Error("the CONTRL was not read");
    expect(correlate([acknowledged], [{ reference: "R1", sender: "A", recipient: "B" }])).toEqual(
      expect.objectContaining({ pending: [] }),
    );
    const matching =
      (reference: (i: number) => string): Work =>
      (size) => {
        const sent = Array.from({ length: size }, (_, i) => ({
          reference: reference(i),
          sender: "A",
          recipient: "B",
        }));
        // Made and not read: a CONTRL of so many responses is past the limit of the engine.
        const acknowledgements = sent.map(({ reference }) => ({ ...acknowledged, reference }));
        return () => correlate(acknowledgements, sent);
      };
    const works = { different: matching((i) => `R${i}`), same: matching(() => "R") };
    const measured = new Set<string>();
    expect(await tooFast(works, { measured })).toEqual([]);
    expect([...measured]).toEqual(Object.keys(works));
  }, 180_000);
});
