import { describe, expect, it } from "vitest";
import {
  acknowledge,
  contrl,
  type Interchange,
  type InterchangeSummary,
  type IssueCode,
  interchangeData,
  parseInterchanges,
  parseMessages,
  serializeData,
  type ValidateOptions,
  validate,
} from "./index.ts";
import { readSample, samples } from "./testing/corpus.ts";
import { bytesOf, failure, show, textOf } from "./testing/helpers.ts";

/*
 * What the syntax of ISO 9735 lets a partner write, and what partners write around it: each file is
 * read as it was meant, or refused or flagged with the position of the problem. None is read
 * wrongly without a word.
 */

/** A small order with one free text, in the service characters and the syntax given. */
function file(
  options: { una?: string; syntax?: string; text?: string; after?: string; sender?: string } = {},
): string {
  const { una = "", syntax = "UNOA:3", text = "TEXT", after = "", sender = "S:14" } = options;
  const date = /^\w+:4/.test(syntax) ? "20300101" : "300101";
  return [
    una,
    `UNB+${syntax}+${sender}+R:14+${date}:0830+REF1'`,
    "UNH+1+ORDERS:D:96A:UN'",
    "BGM+220+PO1+9'",
    `FTX+AAI+++${text}'`,
    "UNT+4+1'",
    "UNZ+1+REF1'",
  ]
    .map((segment) => (segment === "" ? "" : segment + after))
    .join("");
}

const codes = (input: string | Uint8Array, options: ValidateOptions = {}): IssueCode[] =>
  validate(typeof input === "string" ? bytesOf(input) : input, options).issues.map((i) => i.code);

/** The free text of the order, as the tree gives it. */
function freeText(input: string | Uint8Array): string | undefined {
  const bytes = typeof input === "string" ? bytesOf(input) : input;
  for (const message of parseMessages(bytes)) {
    return message.segments.find((segment) => segment.tag === "FTX")?.text(4, 1);
  }
  return undefined;
}

describe("the service string advice", () => {
  it("reads a file with no release character, which UNA says with a space", () => {
    const input = file({ una: "UNA:+.  '", text: "WHY? 100% OF IT" });
    expect(codes(input)).toEqual([]);
    expect(freeText(input)).toBe("WHY? 100% OF IT");
    expect(parseInterchanges(bytesOf(input)).interchanges[0]?.separators).toMatchObject({
      release: null,
      repetition: null,
      declared: true,
    });
  });

  it("reads a version 4 file with a repetition separator and no release character", () => {
    const input = file({ una: "UNA:+. *'", syntax: "UNOA:4", text: "A?*B" });
    const [message] = [...parseMessages(bytesOf(input))];
    expect(
      message?.segments[2]?.element(4)?.repetitions.map((r) => r.map((c) => c.text())),
    ).toEqual([["A?"], ["B"]]);
  });

  it("does not take a question mark for a release character when UNA says there is none", () => {
    expect(show("UNA:+.  'FTX+A?+B'")).toEqual([
      "una:UNA:+.  '",
      "tag:FTX",
      "elem:+",
      "text:A?",
      "elem:+",
      "text:B",
      "end:'",
    ]);
    // A question mark that ends the data releases nothing: the file ends inside a segment.
    expect(failure("UNA:+.  'FTX+A?")).toMatchObject({
      code: "UNEXPECTED_END_OF_FILE",
      offset: 15,
      detail: expect.not.stringContaining("release"),
    });
  });

  it("releases each service character, the release character itself, and nothing else", () => {
    for (const una of ["UNA:+.? '", "UNA:+.?*'", "UNA|~,\\^!", "UNA;*,! %"]) {
      const [component, element, , release, repetition, terminator] = una.slice(3);
      const special = [
        component,
        element,
        release,
        terminator,
        repetition === " " ? "" : repetition,
      ]
        .map((char) => (char === "" ? "" : `${release}${char}`))
        .join("");
      const bytes = bytesOf(
        `${una}FTX${element}${special}${element}B${release}${release}${terminator}`,
      );
      const segment = parseInterchanges(bytes).interchanges[0]?.items[0];
      expect(segment?.kind === "segment" && segment.elements.map((e) => e.components[0]?.text()))
        // Released, a service character is data wherever it stands.
        .toEqual([
          [component, element, release, terminator, repetition === " " ? "" : repetition].join(""),
          `B${release}`,
        ]);
    }
  });

  it("keeps the characters of the usual string as data when UNA declares others", () => {
    const input = file({ text: "X" })
      .replaceAll("+", "|")
      .replaceAll(":", "#")
      .replaceAll("'", "~")
      .replace("|X~", "|IT'S 1+1: OK?~");
    const bytes = bytesOf(`UNA#|.\\ ~${input}`);
    expect(codes(bytes)).toEqual([]);
    expect(freeText(bytes)).toBe("IT'S 1+1: OK?");
  });

  it("refuses a UNA string that is not one, at the character at fault", () => {
    for (const [una, offset] of [
      ["UNA +.? '", 3],
      ["UNA: .? '", 4],
      ["UNA:+ ? '", 5],
      ["UNA:+.A '", 6],
      ["UNA:+.?X'", 7],
      ["UNA:+.?  ", 8],
      ["UNA:+.? \n", 8],
      ["UNA::.? '", 4],
    ] as const) {
      const [issue, ...more] = validate(bytesOf(file({ una }))).issues;
      expect(issue, una).toMatchObject({ code: "INVALID_UNA", offset });
      expect(more, una).toEqual([]);
    }
    // Where a space is allowed, the message says so.
    const messageOf = (una: string) => validate(bytesOf(una)).issues[0]?.message;
    for (const una of ["UNA:+.A '", "UNA:+.?A'"]) {
      expect(messageOf(una)).toContain("or a space for none: not a letter, a digit, a control");
    }
    expect(messageOf("UNAA+.? '")).toContain("mark: not a letter, a digit, a space, a control");
  });

  it("is written, and answered, without the characters that only a release character lets through", () => {
    const una = "UNA:+.  '";
    const [interchange] = parseInterchanges(bytesOf(file({ una, text: "A?B" }))).interchanges;
    const data = interchangeData(interchange as Interchange);
    expect(textOf(serializeData(data))).toBe(file({ una, text: "A?B" }));
    const withText = (text: string) => ({
      ...data,
      segments: [{ tag: "FTX", elements: [text] }],
    });
    expect(() => serializeData(withText("A+B"))).toThrow(/"\+", and .* no release character/);
    for (const key of ["release", "repetition"] as const) {
      const separators = { ...(interchange as Interchange).separators, [key]: 0x20 };
      expect(() => serializeData({ ...data, separators })).toThrow("give null for none");
    }
    // The CONTRL takes the service characters of the file it answers.
    const answer = (reference: string) =>
      acknowledge(bytesOf(file({ una })), { reference, always: true }).interchanges[0];
    expect(textOf(answer("C1")?.contrl ?? new Uint8Array())).toContain("UCI+REF1+S:14+R:14+7'");
    expect(() => answer("C+1")).toThrow(RangeError);
    const summary = validate(bytesOf(file({ una })), { summary: true }).interchanges[0];
    const odd = { ...(summary as InterchangeSummary), reference: "R'1" };
    const written = contrl(odd, { reference: "C1", always: true }) ?? new Uint8Array();
    expect(textOf(written)).toContain("UCI+R?1+");
    expect(validate(written).valid).toBe(true);
  });
});

describe("a release character that releases nothing", () => {
  it("is flagged with its place, since the text may have meant a question mark", () => {
    const input = file({ text: "WHAT?NOW" });
    const report = validate(bytesOf(input));
    expect(report.valid).toBe(true);
    expect(report.warningCount).toBe(1);
    expect(report.issues[0]).toMatchObject({
      code: "UNNEEDED_RELEASE_CHARACTER",
      severity: "warning",
      offset: input.indexOf("?N"),
      position: { segment: 4, tag: "FTX", element: 4, component: 1, repetition: null },
    });
    expect(freeText(input)).toBe("WHATNOW");
  });

  it("is not flagged before a service character, usual or declared, nor before the decimal mark", () => {
    for (const text of ["A?+B", "A?:B", "A?'B", "A??B", "A?*B", "1?.5", "1?,5"]) {
      expect(codes(file({ text })), text).toEqual([]);
    }
    const other = file({ text: "X" })
      .replaceAll("+", "|")
      .replaceAll("'", "~")
      .replace("|X~", "|A?|B?~C?'D?+E~");
    expect(codes(`UNA:|.? ~${other}`)).toEqual([]);
  });

  it("is one warning for a value, and none for a value with an invalid character", () => {
    expect(codes(file({ text: "?A?B?C:?D" }))).toEqual([
      "UNNEEDED_RELEASE_CHARACTER",
      "UNNEEDED_RELEASE_CHARACTER",
    ]);
    expect(codes(file({ text: "?A\n" }))).toEqual(["INVALID_CHARACTER"]);
  });
});

describe("between segments", () => {
  it("reads over spaces and tabs as over line breaks, wherever they stand", () => {
    const wanted = parseInterchanges(bytesOf(file({ una: "UNA:+.? '" })));
    for (const filler of [" ", "  \r\n", "\t", "\r\n    ", " \n \t\r"]) {
      const input = filler + file({ una: "UNA:+.? '", after: filler });
      expect(codes(input), JSON.stringify(filler)).toEqual([]);
      const read = parseInterchanges(bytesOf(input));
      expect(
        [...(read.interchanges[0]?.segments() ?? [])].map((s) => [s.number, s.tag, s.text(1)]),
      ).toEqual(
        [...(wanted.interchanges[0]?.segments() ?? [])].map((s) => [s.number, s.tag, s.text(1)]),
      );
    }
  });

  it("sees syntax version 4 after them too", () => {
    const input = ` \t${file({ syntax: "UNOA:4", text: "A*B" })}`;
    const [message] = [...parseMessages(bytesOf(input))];
    expect(message?.segments[2]?.element(4)?.repetitions).toHaveLength(2);
  });

  it("reads files put end to end, each with its padding and its byte order mark", () => {
    const one = file({ una: "UNA:+.? '", syntax: "UNOW:4" });
    const BOM = "\xef\xbb\xbf";
    for (const between of ["", "\r\n", "   ", "\0\0\0", "\x1a", "\r\n\x1a\0  \r\n"]) {
      for (const mark of ["", BOM]) {
        const input = mark + one + between + mark + one.replaceAll("REF1", "REF2") + between;
        const report = validate(bytesOf(input), { summary: true });
        expect(report.issues, JSON.stringify([between, mark])).toEqual([]);
        expect(report.interchanges.map((i) => i.reference)).toEqual(["REF1", "REF2"]);
      }
    }
  });

  it("still refuses anything else, where it stands", () => {
    const one = file();
    for (const [between, at] of [
      ["Hello", 0],
      ["\r\n  \x00", 4],
      ["\x1a", 0],
      ["\xef\xbb\xbf", 0],
      ["\x0b", 0],
      ["\xa0", 0],
    ] as const) {
      // In the middle of an interchange: after the UNB.
      const cut = one.indexOf("UNH");
      const inside = validate(bytesOf(one.slice(0, cut) + between + one.slice(cut)));
      expect(inside.issues.at(-1), JSON.stringify(between)).toMatchObject({
        code: "INVALID_SEGMENT_TAG",
      });
      expect(inside.complete).toBe(false);
      if (between !== "Hello") {
        expect(inside.issues.at(-1)?.offset).toBe(cut + at);
      }
    }
    expect(validate(bytesOf(`${one}  \0garbage`)).issues).toMatchObject([
      { code: "INVALID_SEGMENT_TAG", offset: one.length + 3 },
    ]);
  });

  it("refuses a line break inside a segment, and says that is what it is", () => {
    const input = file({ una: "UNA:+.? '" }).replace("PO1", "P\r\nO1");
    const [issue] = validate(bytesOf(input)).issues;
    expect(issue).toMatchObject({
      code: "INVALID_CHARACTER",
      offset: input.indexOf("\r"),
      position: { tag: "BGM", element: 2, component: 1 },
      message: expect.stringContaining("line break"),
    });
  });
});

describe("files that hold nothing, or less than an interchange", () => {
  it("does not call valid a file without an interchange", () => {
    for (const input of ["", "\r\n\r\n", "\xef\xbb\xbf", "   ", "\t\n"]) {
      const report = validate(bytesOf(input), { summary: true });
      expect(report.valid, JSON.stringify(input)).toBe(false);
      expect(report.issues, JSON.stringify(input)).toMatchObject([
        { code: "NO_INTERCHANGE", offset: 0, line: 1, column: 1 },
      ]);
      expect(report.interchanges).toEqual([]);
      expect(report.complete).toBe(true);
    }
  });

  it("reports a UNA string with no UNB after it, alone, after an interchange or before another", () => {
    const one = file();
    for (const [input, offset, index] of [
      ["UNA:+.? '", 9, 0],
      ["UNA:+.? '\r\n", 9, 0],
      [`${one}UNA:+.? '`, one.length + 9, 1],
      [`UNA:+.? 'UNA:+.? '${one}`, 9, 0],
    ] as const) {
      const report = validate(bytesOf(input), { summary: true });
      expect(report.issues, input).toMatchObject([
        {
          code: "MISSING_ENVELOPE_SEGMENT",
          expected: "UNB",
          offset,
          position: { segment: 1, tag: null },
        },
      ]);
      expect(report.interchanges.map((i) => i.index)).toEqual(report.interchanges.map((_, i) => i));
      expect(report.interchanges[index]).toMatchObject({ errorCount: 1, reference: null });
      expect(report.interchangeCount).toBe(report.interchanges.length);
      const { interchanges } = acknowledge(bytesOf(input), { reference: "C1", always: true });
      expect(interchanges[index]).toMatchObject({ outcome: "rejected", notAnswered: "no_address" });
    }
  });

  it("finds a file cut at any byte, whatever the sample", () => {
    for (const name of samples("valid")) {
      const bytes = readSample("valid", name);
      let end = bytes.length;
      while (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d) {
        end--;
      }
      for (let cut = 0; cut < end; cut++) {
        const report = validate(bytes.subarray(0, cut));
        if (report.valid) {
          expect.fail(`${name} cut at byte ${cut} of ${end} is called valid`);
        }
        const last = report.issues.at(-1);
        // The position is where the file stops, or where what is missing belongs.
        if (!report.complete) {
          expect(last?.offset, `${name} at ${cut}`).toBe(cut);
        }
      }
    }
  });
});

describe("files that are not in the bytes EDIFACT is written in", () => {
  it("says so of UTF-16 and EBCDIC", () => {
    const text = file({ una: "UNA:+.? '" });
    const swapped = (bytes: Uint8Array) => Uint8Array.from(Buffer.from(bytes).swap16());
    const utf16 = (input: string) => new Uint8Array(Buffer.from(input, "utf16le"));
    for (const bytes of [
      utf16(`\ufeff${text}`),
      utf16(text),
      swapped(utf16(`\ufeff${text}`)),
      swapped(utf16(text)),
    ]) {
      expect(validate(bytes).issues).toMatchObject([
        { code: "INVALID_SEGMENT_TAG", message: expect.stringContaining("UTF-16") },
      ]);
    }
    // "UNA" and "UNB" in EBCDIC.
    for (const last of [0xc1, 0xc2]) {
      expect(validate(Uint8Array.of(0xe4, 0xd5, last, 0x7a, 0x4e)).issues).toMatchObject([
        { code: "INVALID_SEGMENT_TAG", offset: 0, message: expect.stringContaining("EBCDIC") },
      ]);
    }
  });
});

describe("the syntax version", () => {
  it("reads versions 1 and 2 as version 3, and 4 with its repetitions", () => {
    for (const version of ["1", "2", "3"]) {
      const input = file({ syntax: `UNOA:${version}`, text: "A*B" });
      expect(codes(input), version).toEqual([]);
      expect(freeText(input)).toBe("A*B");
    }
    expect(codes(file({ syntax: "UNOA:4" }))).toEqual([]);
  });

  it("refuses any other, at its place", () => {
    for (const version of ["0", "5", "9", "04", "3.0", "X"]) {
      expect(validate(bytesOf(file({ syntax: `UNOA:${version}` }))).issues, version).toMatchObject([
        {
          code: "UNSUPPORTED_SYNTAX_VERSION",
          found: version,
          offset: 9,
          position: { element: 1, component: 2 },
        },
      ]);
    }
  });

  it("answers versions 1 and 2 with a CONTRL of version 3", () => {
    const { interchanges } = acknowledge(bytesOf(file({ syntax: "UNOA:2" })), {
      reference: "C1",
      always: true,
    });
    expect(Buffer.from(interchanges[0]?.contrl ?? []).toString()).toContain(
      "UNB+UNOA:3+R:14+S:14+",
    );
  });
});

describe("the character sets of the syntax identifier", () => {
  const withByte = (set: string, byte: number, version = "3"): Uint8Array =>
    bytesOf(file({ syntax: `${set}:${version}`, text: `A${String.fromCharCode(byte)}B` }));

  it("reads each part of ISO 8859 as what it is", () => {
    for (const [set, byte, char] of [
      ["UNOC", 0xe9, "é"],
      ["UNOD", 0xb1, "ą"],
      ["UNOD", 0xf8, "ř"],
      ["UNOE", 0xb4, "Д"],
      ["UNOF", 0xe1, "α"],
      ["UNOG", 0xa1, "Ħ"],
      ["UNOH", 0xa1, "Ą"],
      ["UNOI", 0xc7, "ا"],
      ["UNOJ", 0xe0, "א"],
      ["UNOK", 0xfd, "ı"],
      ["UNOL", 0xa4, "€"],
      ["UNOL", 0xbd, "œ"],
    ] as const) {
      const bytes = withByte(set, byte);
      expect(codes(bytes), set).toEqual([]);
      expect(freeText(bytes), set).toBe(`A${char}B`);
    }
  });

  it("refuses a byte that the set does not have, at that byte", () => {
    for (const [set, byte] of [
      ["UNOA", 0xe9],
      ["UNOB", 0xe9],
      ["UNOC", 0x80],
      ["UNOD", 0x8a],
      ["UNOF", 0xff],
      ["UNOG", 0xa5],
      ["UNOI", 0xa1],
      ["UNOJ", 0xa1],
      ["UNOK", 0x80],
      ["UNOL", 0x9f],
      ["UNOW", 0xe9],
    ] as const) {
      const bytes = withByte(set, byte);
      expect(validate(bytes).issues, `${set} ${byte}`).toMatchObject([
        {
          code: "INVALID_CHARACTER",
          offset: bytes.indexOf(byte, bytes.indexOf(0x41, 60)),
          position: { segment: 4, tag: "FTX", element: 4, component: 1 },
        },
      ]);
    }
  });

  it("refuses a set it does not read, and says which ones it reads", () => {
    for (const set of ["UNOX", "UNOY", "UNOM", "unoc", "IATB", "UNO", ""]) {
      const input = file({ syntax: `${set}:3` });
      const [issue] = validate(bytesOf(input)).issues;
      expect(issue, set).toMatchObject({
        code: set === "" ? "MISSING_MANDATORY_ELEMENT" : "UNSUPPORTED_CHARSET",
        position: { segment: 1, tag: "UNB", element: 1, component: 1 },
        offset: 4,
      });
    }
  });

  it("does not read as the set a file whose UNB names another encoding of it (0133)", () => {
    // The fourth component of S001: 3 is EBCDIC, 4 code page 850, 5 and 6 UCS, 8 UTF-16.
    for (const encoding of ["3", "4", "5", "6", "8", "ZZZ", "constructor", "__proto__"]) {
      const input = file({ syntax: `UNOC:4::${encoding}` });
      expect(validate(bytesOf(input)).issues, encoding).toMatchObject([
        {
          code: "UNSUPPORTED_CHARSET",
          offset: input.indexOf(`::${encoding}`) + 2,
          found: encoding,
          position: { segment: 1, tag: "UNB", element: 1, component: 4 },
          message: expect.stringMatching(
            new RegExp(`^UNB names UNOC, in the encoding "${encoding}" \\([A-Za-z0-9' -]+\\), `),
          ),
        },
      ]);
    }
    expect(codes(file({ syntax: "UNOC:4::7" }))).toEqual(["UNSUPPORTED_CHARSET"]);
    for (const syntax of ["UNOC:4::2", "UNOA:4::1", "UNOA:4::7", "UNOW:4::7", "UNOW:4:40212:7"]) {
      expect(codes(file({ syntax })), syntax).toEqual([]);
    }
  });

  it("flags a file that names UNOC and is written in UTF-8, once an interchange", () => {
    const utf8 = (input: string) => new Uint8Array(Buffer.from(input, "utf8"));
    for (const set of ["UNOC", "UNOK", "UNOL"]) {
      const input = utf8(file({ syntax: `${set}:3`, text: "café crème:brûlée" }));
      const report = validate(input);
      expect(report.valid, set).toBe(true);
      expect(report.issues, set).toMatchObject([
        {
          code: "SUSPECT_ENCODING",
          severity: "warning",
          offset: input.indexOf(0xc3),
          position: { segment: 4, tag: "FTX", element: 4, component: 1 },
          found: expect.stringContaining("é"),
        },
      ]);
    }
    // At the letter, and not at the no-break space before it.
    const spaced = utf8(file({ syntax: "UNOC:3", text: "\xa0é" }));
    expect(validate(spaced).issues).toMatchObject([
      {
        code: "SUSPECT_ENCODING",
        offset: spaced.indexOf(0xc3),
        found: '"Ã©", which is "é" in UTF-8',
      },
    ]);
    const twice = new Uint8Array(
      Buffer.concat([1, 2].map(() => utf8(file({ syntax: "UNOC:3", text: "é:è" })))),
    );
    expect(codes(twice)).toEqual(["SUSPECT_ENCODING", "SUSPECT_ENCODING"]);
  });

  it("refuses a byte order mark of UTF-8 before a set that reads its letters as others", () => {
    const marked = (syntax: string, text: string) =>
      new Uint8Array(Buffer.from(`\ufeff${file({ syntax, text })}`, "utf8"));
    for (const [set, label, char] of [
      ["UNOC", "iso-8859-1", "é"],
      ["UNOD", "iso-8859-2", "ż"],
      ["UNOE", "iso-8859-5", "в"],
      ["UNOF", "iso-8859-7", "α"],
      ["UNOL", "iso-8859-15", "ž"],
    ] as const) {
      const bytes = marked(`${set}:3`, `AB${char}${char}:${char}`);
      const report = validate(bytes, { summary: true });
      const read = new TextDecoder(label).decode(new TextEncoder().encode(char));
      expect(report.errorCount, set).toBe(1);
      expect(report.interchanges[0]?.messages[0]?.errorCount).toBe(1);
      expect(report.issues, set).toMatchObject([
        {
          code: "WRONG_ENCODING",
          severity: "error",
          offset: bytes.findIndex((byte, i) => i > 2 && byte >= 0x80),
          position: { segment: 4, tag: "FTX", element: 4, component: 1 },
          message: expect.stringContaining(`"${read}" here would be "${char}"`),
        },
      ]);
    }
    // ASCII reads the same, and so do the sets that are a part of UTF-8.
    for (const syntax of ["UNOC:3", "UNOA:3", "UNOW:4"]) {
      expect(codes(marked(syntax, "CAFE")), syntax).toEqual([]);
    }
    expect(codes(marked("UNOW:4", "café"))).toEqual([]);
    // Each interchange has its own mark, and the one without is only suspected.
    const two = Buffer.concat([
      marked("UNOC:3", "é?A:è"),
      Buffer.from(file({ syntax: "UNOC:3", text: "é" }), "utf8"),
      marked("UNOC:3", "é"),
    ]);
    expect(codes(new Uint8Array(two))).toEqual([
      "WRONG_ENCODING",
      "UNNEEDED_RELEASE_CHARACTER",
      "SUSPECT_ENCODING",
      "WRONG_ENCODING",
    ]);
  });

  it("does not flag text that is right in the set it names", () => {
    for (const text of [
      "CAFÉ",
      "Ã",
      "Â",
      "ÃO",
      "À LA CARTE",
      "MAÇÃ\xa0",
      "«É»",
      "ÃÃÃ",
      // An accent of ISO 8859-1 before, or after, what could be a letter of UTF-8.
      "É \xc3\xa9",
      "\xc3\xa9 É",
      // A capital and a no-break space.
      "Â\xa0",
    ]) {
      expect(codes(file({ syntax: "UNOC:3", text })), text).toEqual([]);
    }
    // "ТА", two capital letters of Cyrillic, are also the two bytes of a character of UTF-8.
    expect(codes(file({ syntax: "UNOE:3", text: "\xc2\xb0" }))).toEqual([]);
  });

  it("says that an invalid byte is part of a character of UTF-8 when it is", () => {
    // "É" in UTF-8 is C3 89, and 89 is a control character in ISO 8859-1.
    const input = new Uint8Array(Buffer.from(file({ syntax: "UNOC:3", text: "É" }), "utf8"));
    expect(validate(input).issues).toMatchObject([
      { code: "INVALID_CHARACTER", message: expect.stringMatching(/UTF-8.*"É"/) },
    ]);
    const capitals = new Uint8Array(Buffer.from(file({ text: "É" }), "utf8"));
    expect(validate(capitals).issues).toMatchObject([
      { code: "INVALID_CHARACTER", message: expect.stringMatching(/UTF-8.*"É"/) },
    ]);
  });

  it("gives every offset in bytes of the file, whatever the set, with its line and column", () => {
    for (const [syntax, encoding] of [
      ["UNOC:3", "latin1"],
      ["UNOW:4", "utf8"],
    ] as const) {
      const text = file({ syntax, text: "SOCIÉTÉ ÉTÉ", after: "\r\n" })
        .replace("UNT+4+1", "UNT+5+1")
        .replace("PO1", "É\x01");
      const bytes = new Uint8Array(Buffer.from(text, encoding));
      const at = (needle: string) => Buffer.from(bytes).indexOf(Buffer.from(needle, encoding));
      const report = validate(bytes);
      expect(report.issues).toMatchObject([
        { code: "INVALID_CHARACTER", offset: at("\x01"), line: 3 },
        { code: "UNT_COUNT_MISMATCH", offset: at("UNT+5") + 4, line: 5, column: 5 },
      ]);
      const before = Buffer.from("BGM+220+É", encoding).length;
      expect(report.issues[0]?.column).toBe(before + 1);
    }
  });
});

describe("lowercase letters under UNOA (#933)", () => {
  it("are read as they are written, and said once per interchange, where the first one is", () => {
    const input = file({ text: "12 RUE DE L?'Eglise, lot #4 @HOME" });
    const report = validate(bytesOf(input + input));
    expect(report).toMatchObject({ valid: true, issueCount: 2 });
    expect(report.issues[0]).toMatchObject({
      code: "CHARACTER_OUTSIDE_UNOA",
      severity: "warning",
      position: { segment: 4, tag: "FTX", element: 4, component: 1 },
      offset: input.indexOf("glise"),
      found: '"g"',
      message: 'UNB names UNOA, which does not have "g": the value is read as it is written.',
    });
    expect(report.issues[1]?.offset).toBe(input.length + input.indexOf("glise"));
    expect(freeText(input)).toBe("12 RUE DE L'Eglise, lot #4 @HOME");
  });

  it("are all that it lacks of printable ASCII, and nothing else can be read", () => {
    const level = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,-()/='+:?!\"%&*;<>";
    for (let code = 1; code < 256; code++) {
      const char = String.fromCharCode(code);
      const text = "+:?'".includes(char) ? `X?${char}X` : `X${char}X`;
      const expected = level.includes(char)
        ? []
        : code >= 0x20 && code < 0x7f
          ? ["CHARACTER_OUTSIDE_UNOA"]
          : ["INVALID_CHARACTER"];
      expect(codes(file({ text })), `0x${code.toString(16)}`).toEqual(expected);
    }
  });

  it("do not hide a byte that means nothing after them, in the same value or in another", () => {
    const input = file({ text: "Soci\xe9t\xe9", sender: "abc:14" });
    expect(validate(bytesOf(input)).issues).toMatchObject([
      { code: "CHARACTER_OUTSIDE_UNOA", offset: input.indexOf("abc") },
      { code: "INVALID_CHARACTER", severity: "error", offset: input.indexOf("\xe9") },
    ]);
  });

  it("can be an error, or nothing, by a partner's rule", () => {
    const directory = { agency: "UN", version: "D", release: "96A" };
    const input = file({ text: "lower" });
    for (const [severity, valid, count] of [
      ["error", false, 1],
      ["off", true, 0],
    ] as const) {
      const overrides = [{ directory, severity: { CHARACTER_OUTSIDE_UNOA: severity } }];
      const report = validate(bytesOf(input), { overrides });
      expect([report.valid, report.issueCount], severity).toEqual([valid, count]);
    }
  });

  it("are never written: the serializer refuses them in UNOA", () => {
    const [interchange] = parseInterchanges(bytesOf(file({ text: "lower" }))).interchanges;
    const data = interchangeData(interchange as Interchange);
    expect(() => serializeData(data)).toThrow(
      expect.objectContaining({ code: "INVALID_CHARACTER" }),
    );
  });

  it("are answered in UNOB when the answer repeats some, and in UNOA otherwise", () => {
    const answer = (input: string) => {
      const [one] = acknowledge(bytesOf(input), { reference: "C1", always: true }).interchanges;
      expect(one?.outcome).toBe("accepted");
      const written = one?.contrl as Uint8Array;
      expect(validate(written).issues).toEqual([]);
      return textOf(written);
    };
    expect(answer(file({ text: "lower" }))).toContain("UNB+UNOA:3+");
    const sender = answer(file({ sender: "acme#1:14" }));
    expect(sender).toContain("UNB+UNOB:3+R:14+acme#1:14+");
    expect(sender).toContain("UCI+REF1+acme#1:14+R:14+7'");
    const reference = answer(file().replaceAll("REF1", "ref_1"));
    expect(reference).toContain("UNB+UNOB:3+");
    expect(reference).toContain("UCI+ref_1+S:14+R:14+7'");
    const message = answer(file().replace("UNH+1+", "UNH+m1+").replace("UNT+4+1", "UNT+4+m1"));
    expect(message).toContain("UCM+m1+ORDERS:D:96A:UN+7'");
  });
});

describe("warnings about values", () => {
  it("do not take the place of the error that follows them", () => {
    const values = (n: number) => "A?B:".repeat(n);
    const long = file({ text: `${values(1100)}\x01` }).replace("UNT+4+1", "UNT+9+1");
    const report = validate(bytesOf(long));
    expect(report).toMatchObject({ errorCount: 2, warningCount: 1100 });
    expect(report.issues).toHaveLength(1000);
    expect(report.issues.filter((i) => i.severity === "error").map((i) => i.code)).toEqual([
      "INVALID_CHARACTER",
      "UNT_COUNT_MISMATCH",
    ]);
    const offsets = report.issues.map((issue) => issue.offset);
    expect(offsets).toEqual(offsets.toSorted((a, b) => a - b));
    // Nor when a partner's rules drop them, nor in the lists of the parser and the splitter.
    const directory = { agency: "UN", version: "D", release: "96A" };
    const overrides = [{ directory, severity: { UNNEEDED_RELEASE_CHARACTER: "off" as const } }];
    expect(codes(long, { overrides })).toEqual(["INVALID_CHARACTER", "UNT_COUNT_MISMATCH"]);
    const { issues, issueCount } = parseInterchanges(bytesOf(long));
    expect(issues).toHaveLength(100);
    expect(issueCount).toBe(1101);
    expect(issues.at(-1)?.code).toBe("INVALID_CHARACTER");
  });

  const input = file({ syntax: "UNOC:3", text: "?A:?B:\x01:?C" });

  it("are not errors of the message that holds them, in the summary or when they are not kept", () => {
    for (const maxIssues of [0, 1, 2, 100]) {
      const report = validate(bytesOf(input), { summary: true, maxIssues });
      expect(report, `${maxIssues}`).toMatchObject({
        issueCount: 4,
        errorCount: 1,
        warningCount: 3,
        valid: false,
      });
      expect(report.interchanges[0]?.messages[0]).toMatchObject({
        errorCount: 1,
        firstError: { code: "INVALID_CHARACTER" },
      });
    }
  });

  it("can be made errors, or dropped, by a partner's rules", () => {
    const directory = { agency: "UN", version: "D", release: "96A" };
    const text = bytesOf(file({ text: "WHAT?NOW" }));
    const rule = (severity: "error" | "off") => [
      { directory, severity: { UNNEEDED_RELEASE_CHARACTER: severity } },
    ];
    const strict = validate(text, { overrides: rule("error"), summary: true, maxIssues: 0 });
    expect(strict).toMatchObject({ valid: false, errorCount: 1, warningCount: 0 });
    expect(strict.interchanges[0]?.messages[0]?.errorCount).toBe(1);
    const silent = validate(text, { overrides: rule("off"), summary: true, maxIssues: 0 });
    expect(silent).toMatchObject({ valid: true, issueCount: 0 });
  });
});
