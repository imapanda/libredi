import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { FormatError, LayoutError } from "./errors.ts";
import { bytes, formatExample, text } from "./test-support.ts";
import { isDescribedXml, loadXmlFormat, renderXml } from "./xml.ts";
import { MAX_ATTRIBUTES, MAX_DEPTH, readXml } from "./xml-read.ts";

const xml = (overrides: object) => {
  const format = loadXmlFormat({
    formatVersion: 1,
    format: "xml",
    declaration: false,
    ...overrides,
  });
  if (!isDescribedXml(format)) throw new Error("the format describes nothing");
  return {
    write: (...documents: object[]) => text(renderXml(format, documents), format.encoding),
    read: (content: string | Uint8Array) =>
      readXml(format, typeof content === "string" ? bytes(content) : content, "f.xml"),
  };
};

const message = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof FormatError) return error.message;
    throw error;
  }
  throw new Error("did not fail");
};

const problems = (overrides: object): string[] => {
  try {
    loadXmlFormat({ formatVersion: 1, format: "xml", root: "Order", ...overrides });
  } catch (error) {
    if (error instanceof LayoutError) return error.problems.map((p) => `${p.path} ${p.message}`);
    throw error;
  }
  return [];
};

const A = { path: "A", field: "a" };
const B = { path: "B", field: "b" };

/** One document per file, of two texts. */
const small = (overrides: object = {}) => xml({ root: "Doc", fields: [A, B], ...overrides });

describe("the despatch example", () => {
  const format = loadXmlFormat(formatExample("despatches.xml.yaml"));
  const documents = ["DES-0001", "DES-0002"].map((documentNumber, index) => ({
    documentType: "despatchAdvice",
    schemaVersion: 1,
    documentNumber,
    issueDate: "2030-10-20",
    ...(index === 0 ? { estimatedDeliveryDate: "2030-10-21" } : {}),
    parties: {
      supplier: { gln: "9520000000035" },
      buyer: { gln: "9520000000011", name: "SAMPLE RETAIL & CO <1>" },
    },
    lines: [
      {
        lineNumber: 1,
        product: { gtin: "9520000010010", description: 'SAMPLE "BISCUITS"\n200G ' },
        quantity: { value: "60.50", unit: "PCE" },
      },
      { lineNumber: 2, quantity: { value: "30" } },
    ],
    packages: [
      {
        sscc: "395200000000000012",
        type: "pallet",
        contents: [
          { lineNumber: 1, quantity: { value: "60.50", unit: "PCE" }, batchNumber: "LOT-0001" },
          { lineNumber: 2, quantity: { value: "10" } },
        ],
      },
      { type: "pallet" },
    ],
  }));

  it("is written as its description says", () => {
    expect(
      text(renderXml(format, documents.slice(0, 1))),
    ).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<Export xmlns="urn:example:erp:despatch" xmlns:party="urn:example:erp:party" version="2.0">
  <Header>
    <Kind>despatchAdvice</Kind>
    <Schema>1</Schema>
  </Header>
  <Body>
    <Despatches>
      <Despatch number="DES-0001">
        <Dates>
          <Issued>20301020</Issued>
          <Expected>20301021</Expected>
        </Dates>
        <party:Supplier gln="9520000000035"/>
        <party:Buyer gln="9520000000011">
          <party:Name>SAMPLE RETAIL &amp; CO &lt;1&gt;</party:Name>
        </party:Buyer>
        <Lines>
          <Line no="1">
            <Item>
              <Gtin>9520000010010</Gtin>
              <Description>SAMPLE "BISCUITS"
200G </Description>
            </Item>
            <Quantity unit="PCE">60.50</Quantity>
          </Line>
          <Line no="2">
            <Quantity>30</Quantity>
          </Line>
        </Lines>
        <Pallets>
          <Pallet sscc="395200000000000012" type="pallet">
            <Content line="1">
              <Quantity unit="PCE">60.50</Quantity>
              <Batch>LOT-0001</Batch>
            </Content>
            <Content line="2">
              <Quantity>10</Quantity>
            </Content>
          </Pallet>
          <Pallet type="pallet"/>
        </Pallets>
      </Despatch>
    </Despatches>
  </Body>
</Export>
`);
  });

  it("is read back to the same documents, and written again to the same file", () => {
    if (!isDescribedXml(format)) throw new Error("the example describes its documents");
    const written = renderXml(format, documents);
    expect(readXml(format, written)).toEqual(documents);
    expect(renderXml(format, readXml(format, written))).toEqual(written);
  });

  it("is read whatever the prefixes, the order and the spaces of the file", () => {
    if (!isDescribedXml(format)) throw new Error("the example describes its documents");
    const [document] = readXml(
      format,
      bytes(`﻿<?xml version='1.0' encoding='utf-8' standalone="yes"?>
<!-- an export --><?app setting?>
<e:Export version="2.0" xmlns:e="urn:example:erp:despatch" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xsi:schemaLocation="urn:example:erp:despatch despatch.xsd"><e:Body><e:Despatches>
  <e:Despatch number="DES-9"><p:Buyer xmlns:p="urn:example:erp:party" gln = "2"/><Supplier
    xmlns="urn:example:erp:party" gln="1"></Supplier><e:Dates><e:Issued> 20301020
  </e:Issued><e:Expected/></e:Dates><e:Lines/>
  </e:Despatch></e:Despatches></e:Body><e:Header><e:Kind><![CDATA[despatch]]>Advice</e:Kind>
  <e:Schema>&#49;</e:Schema></e:Header></e:Export>`),
    );
    expect(document).toEqual({
      documentType: "despatchAdvice",
      schemaVersion: 1,
      documentNumber: "DES-9",
      issueDate: "2030-10-20",
      parties: { supplier: { gln: "1" }, buyer: { gln: "2" } },
    });
  });
});

describe("reading a described XML file", () => {
  it.each([
    [
      "<Doc><A>1</A><C>2</C></Doc>",
      "line 1, character 14, byte 13, /Doc/C: is not described by the format; unknown: ignore leaves out what the format does not describe",
    ],
    [
      '<Doc>\n  <A x="1">1</A></Doc>',
      "line 2, character 3, byte 8, /Doc/A/@x: is an attribute the format does not describe",
    ],
    [
      "<Doc><A>1</A>\n<A>2</A></Doc>",
      "line 2, character 1, byte 14, /Doc/A: comes a second time: an element that repeats is described in records",
    ],
    ["<Doc>text<A>1</A></Doc>", '/Doc: holds the text "text", which the format does not describe'],
    [
      "<Doc><A>1<B>2</B></A></Doc>",
      "line 1, character 10, byte 9, /Doc/A/B: is an element where the format reads a text",
    ],
    [
      "<Other/>",
      "line 1, character 1, byte 0: is <Other> in no namespace, and the format expects <Doc> in no namespace",
    ],
    [
      '<Doc xmlns="urn:x"/>',
      "is <Doc> in the namespace urn:x, and the format expects <Doc> in no namespace",
    ],
  ])("refuses %j, which is not what the format says", (content, expected) => {
    expect(message(() => small().read(content))).toContain(expected);
  });

  it("says that the first character of a file is on its first line, whatever it is", () => {
    expect(message(() => small().read("\n<Doc><A>1</A></Doc><Doc/>"))).toContain("line 2");
    expect(message(() => small().read("\n"))).toContain("line 1, character 1, byte 0");
  });

  it("says in a short message that the outermost element, with a long name, is another", () => {
    const long = "N".repeat(100_000);
    const said = message(() => small().read(`<${long} xmlns="urn:${long}"/>`));
    expect(said).toMatch(/is <N{57}\.{3}> in the namespace urn:N{53}\.{3}, and the format expects/);
    expect(said.length).toBeLessThan(250);
  });

  it("leaves out what the format does not describe when it says so", () => {
    const format = small({ unknown: "ignore" });
    expect(
      format.read('<Doc z="1">note<A y="2">1</A><C><A>no</A><D e="f">g</D></C><C/></Doc>'),
    ).toEqual([{ a: "1" }]);
    // But never a part of a text that it reads.
    expect(message(() => format.read("<Doc><A>1<i>2</i>3</A></Doc>"))).toContain(
      "is an element where the format reads a text",
    );
  });

  it("takes an empty element, a missing one and xsi:nil as no value", () => {
    const format = small();
    const nil = 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:nil="true"';
    expect(format.read(`<Doc><A/><B ${nil}></B></Doc>`)).toEqual([{}]);
    expect(message(() => format.read(`<Doc><A ${nil}>1</A></Doc>`))).toContain(
      "/Doc/A: holds a value, and says it has none (xsi:nil)",
    );
    const required = small({ fields: [A, { ...B, required: true }] });
    expect(message(() => required.read("<Doc><A>1</A></Doc>"))).toBe(
      "file f.xml, line 1, character 1, byte 0, /Doc, column B: is required but missing",
    );
    expect(message(() => required.read("<Doc><B/></Doc>"))).toBe(
      "file f.xml, line 1, character 6, byte 5, /Doc/B: is required but empty",
    );
    expect(small({ missingValues: "empty", indent: 0 }).write({ a: "1" })).toBe(
      "<Doc><A>1</A><B/></Doc>\n",
    );
  });

  it("checks the constants of the format", () => {
    const format = small({ fields: [{ path: "@v", value: "1" }, A] });
    expect(format.write({ a: "x" })).toBe('<Doc v="1">\n  <A>x</A>\n</Doc>\n');
    expect(message(() => format.read('<Doc v="2"><A>x</A></Doc>'))).toBe(
      'file f.xml, line 1, character 1, byte 0, /Doc/@v: "2" found where the format expects "1"',
    );
    expect(message(() => format.read("<Doc><A>x</A></Doc>"))).toContain(
      'column @v: is missing: the format expects "1"',
    );
  });

  it("reads numbers, dates and booleans with the options of the other formats", () => {
    const format = small({
      decimalMark: ",",
      thousandsSeparator: ".",
      datePattern: "dd/MM/yyyy",
      indent: 0,
      fields: [
        { path: "N", field: "n", type: "decimal", scale: 2 },
        { path: "C", field: "c", type: "decimal", scale: 2, impliedDecimals: true, emptyAs: "000" },
        { path: "D", field: "d", type: "date" },
        { path: "I", field: "i", type: "integer" },
        { path: "T", field: "t", type: "boolean" },
      ],
    });
    const document = { n: "1234.50", c: "0.05", d: "2030-10-15", i: 7, t: true };
    expect(format.write(document)).toBe(
      "<Doc><N>1.234,50</N><C>005</C><D>15/10/2030</D><I>7</I><T>true</T></Doc>\n",
    );
    expect(format.read(format.write(document))).toEqual([document]);
    expect(format.read("<Doc><N> 1.234,50\n</N><C>000</C><T>0</T></Doc>")).toEqual([
      { n: "1234.50", t: false },
    ]);
    expect(message(() => format.read("<Doc><N>1,234.50</N></Doc>"))).toContain(
      '/Doc/N: "1,234.50" is not a decimal number with "," as decimal mark',
    );
    expect(message(() => format.read("<Doc><T>yes</T></Doc>"))).toContain(
      '"yes" is not true or false',
    );
    expect(message(() => format.write({ c: "0.00" }))).toContain(
      'column C, c: would be written "000", which stands for no value',
    );
    expect(message(() => format.write({ t: "true" }))).toContain("is a string, not true or false");
  });

  it("keeps the spaces of a text, unless they are padding", () => {
    expect(small().read("<Doc><A> x \n</A></Doc>")).toEqual([{ a: " x \n" }]);
    const trimming = small({ trimValues: true });
    expect(trimming.read("<Doc><A>\n  x \n</A></Doc>")).toEqual([{ a: "x " }]);
    expect(message(() => trimming.write({ a: "x " }))).toContain(
      '"x " starts or ends with a space, which a reader would drop',
    );
  });

  it("puts rows together into documents", () => {
    const format = xml({
      wrapper: "Rows",
      root: "Row",
      indent: 0,
      rows: { source: "rows", groupBy: ["n"] },
      fields: [
        { path: "N", field: "n" },
        { path: "Q", field: "q", type: "integer" },
      ],
    });
    const documents = [
      {
        rows: [
          { n: "1", q: 1 },
          { n: "1", q: 2 },
        ],
      },
      { rows: [{ n: "2", q: 3 }] },
    ];
    const written =
      "<Rows><Row><N>1</N><Q>1</Q></Row><Row><N>1</N><Q>2</Q></Row><Row><N>2</N><Q>3</Q></Row></Rows>\n";
    expect(format.write(...documents)).toBe(written);
    expect(format.read(written)).toEqual(documents);
    expect(format.read("<Rows/>")).toEqual([]);
    expect(
      message(() => format.read(written.replace("</Rows>", "<Row><N>1</N></Row></Rows>"))),
    ).toContain(
      "/Rows/Row: continues document 1, after another document: its rows must follow each other",
    );
    const whole = xml({ wrapper: "Rows", root: "Row", rows: { source: "rows" }, fields: [A] });
    expect(whole.read("<Rows><Row><A>1</A></Row><Row><A>2</A></Row></Rows>")).toEqual([
      { rows: [{ a: "1" }, { a: "2" }] },
    ]);
  });

  it("refuses to write a document without rows, of which nothing would be left", () => {
    const format = xml({ wrapper: "Rows", root: "Row", rows: { source: "rows" }, fields: [A] });
    for (const document of [{ rows: [] }, {}]) {
      expect(message(() => format.write({ rows: [{ a: "1" }] }, document))).toBe(
        "document 2, rows: has no rows: nothing of the document would be in the file",
      );
    }
    expect(format.write()).toBe("<Rows/>\n");
  });

  it("refuses a file without the element around its documents, which is not a file without any", () => {
    const format = xml({ wrapper: "Export/Orders", root: "Order", fields: [A], unknown: "ignore" });
    expect(format.read("<Export><Orders/></Export>")).toEqual([]);
    expect(message(() => format.read("<Export><Order/></Export>"))).toBe(
      "file f.xml, line 1, character 1, byte 0: has no Export/Orders, where the format has its documents",
    );
  });

  it("reads items that are only a text", () => {
    const format = small({
      records: [{ path: "Note", source: "notes", fields: [{ path: ".", field: "text" }] }],
    });
    const document = { a: "1", notes: [{ text: "x" }, { text: "y" }] };
    expect(format.write(document)).toBe(
      "<Doc>\n  <A>1</A>\n  <Note>x</Note>\n  <Note>y</Note>\n</Doc>\n",
    );
    expect(format.read(format.write(document))).toEqual([document]);
  });
});

describe("the encoding of an XML file", () => {
  it("is the one of the format, and the file must not say another", () => {
    const format = small({ encoding: "windows-1252", declaration: true, indent: 0 });
    expect(format.write({ a: "é €", b: "Ω" })).toBe(
      '<?xml version="1.0" encoding="windows-1252"?>\n<Doc><A>é €</A><B>&#x3A9;</B></Doc>\n',
    );
    const written = new Uint8Array([
      ...bytes('<?xml version="1.0" encoding="CP1252"?><Doc><A>'),
      0xe9,
      0x80,
      ...bytes("</A></Doc>"),
    ]);
    expect(format.read(written)).toEqual([{ a: "é€" }]);
    expect(message(() => format.read('<?xml version="1.0" encoding="UTF-8"?><Doc/>'))).toBe(
      "file f.xml, line 1, character 1, byte 0: says its encoding is UTF-8, and the format says windows-1252",
    );
    // Without an encoding, XML is in UTF-8: a format that says otherwise must be right.
    const accent = new Uint8Array([...bytes("<Doc><A>"), 0xe9, ...bytes("</A></Doc>")]);
    expect(format.read(accent)).toEqual([{ a: "é" }]);
    expect(message(() => format.read("<Doc><A>é</A></Doc>"))).toBe(
      "file f.xml, line 1, character 1, byte 0: names no encoding, which means UTF-8 in XML, and its bytes agree; the format says windows-1252",
    );
    // Many programs on Windows give the name of ISO-8859-1 to it, and write the euro sign.
    for (const name of ["ISO-8859-1", "latin1"]) {
      const said = new Uint8Array([
        ...bytes(`<?xml version="1.0" encoding="${name}"?><Doc><A>12 `),
        0x80,
        ...bytes("</A></Doc>"),
      ]);
      expect(format.read(said)).toEqual([{ a: "12 €" }]);
    }
    expect(small().read('<?xml version="1.0" encoding="us-ascii"?><Doc/>')).toEqual([{}]);
    expect(message(() => small().read(written))).toContain("byte 47: is not valid UTF-8");
    expect(message(() => small().read('<?xml version="1.1"?><Doc/>'))).toContain(
      "is XML 1.1, not 1.0",
    );
  });
});

describe("a hostile XML file", () => {
  it.each([
    [
      "entities that grow (billion laughs)",
      '<!DOCTYPE d [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;">]><Doc><A>&b;</A></Doc>',
      "byte 0: has a document type declaration",
    ],
    [
      "an external entity",
      '<?xml version="1.0"?>\n<!DOCTYPE Doc [<!ENTITY x SYSTEM "file:///etc/passwd">]><Doc><A>&x;</A></Doc>',
      "line 2, character 1, byte 22: has a document type declaration",
    ],
    [
      "a document type after a comment that names one",
      "<!-- <!DOCTYPE --><!DOCTYPE Doc []><Doc/>",
      "line 1, character 19, byte 18: has a document type declaration",
    ],
    [
      "an external document type",
      '<!DOCTYPE Doc SYSTEM "http://example.com/d.dtd"><Doc/>',
      "has a document type declaration",
    ],
    [
      "a parameter entity",
      '<!DOCTYPE Doc [<!ENTITY % p SYSTEM "http://example.com/p">%p;]><Doc/>',
      "has a document type declaration",
    ],
    [
      "an entity nobody defined",
      "<Doc><A>&x;</A></Doc>",
      "is not well-formed XML: undefined entity",
    ],
    [
      "an XInclude",
      '<Doc><x:include xmlns:x="http://www.w3.org/2001/XInclude" href="file:///etc/passwd"/></Doc>',
      "/Doc/x:include: is not described by the format (in the namespace http://www.w3.org/2001/XInclude)",
    ],
    [
      "a character XML forbids",
      "<Doc><A>\u0001</A></Doc>",
      "is not well-formed XML: disallowed character",
    ],
    [
      "a reference to a character XML forbids",
      "<Doc><A>&#0;</A></Doc>",
      "is not well-formed XML: malformed character entity",
    ],
    [
      "tags that cross",
      "<Doc><A><B></A></B></Doc>",
      "B: is an element where the format reads a text",
    ],
    [
      "a tag that closes another",
      "<Doc><A>1</B></Doc>",
      "is not well-formed XML: unexpected close tag",
    ],
    ["a file cut in the middle", "<Doc><A>1</A>", "is not well-formed XML: unclosed tag: Doc"],
    [
      "two documents",
      "<Doc/><Doc/>",
      "is not well-formed XML: documents may contain only one root",
    ],
    ["an attribute twice", '<Doc a="1" a="2"/>', "is not well-formed XML: duplicate attribute: a"],
    [
      "a prefix without a namespace",
      "<Doc><p:A/></Doc>",
      'is not well-formed XML: unbound namespace prefix: "p"',
    ],
    ["an empty file", "", "is not well-formed XML: document must contain a root element"],
    ["a file that is not XML", "a;b;c\n", "is not well-formed XML: text data outside of root node"],
    ["UTF-16", "\u0000<\u0000D", "holds a NUL character"],
  ])("is refused: %s", (_name, content, expected) => {
    expect(message(() => small().read(content))).toContain(expected);
  });

  it("does not go deeper than its limit, described or left out", () => {
    const deep = (depth: number) =>
      `<Doc><C>${"<x>".repeat(depth - 2)}${"</x>".repeat(depth - 2)}</C></Doc>`;
    const format = small({ unknown: "ignore" });
    expect(format.read(deep(MAX_DEPTH))).toEqual([{}]);
    expect(message(() => format.read(deep(MAX_DEPTH + 1)))).toContain(
      `<x> is inside ${MAX_DEPTH} elements, the most a file may have`,
    );
    expect(message(() => format.read(`<Doc><C>${"<x>".repeat(200_000)}`))).toContain(
      "the most a file may have",
    );
  });

  it("makes the place of an element for an error only, and shows long names cut", () => {
    // 90 elements with long names inside one another, then many small ones: a place for each of
    // them would be written from all the names around it.
    const names = Array.from({ length: 90 }, (_, i) => `n${i}${"x".repeat(5_000)}`);
    const open = names.map((name) => `<${name}>`).join("");
    const close = [...names]
      .reverse()
      .map((name) => `</${name}>`)
      .join("");
    const file = `<Doc>${open}${"<a/>".repeat(200_000)}${close}<A>1</A></Doc>`;
    const format = small({ unknown: "ignore" });
    let joined = 0;
    const join = Array.prototype.join;
    const spy = vi.spyOn(Array.prototype, "join").mockImplementation(function (
      this: unknown[],
      separator?: string,
    ) {
      joined++;
      return join.call(this, separator);
    });
    try {
      expect(format.read(file)).toEqual([{ a: "1" }]);
    } finally {
      spy.mockRestore();
    }
    expect(joined).toBeLessThan(100);
    const error = message(() => format.read(file.replace("<a/>", "<a>")));
    expect(error.length).toBeLessThan(90 * 61 + 500);
  });

  it("does not take more attributes than its limit", () => {
    const many = (count: number) =>
      `<Doc ${Array.from({ length: count }, (_, i) => `a${i}=""`).join(" ")}/>`;
    const format = small({ unknown: "ignore" });
    expect(format.read(many(MAX_ATTRIBUTES))).toEqual([{}]);
    expect(message(() => format.read(many(MAX_ATTRIBUTES + 1)))).toContain(
      `has more than ${MAX_ATTRIBUTES} attributes`,
    );
  });

  it("is limited in records, lists in the documents included", () => {
    const format = loadXmlFormat({
      formatVersion: 1,
      format: "xml",
      root: "Doc",
      records: [{ path: "L", source: "l", fields: [A] }],
    });
    if (!isDescribedXml(format)) throw new Error("the format describes its documents");
    const file = bytes("<Doc><L/><L/></Doc>");
    expect(readXml(format, file, "f.xml", { maxRecords: 3 })).toEqual([{ l: [{}, {}] }]);
    expect(message(() => readXml(format, file, "f.xml", { maxRecords: 2 }))).toBe(
      "file f.xml, line 1, character 10, byte 9, /Doc/L: is record 3, and a file may have 2: split it",
    );
  });

  it("does not change the prototype of an object", () => {
    expect(problems({ fields: [{ path: "A", field: "__proto__.x" }] })[0]).toContain(
      "must NOT be valid",
    );
    const format = small({ unknown: "ignore" });
    expect(
      format.read('<Doc __proto__="1"><__proto__><x>1</x></__proto__><constructor/></Doc>'),
    ).toEqual([{}]);
    expect(({} as { x?: string }).x).toBeUndefined();
  });

  it("whatever its bytes, is read or refused with a position", () => {
    const format = loadXmlFormat(formatExample("despatches.xml.yaml"));
    if (!isDescribedXml(format)) throw new Error("the example describes its documents");
    const original = renderXml(format, [
      {
        documentType: "despatchAdvice",
        schemaVersion: 1,
        documentNumber: "DES-1",
        issueDate: "2030-10-20",
        parties: { supplier: { gln: "1" }, buyer: { gln: "2", name: "é" } },
        lines: [{ lineNumber: 1, quantity: { value: "1" } }],
      },
    ]);
    const edit = fc.tuple(
      fc.nat(),
      fc.constantFrom(..."<>/&;\"'= !?[]-x1\u0000é".split("")),
      fc.constantFrom("set", "insert", "delete", "cut"),
    );
    fc.assert(
      fc.property(fc.array(edit, { minLength: 1, maxLength: 4 }), (edits) => {
        let content = text(original);
        for (const [at, char, kind] of edits) {
          const i = at % (content.length + 1);
          const rest =
            kind === "insert" ? content.slice(i) : kind === "cut" ? "" : content.slice(i + 1);
          content = content.slice(0, i) + (kind === "set" || kind === "insert" ? char : "") + rest;
        }
        try {
          readXml(format, bytes(content), "f.xml");
        } catch (error) {
          expect(error).toBeInstanceOf(FormatError);
          expect((error as FormatError).position).toMatchObject({
            file: "f.xml",
            offset: expect.any(Number),
          });
        }
      }),
      { numRuns: 1000 },
    );
  });
});

describe("a described XML format, round trip", () => {
  it("gives back any document it can hold", () => {
    // Any text that XML can hold; a carriage return is written as a reference.
    const value = fc
      .string({ unit: "binary", minLength: 1, maxLength: 12 })
      .filter(
        (t) =>
          t.isWellFormed() &&
          !/[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/u.test(t),
      );
    const item = fc.record({ t: value, n: fc.integer() }, { requiredKeys: ["n"] });
    const document = fc.record(
      {
        id: value,
        a: value,
        items: fc.array(
          fc.record(
            { k: value, inner: fc.array(item, { minLength: 1, maxLength: 3 }) },
            { requiredKeys: ["k"] },
          ),
          { minLength: 1, maxLength: 3 },
        ),
      },
      { requiredKeys: ["id"] },
    );
    const options = fc.record({
      encoding: fc.constantFrom("utf-8", "windows-1252", "iso-8859-1", "iso-8859-15"),
      lineEnding: fc.constantFrom("lf", "crlf"),
      indent: fc.constantFrom(0, 2),
      missingValues: fc.constantFrom("omit", "empty"),
    });
    fc.assert(
      fc.property(fc.array(document, { maxLength: 3 }), options, (documents, chosen) => {
        const format = loadXmlFormat({
          formatVersion: 1,
          format: "xml",
          ...chosen,
          wrapper: "All/Docs",
          root: "p:Doc",
          namespace: "urn:x",
          namespaces: { p: "urn:p" },
          fields: [
            { path: "@p:id", field: "id" },
            { path: "H/A", field: "a" },
          ],
          records: [
            {
              path: "Items/Item",
              source: "items",
              fields: [{ path: "@k", field: "k" }],
              records: [
                {
                  path: "p:In",
                  source: "inner",
                  fields: [
                    { path: ".", field: "t" },
                    { path: "@n", field: "n", type: "integer" },
                  ],
                },
              ],
            },
          ],
        });
        if (!isDescribedXml(format)) throw new Error("the format describes its documents");
        expect(readXml(format, renderXml(format, documents))).toEqual(documents);
      }),
      { numRuns: 500 },
    );
  });
});

describe("an XML format that describes its documents", () => {
  it.each<[string, object, string]>([
    [
      "a path that is not one",
      { fields: [{ path: "A//B", field: "a" }] },
      '/fields/0/path "" is not the name of an element or attribute',
    ],
    [
      "an attribute in the middle",
      { fields: [{ path: "@a/B", field: "a" }] },
      '/fields/0/path "@a" is not the name of an element or attribute',
    ],
    [
      "a prefix nobody gave",
      { fields: [{ path: "p:A", field: "a" }] },
      "/fields/0/path p is not a prefix of namespaces",
    ],
    [
      "the same place twice",
      { fields: [A, { ...B, path: "A" }] },
      "/fields/1/path is already the place of another field",
    ],
    [
      "the same attribute twice",
      {
        fields: [
          { path: "@a", field: "a" },
          { path: "@a", field: "b" },
        ],
      },
      "/fields/1/path is already the place of another field",
    ],
    [
      "a value inside a value",
      { fields: [A, { ...B, path: "A/B" }] },
      "/fields/1/path goes through A, which holds a value",
    ],
    [
      "a value around a value",
      { fields: [{ ...A, path: "B/A" }, B] },
      "/fields/1/path holds other fields or records, not a value",
    ],
    [
      "the same field twice",
      { fields: [A, { path: "B", field: "a" }] },
      "/fields/1/field a is already given by /fields/0/field",
    ],
    [
      "a field inside another",
      { fields: [A, { path: "B", field: "a.b" }] },
      "/fields/1/field a.b overlaps a, given by /fields/0/field",
    ],
    [
      "a field in the place of a list",
      { fields: [A], records: [{ path: "L", source: "a", fields: [A] }] },
      "/records/0/source a is already given by /fields/0/field",
    ],
    [
      "a field of the document inside a record",
      { fields: [{ path: "L/A", field: "a" }], records: [{ path: "L", source: "l", fields: [B] }] },
      "/records/0/path is already the place of something else",
    ],
    [
      "a record that is empty",
      { records: [{ path: "L", source: "l" }] },
      "/records/0 has no fields and no records",
    ],
    [
      "a record that is an attribute",
      { records: [{ path: "@l", source: "l", fields: [A] }] },
      "/records/0/path is an attribute, which does not repeat",
    ],
    [
      "values of the file without a wrapper",
      { fields: [A], file: [B] },
      "/file needs a wrapper: the values of the file are outside the documents",
    ],
    [
      "a value of the file where the documents are",
      { wrapper: "W", fields: [A], file: [{ ...B, path: "Order" }] },
      "/root is already the place of a value of the file",
    ],
    [
      "rows told apart by nothing",
      { fields: [A], rows: { source: "rows", groupBy: ["b"] } },
      "/rows/groupBy/0 no field gives b",
    ],
    [
      "a root that is a path",
      { root: "W/Order", fields: [A] },
      "/root is one element: those around it go in the wrapper",
    ],
    [
      "both ways to describe",
      { fields: [A], names: { a: "A" } },
      "/names is for a format that writes documents as they are",
    ],
    [
      "an option without a description",
      { unknown: "ignore" },
      "/unknown needs the fields or records that describe a document",
    ],
    [
      "an option of a column",
      { fields: [{ ...A, scale: 2 }] },
      "/fields/0/scale applies to decimal columns only",
    ],
    [
      "a constant around spaces",
      { fields: [{ path: "A", value: " x" }] },
      "/fields/0/value starts or ends with a space, which a reader drops",
    ],
    [
      "a namespace of XML itself",
      { namespaces: { p: "http://www.w3.org/2000/xmlns/" }, fields: [A] },
      "/namespaces/p is not a namespace that a file can declare",
    ],
    [
      "a namespace with a space",
      { namespace: "urn: x", fields: [A] },
      "/namespace is not a namespace that a file can declare",
    ],
    [
      "a constant that XML cannot hold",
      { fields: [{ path: "A", value: "x\u0001" }] },
      "/fields/0/value holds a character that XML 1.0 does not allow",
    ],
    [
      "rows without an element around them",
      { fields: [A], rows: { source: "rows" } },
      "/rows needs a wrapper: a file of rows has an element around them",
    ],
    [
      "documents inside a value of the file",
      { wrapper: "W/Orders", fields: [A], file: [{ ...B, path: "Orders" }] },
      "/wrapper is already the place of a value of the file",
    ],
    [
      "a prefix of XML itself",
      { namespaces: { xmlns: "urn:x" }, fields: [A] },
      "/namespaces/xmlns is not a prefix a format can give",
    ],
    [
      "a name the encoding lacks",
      { encoding: "iso-8859-1", fields: [{ path: "Ω", field: "a" }] },
      '/fields/0/path "Ω" cannot be written in iso-8859-1',
    ],
    [
      "a prefix in a format that describes nothing",
      { root: "p:Doc" },
      "/root is the name of one element without a prefix, unless fields describe the file",
    ],
  ])("refuses %s", (_name, overrides, expected) => {
    expect(problems(overrides).join("\n")).toContain(expected);
  });

  it("says what a document lacks, where it is", () => {
    const format = small({
      records: [{ path: "L", source: "l", fields: [{ ...A, required: true }] }],
    });
    expect(message(() => format.write({ l: [{ a: "1" }, {}] }))).toBe(
      "document 1, column A, l[1].a: is required but missing",
    );
    expect(message(() => format.write({ l: [1] }))).toBe("document 1, l[0]: is not an object");
    expect(message(() => format.write({ a: "\u0001" }))).toContain(
      "document 1, column A, a: holds U+0001, which XML 1.0 does not allow",
    );
    expect(message(() => format.write({}, {}))).toBe(
      "without a wrapper element, an XML file holds one <Doc>, not several",
    );
  });
});
