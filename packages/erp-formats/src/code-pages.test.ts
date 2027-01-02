import { describe, expect, it } from "vitest";
import { CODE_PAGES } from "./code-pages.ts";
import { decode, encode, refuseBomLike, type TextEncoding } from "./encoding.ts";
import { FormatError } from "./errors.ts";
import { loadFormat, readFiles, renderFiles } from "./formats.ts";
import { ProposalError } from "./propose/choices.ts";
import { proposeFormat } from "./propose/propose.ts";

const names = Object.keys(CODE_PAGES) as (keyof typeof CODE_PAGES)[];
const bytesOf = (...bytes: number[]) => new Uint8Array(bytes);
const message = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof FormatError) return error.message;
    throw error;
  }
  throw new Error("nothing was refused");
};

describe("the encodings of one byte per character", () => {
  it.each(names)("%s: every byte is its character both ways, or is refused", (name) => {
    expect(CODE_PAGES[name]).toHaveLength(128);
    for (let byte = 1; byte < 256; byte++) {
      const char = byte < 0x80 ? String.fromCharCode(byte) : CODE_PAGES[name][byte - 0x80];
      const file = bytesOf(0x41, byte, 0x42);
      if (char === "\uffff") {
        expect(message(() => decode(file, name))).toContain(
          `byte 0x${byte.toString(16).toUpperCase()} is not a character in ${name}`,
        );
      } else {
        expect(decode(file, name).text).toBe(`A${char}B`);
        expect(encode(`A${char}B`, name)).toEqual(file);
      }
    }
  });

  it.each(names.filter((name) => !name.startsWith("cp")))(
    "%s: is what the decoder of Node.js says",
    (name) => {
      // By that name, it reads the one of Windows in the place of two of ISO.
      const same = { "iso-8859-1": "windows-1252", "iso-8859-9": "windows-1254" }[name as string];
      const reference = new TextDecoder(name);
      for (let byte = 0x80; byte < 0x100; byte++) {
        const char = CODE_PAGES[name][byte - 0x80];
        const expected = reference.decode(bytesOf(byte));
        // Its control characters and its replacement character are bytes that are refused here.
        if (char === "\uffff") {
          const known = same !== undefined && byte < 0xa0;
          if (!known) expect(expected).toMatch(/^[\u0080-\u009f\ufffd]$/);
        } else expect(char).toBe(expected);
      }
    },
  );

  // No decoder of Node.js knows those of DOS: a few characters, from their usual places. The whole
  // tables were made from the codecs of Python, and compared with them again.
  it.each<[TextEncoding, number[], string]>([
    ["cp850", [0x82, 0x8a, 0x85, 0x87, 0x9c, 0x9b, 0xe1], "éèàç£øß"],
    ["cp437", [0x82, 0x8a, 0x85, 0x87, 0x9c, 0x9b, 0xe1], "éèàç£¢ß"],
    ["cp852", [0x88, 0x9d, 0xbe, 0x86, 0x98, 0xa4], "łŁżćśĄ"],
    ["cp858", [0x82, 0xd5], "é€"],
    ["windows-1250", [0xb9, 0xea, 0xb3, 0x9c, 0x80], "ąęłś€"],
    ["windows-1253", [0xc1, 0xe1, 0xdc], "Ααά"],
  ])("%s: %j is %s", (name, bytes, text) => {
    expect(decode(new Uint8Array(bytes), name).text).toBe(text);
  });

  it("differ in cp858 and cp850 by the euro sign alone", () => {
    const differing = [...CODE_PAGES.cp858].filter(
      (char, index) => char !== CODE_PAGES.cp850[index],
    );
    expect(differing).toEqual(["€"]);
  });
});

describe("UTF-16", () => {
  const utf16 = (text: string) => new Uint8Array(Buffer.from(text, "utf16le"));
  const format = (options: object = {}) =>
    loadFormat({
      formatVersion: 1,
      format: "csv",
      encoding: "utf-16le",
      separator: "\t",
      files: [
        {
          name: "f",
          header: true,
          records: [
            {
              name: "line",
              source: "lines",
              columns: [
                { name: "ITEM", field: "item" },
                { name: "PRICE", field: "price", type: "decimal" },
              ],
            },
          ],
        },
      ],
      ...options,
    });
  const content = "ITEM\tPRICE\r\nŁosoś 📦\t12.50\r\n";
  const documents = [{ lines: [{ item: "Łosoś 📦", price: "12.50" }] }];

  it("is read with and without its byte order mark, and written as the format says", () => {
    expect(readFiles(format(), { f: utf16(content) })).toEqual(documents);
    expect(readFiles(format(), { f: utf16(`\ufeff${content}`) })).toEqual(documents);
    expect(renderFiles(format(), documents, "f")[0]?.bytes).toEqual(utf16(content));
    expect(renderFiles(format({ bom: true }), documents, "f")[0]?.bytes).toEqual(
      utf16(`\ufeff${content}`),
    );
  });

  it("gives the byte of a problem", () => {
    const wrong = utf16("\ufeffITEM\tPRICE\r\nA\t12,50\r\n");
    expect(message(() => readFiles(format(), { f: wrong }))).toContain(
      "line 2, character 3, byte 30, record line, column PRICE",
    );
  });

  it.each([
    [
      "the high byte first",
      bytesOf(0xfe, 0xff, 0, 0x41),
      "byte 0: is in UTF-16 with the high byte first",
    ],
    [
      "an odd number of bytes",
      utf16("AB").slice(0, 3),
      "byte 2: ends in the middle of a character",
    ],
    ["another encoding", new TextEncoder().encode("ITEM\n"), "byte 4: ends in the middle"],
    [
      "another encoding, by chance",
      new TextEncoder().encode("ITEM\r\n"),
      "byte 0: is not in UTF-16",
    ],
    ["half of a character", utf16("A\ud83dB"), "byte 2: holds U+D83D (a lone surrogate)"],
    ["a NUL", utf16("A\0B"), "byte 2: holds U+0000 (NUL)"],
  ])("is refused with %s", (_what, file, problem) => {
    expect(message(() => decode(file, "utf-16le", "f"))).toContain(problem);
  });

  it("is said of a file whose format names another encoding", () => {
    expect(message(() => decode(utf16("\ufeffA"), "utf-8", "f"))).toBe(
      "file f, byte 0: starts with the byte order mark of UTF-16, but the format says utf-8: it may be in utf-16le",
    );
  });
});

describe("a text whose bytes would be a byte order mark", () => {
  it.each<[TextEncoding, string, string]>([
    ["windows-1252", "ÿþ", "яю"],
    ["windows-1251", "яю", "abc"],
    ["windows-1251", "п»ї", "abc"],
  ])("is refused at the start of a file in %s: %s", (encoding, text, other) => {
    expect(message(() => refuseBomLike(text, encoding, {}))).toContain("byte order mark");
    expect(() => refuseBomLike(other, encoding, {})).not.toThrow();
  });

  it("is another one in each encoding", () => {
    // In cp850, these are other bytes, which no reader takes for a mark.
    expect(() => refuseBomLike("ÿþ", "cp850", {})).not.toThrow();
    for (const name of names) {
      for (const mark of [bytesOf(0xff, 0xfe), bytesOf(0xfe, 0xff), bytesOf(0xef, 0xbb, 0xbf)]) {
        const text = [...mark].map((byte) => CODE_PAGES[name][byte - 0x80]).join("");
        if (text.includes("\uffff")) continue;
        expect(
          message(() => refuseBomLike(`${text}1`, name, {})),
          name,
        ).toContain("byte order mark");
      }
    }
  });
});

describe("an XML file in these encodings", () => {
  const xml = (encoding: string, options: object = {}) =>
    loadFormat({
      formatVersion: 1,
      format: "xml",
      encoding,
      root: "D",
      fields: [{ path: "A", field: "a" }],
      ...options,
    });

  it.each([
    ["utf-16le", { bom: true }, 'encoding="UTF-16"'],
    ["utf-16le", {}, 'encoding="UTF-16LE"'],
    ["windows-1250", {}, 'encoding="windows-1250"'],
    ["iso-8859-2", {}, 'encoding="ISO-8859-2"'],
    ["cp852", {}, 'encoding="IBM852"'],
  ] as const)("says its name, and is read back: %s %j", (encoding, options, declared) => {
    const format = xml(encoding, options);
    const [file] = renderFiles(format, [{ a: "żółć" }], "f");
    const bytes = file?.bytes as Uint8Array;
    expect(decode(bytes, encoding).text).toContain(declared);
    expect(readFiles(format, { f: bytes })).toEqual([{ a: "żółć" }]);
  });
});

describe("a draft from a sample in these encodings", () => {
  const draft = (bytes: Uint8Array) => {
    const { format, choices, trial } = proposeFormat("f.csv", bytes);
    const choice = choices.find(({ at }) => at === "/encoding");
    return { encoding: format["encoding"], bom: format["bom"], choice, trial };
  };
  const sample = "num;nom\n1;café crème présenté\n2;thé glacé\n";

  it("knows UTF-16 by its byte order mark", () => {
    const found = draft(new Uint8Array(Buffer.from(`\ufeff${sample}`, "utf16le")));
    expect(found).toMatchObject({
      encoding: "utf-16le",
      bom: true,
      choice: { confidence: "sure" },
      trial: { reads: true, same: true },
    });
  });

  it("knows the one of DOS by the letters that it gives", () => {
    expect(draft(encode(sample, "cp850"))).toMatchObject({
      encoding: "cp850",
      choice: { confidence: "likely", choice: expect.stringContaining("é è") },
      trial: { reads: true, same: true },
    });
    for (const encoding of ["windows-1252", "iso-8859-1"] as const) {
      expect(draft(encode(sample, encoding)).encoding).toBe("windows-1252");
    }
    expect(draft(encode("num;price\n1;12 €\n", "windows-1252")).encoding).toBe("windows-1252");
  });

  it("does not take the quotes and dashes of Windows for letters of DOS", () => {
    for (const text of ["“quoted” text", "Tom–Jerry", "l’été", "etc… “x”", "20° à 30 €", "œuf"]) {
      const found = draft(encode(`num;nom\n1;${text}\n2;${text}\n`, "windows-1252"));
      expect(found.encoding, text).toBe("windows-1252");
    }
    // Capitals that windows-1252 does not have, and nothing that speaks for DOS but them.
    expect(draft(encode("num;nom\n1;MARCHÉ\n", "cp850")).encoding).toBe("cp850");
    // One letter alone says nothing: it is a guess, and the other reading is beside it.
    expect(draft(encode("num;nom\n1;é\n", "cp850")).choice).toMatchObject({
      confidence: "guess",
      otherwise: expect.stringContaining("cp850"),
    });
  });

  it("reads the name that an XML declaration gives, whichever it is", () => {
    const named = (name: string, encoding: TextEncoding) =>
      draft(
        encode(`<?xml version="1.0" encoding="${name}"?>\n<D><A>é</A><A>à</A></D>\n`, encoding),
      );
    for (const [name, encoding] of [
      ["IBM850", "cp850"],
      ["cp1252", "windows-1252"],
      ["latin1", "iso-8859-1"],
      ["ISO-8859-9", "iso-8859-9"],
    ] as const) {
      expect(named(name, encoding)).toMatchObject({ encoding, choice: { confidence: "sure" } });
    }
  });

  it("knows UTF-16 without its mark, and says what is wrong with a part of one", () => {
    const whole = new Uint8Array(Buffer.from(sample, "utf16le"));
    expect(draft(whole)).toMatchObject({
      encoding: "utf-16le",
      bom: undefined,
      choice: { confidence: "likely" },
      trial: { reads: true, same: true },
    });
    for (const bytes of [whole.subarray(0, 21), new Uint8Array([0xff, 0xfe, 0x41])]) {
      expect(() => draft(bytes)).toThrow(ProposalError);
      expect(() => draft(bytes)).toThrow("in the middle of a character of UTF-16");
    }
  });

  it("says which others it may be", () => {
    const found = draft(encode("num;nom\n1;łosoś żółty\n", "windows-1250"));
    expect(found.choice?.otherwise).toContain("windows-1250");
    expect(found.choice?.confidence).not.toBe("sure");
  });
});
