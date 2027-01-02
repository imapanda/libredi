import { describe, expect, it } from "vitest";
import { FormatError, TooLargeError } from "./errors.ts";
import { loadFormat, readFiles } from "./formats.ts";
import { MAX_NAMES, MAX_TEXT, MAX_XML_TEXT } from "./limits.ts";

/*
 * What a reader takes of one thing, whatever the size of the file. The files that are too large
 * here are also cut: a reader that stops at the limit says so, and one that would first read to the
 * end, with everything in memory, says that the file is cut.
 */

const TEXTS = {
  csv: {
    format: "csv",
    encoding: "utf-8",
    files: [{ name: "file", records: [{ name: "line", columns: [{ name: "T", field: "text" }] }] }],
  },
  json: { format: "json", unknown: "ignore", fields: [{ path: "text", field: "text" }] },
  xml: {
    format: "xml",
    root: "Doc",
    unknown: "ignore",
    fields: [
      { path: "Text", field: "text" },
      { path: "@code", field: "code" },
    ],
  },
} as const;

const read = (kind: keyof typeof TEXTS, content: string) =>
  readFiles(loadFormat({ formatVersion: 1, ...TEXTS[kind] }), {
    file: new TextEncoder().encode(content),
  });

const refusal = (kind: keyof typeof TEXTS, content: string) => {
  try {
    read(kind, content);
  } catch (error) {
    if (!(error instanceof TooLargeError)) throw error;
    return [error.limit, error.most, error.position.line, error.position.character];
  }
  throw new Error("nothing was refused");
};

describe("the length of one text", () => {
  const most = "x".repeat(MAX_TEXT);

  it.each([
    ["csv", most],
    ["csv", `"${most}"`],
    ["json", `{"text":"${most}"}`],
    ["xml", `<Doc><Text>${most}</Text></Doc>`],
    ["xml", `<Doc code="${most}"/>`],
  ] as const)("is read up to the limit: %s", (kind, content) => {
    const [document] = read(kind, content);
    expect(Object.values(document ?? {})).toEqual([most]);
  });

  it.each([
    ["csv, without quotes", "csv", `\n${most}x`, 2, 1],
    ["csv, a quote at a time", "csv", `"${'""'.repeat(MAX_TEXT + 2)}`, 1, 1],
    ["csv, in quotes", "csv", `"${most}x"`, 1, 1],
    ["json", "json", `{"text":"${most}x"`, 1, 9],
    ["json, an escape at a time", "json", `{"text":"${"\\n".repeat(MAX_TEXT + 1)}`, 1, 9],
    ["json, a name", "json", `{"${"\\n".repeat(MAX_TEXT + 1)}`, 1, 2],
    ["xml", "xml", `<Doc>\n<Text>${most}x</Text>`, 2, 1],
    [
      "xml, in CDATA pieces",
      "xml",
      `<Doc><Text>${`<![CDATA[${"x".repeat(1024)}]]>`.repeat(1025)}`,
      1,
      6,
    ],
    [
      "xml, between comments",
      "xml",
      `<Doc><Text>${`${"x".repeat(1024)}<!---->`.repeat(1025)}`,
      1,
      6,
    ],
    ["xml, an attribute", "xml", `<Doc code="${most}x"/>`, 1, 1],
  ] as const)(
    "is refused over it, where it starts: %s",
    (_what, kind, content, line, character) => {
      const text = kind === "csv" && content.startsWith("\n") ? `a${content}` : content;
      expect(refusal(kind, text)).toEqual(["textLength", MAX_TEXT, line, character]);
    },
  );

  it("is the same for a number in JSON", () => {
    const format = loadFormat({
      formatVersion: 1,
      format: "json",
      fields: [{ path: "n", field: "n", type: "decimal" }],
    });
    const readNumber = (digits: number) =>
      readFiles(format, { file: new TextEncoder().encode(`{"n":${"1".repeat(digits)}}`) });
    expect(readNumber(MAX_TEXT)).toEqual([{ n: "1".repeat(MAX_TEXT) }]);
    expect(() => readNumber(MAX_TEXT + 1)).toThrow(TooLargeError);
  });

  it("has no limit in JSON for what the format leaves out, which is checked and not kept", () => {
    const attachment = "QUJD".repeat(MAX_XML_TEXT / 2);
    expect(read("json", `{"attachment":"${attachment}\\n","text":"a"}`)).toEqual([{ text: "a" }]);
    for (const wrong of ["\\u0000", "\\ud83d", "\\ude00", "\\ud83d \\ude00", "\\ud83d\\n"]) {
      expect(() => read("json", `{"attachment":"${wrong}"}`)).toThrow("half of a character");
      expect(() => read("json", `{"text":"${wrong}"}`)).toThrow("half of a character");
    }
    expect(read("json", '{"attachment":"\\ud83d\\ude00","text":"\\ud83d\\ude00"}')).toEqual([
      { text: "😀" },
    ]);
  });

  it("is four times as much in XML for what the format leaves out", () => {
    const attachment = "QUJD".repeat(MAX_TEXT - 4);
    expect(read("xml", `<Doc><File>${attachment}</File><Text>a</Text></Doc>`)).toEqual([
      { text: "a" },
    ]);
  });

  it.each([
    ["a text", "&amp;"],
    ["a text of line ends", "\r"],
    ["a CDATA section", "<![CDATA[", "]<"],
    ["a comment", "<!--", "-<"],
    ["a processing instruction", "<?x ", "?<"],
    ["an attribute", '<Other a="', "\t"],
    ["a tag", "<Other ", " "],
    ["a name", "<", "n"],
  ])("is refused over that, before its end: %s", (_what, start, piece = start) => {
    const open = piece === start ? "" : start;
    const content = `<Doc>${open}${piece.repeat(Math.ceil((MAX_XML_TEXT + 1) / piece.length))}`;
    expect(refusal("xml", content)).toEqual(["textLength", MAX_XML_TEXT, 1, 6]);
  });
});

describe("the values of one file", () => {
  const limited = (format: ReturnType<typeof loadFormat>, content: string, maxValues: number) => {
    try {
      readFiles(format, { file: new TextEncoder().encode(content) }, { maxValues });
    } catch (error) {
      if (!(error instanceof TooLargeError)) throw error;
      return [error.limit, error.most, error.position.line];
    }
    return "read";
  };
  const fields = [
    { path: "a", field: "a" },
    { path: "b", field: "b" },
  ];
  const columns = [
    { name: "A", field: "a" },
    { name: "B", field: "b" },
  ];

  it.each([
    [
      "csv",
      { files: [{ name: "file", records: [{ name: "l", source: "lines", columns }] }] },
      "1,2\n3,\n4,5\n",
      3,
    ],
    [
      "fixed-width",
      {
        files: [
          {
            name: "file",
            records: [
              { name: "l", source: "lines", columns: columns.map((c) => ({ ...c, width: 1 })) },
            ],
          },
        ],
      },
      "12\n3 \n45\n",
      3,
    ],
    [
      "json",
      { layout: "lines", fields },
      '{"a":"1","b":"2"}\n{"a":"3","b":null}\n{"a":"4","b":"5"}\n',
      3,
    ],
    [
      "xml",
      { root: "D", wrapper: "All", fields },
      "<All><D><a>1</a><b>2</b></D>\n<D><a>3</a><b/></D>\n<D><a>4</a><b>5</b></D></All>",
      3,
    ],
  ])("are counted without the empty ones: %s", (kind, config, content, line) => {
    const format = loadFormat({ formatVersion: 1, format: kind, ...config });
    expect(limited(format, content, 5)).toBe("read");
    expect(limited(format, content, 4)).toEqual(["maxValues", 4, line]);
  });
});

describe("the names of one JSON object", () => {
  const names = (count: number) =>
    Array.from({ length: count }, (_, index) => `"${index}":1`).join(",");

  it("are read up to the limit, and refused over it, left out or not", () => {
    expect(read("json", `{"text":"a","x":{${names(MAX_NAMES)}}}`)).toEqual([{ text: "a" }]);
    expect(refusal("json", `{"text":"a","x":{\n${names(MAX_NAMES + 1)}`).slice(0, 3)).toEqual([
      "names",
      MAX_NAMES,
      2,
    ]);
  });
});

describe("the pieces that the XML parser takes", () => {
  // What a cut in the middle could change: a line end, a character of two halves, a reference, a
  // CDATA section, a comment, a tag and its attributes.
  const sample =
    '<Doc code="a&#233;\r\nb😀">\r\n<Text>1 &lt; 2\r\n<![CDATA[<&>]]>é😀<!-- - - -->&amp;</Text>\r\n</Doc>';
  const PIECE = 64 * 1024;

  it("give the same document wherever they are cut", () => {
    const expected = read("xml", sample);
    expect(expected).toEqual([{ code: "aé b😀", text: "1 < 2\n<&>é😀&" }]);
    for (let cut = 0; cut <= sample.length; cut++) {
      const before = `<!--${"c".repeat(PIECE - cut - 7)}-->`;
      expect(before.length + cut).toBe(PIECE);
      expect(read("xml", before + sample)).toEqual(expected);
    }
  });

  it("give the same position of an error wherever they are cut", () => {
    const wrong = `${sample.slice(0, -"</Doc>".length)}<Text>again</Text></Doc>`;
    const where = (content: string) => {
      try {
        read("xml", content);
      } catch (error) {
        if (error instanceof FormatError) return error.position;
        throw error;
      }
      throw new Error("nothing was refused");
    };
    const expected = where(wrong);
    expect(expected.line).toBe(5);
    for (let cut = 0; cut <= wrong.length; cut++) {
      const before = `<!--${"c".repeat(PIECE - cut - 8)}-->\n`;
      expect(where(before + wrong)).toEqual({
        ...expected,
        line: (expected.line as number) + 1,
        offset: (expected.offset as number) + before.length,
      });
    }
  });
});
