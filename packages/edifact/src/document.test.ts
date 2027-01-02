import { describe, expect, it } from "vitest";
import {
  buildInterchange,
  type EnvelopeSettings,
  type MessageToBuild,
  writeInterchange,
} from "./build.ts";
import { type MessageDocument, readMessage } from "./document.ts";
import { parseInterchanges } from "./parser.ts";
import type { RegistryView } from "./registry.ts";
import { serializeData } from "./serialize.ts";
import { readSample, samples } from "./testing/corpus.ts";
import { corpusRegistries } from "./testing/corpus-registry.ts";
import type { Message } from "./tree.ts";
import { validate } from "./validate.ts";

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);

/** The messages of a file, groups included. */
function messagesOf(bytes: Uint8Array): Message[] {
  return parseInterchanges(bytes).interchanges.flatMap((interchange) =>
    interchange.items.flatMap((item) =>
      item.kind === "message"
        ? [item]
        : item.kind === "group"
          ? item.items.filter((inner): inner is Message => inner.kind === "message")
          : [],
    ),
  );
}

const ENVELOPE: EnvelopeSettings = {
  syntax: { identifier: "UNOC", version: 3 },
  sender: { id: "9520000000035", qualifier: "14" },
  recipient: { id: "9520000000011", qualifier: "14" },
  reference: "IC000900",
  preparedAt: "2030-10-15T08:30",
};

const message = (type: string, document: MessageDocument, release = "96A"): MessageToBuild => ({
  reference: "1",
  type,
  version: "D",
  release,
  agency: "UN",
  document,
});

/** Builds, writes and checks an interchange. */
function build(messages: MessageToBuild[], envelope = ENVELOPE, registries = corpusRegistries) {
  const bytes = serializeData(buildInterchange(envelope, messages, registries));
  // Written message by message, it is the same.
  expect(writeInterchange(envelope, messages, registries)).toEqual(bytes);
  const report = validate(bytes, { registries: [...registries] });
  expect(report.issues, text(bytes)).toEqual([]);
  return bytes;
}

/** The same, as text (for ASCII content). */
const built = (...args: Parameters<typeof build>): string => text(build(...args));

const ORDRSP = "ordrsp-d96a-s3-unoa-accepted";
const bodies = samples("valid").filter((name) => !name.startsWith("contrl"));

describe("readMessage", () => {
  it("lays a message out as the structure of its registry places it", () => {
    const [ordrsp] = messagesOf(readSample("valid", ORDRSP));
    const document = readMessage(ordrsp as Message, corpusRegistries);
    expect(document["interchange"]).toEqual({
      syntax: { identifier: "UNOA", version: "3" },
      sender: { id: "9520000000035", qualifier: "14" },
      recipient: { id: "9520000000011", qualifier: "14" },
      date: "301015",
      time: "0830",
      reference: "IC000108",
    });
    expect(document["message"]).toEqual({
      reference: "1",
      type: "ORDRSP",
      version: "D",
      release: "96A",
      agency: "UN",
      associationCode: "LBR001",
    });
    // A composite is an object of components, a simple element a string.
    // In D.96A the document number of BGM is a simple element; it is a composite from D.97A on.
    expect(document["BGM"]).toEqual({ e1: { c1: "231" }, e2: "ORS-0100", e3: "29" });
    expect(document["DTM"]).toEqual([
      { e1: { c1: "137", c2: "20301016", c3: "102" } },
      { e1: { c1: "2", c2: "20301022", c3: "102" } },
    ]);
    // A group occurrence holds its trigger; empty components and elements are left out.
    expect((document["SG3"] as MessageDocument[])[0]).toEqual({
      NAD: {
        e1: "BY",
        e2: { c1: "9520000000011", c3: "9" },
        e4: { c1: "SAMPLE RETAIL SA" },
        e5: { c1: "1 RUE FICTIVE" },
        e6: "EXEMPLEVILLE",
        e8: "00000",
        e9: "FR",
      },
    });
    // The group numbers are those of the directory: in the ORDRSP of D.96A, SG26 for the line and
    // SG30, inside it, for its price.
    expect((document["SG26"] as MessageDocument[])[1]).toEqual({
      LIN: { e1: "2", e2: "5", e3: { c1: "9520000010027", c2: "EN" } },
      QTY: [{ e1: { c1: "21", c2: "24", c3: "PCE" } }, { e1: { c1: "113", c2: "24", c3: "PCE" } }],
      SG30: [{ PRI: { e1: { c1: "AAA", c2: "2.50" } } }],
    });
    expect(document["UNS"]).toEqual({ e1: "S" });
  });

  it("gives an element that may repeat as an array, decoded with the character set", () => {
    const [desadv] = messagesOf(readSample("valid", "desadv-d01b-s4-unow-packaging-levels"));
    const document = readMessage(desadv as Message, corpusRegistries);
    const packages = document["SG10"] as MessageDocument[];
    // The free text of a level of the hierarchy, after its CPS, as D.01B places it.
    expect(packages[0]?.["FTX"]).toEqual([
      { e1: "AAI", e4: { c1: "Entrepôt de Łódź — quai n°7" }, e5: "FR" },
    ]);
    expect(packages[1]).toMatchObject({
      CPS: { e1: "2", e2: "1" },
      SG17: [{ LIN: { e1: "1", e3: { c1: "9520000010010", c2: "EN" } } }],
    });
    // The communication number of COM may repeat: an array, one object per repetition.
    const [orders] = messagesOf(readSample("valid", "orders-d01b-s4-unoc-repetition-separator"));
    const buyer = (readMessage(orders as Message, corpusRegistries)["SG2"] as MessageDocument[])[0];
    const contact = ((buyer as MessageDocument)["SG5"] as MessageDocument[])[0];
    expect(contact?.["COM"]).toEqual([
      {
        e1: [
          { c1: "0100000000", c2: "TE" },
          { c1: "orders@example.invalid", c2: "EM" },
          { c1: "FAX *1", c2: "FX" },
        ],
      },
    ]);
  });

  it("refuses a message no registry describes, and a segment out of place", () => {
    const [ordrsp] = messagesOf(readSample("valid", ORDRSP));
    expect(() => readMessage(ordrsp as Message, [])).toThrow(
      expect.objectContaining({ code: "NO_REGISTRY" }),
    );
    const bytes = encode(
      "UNB+UNOA:3+A+B+301015:0830+R'UNH+1+ORDRSP:D:96A:UN'BGM+231'UNS+S'LIN+1'UNT+5+1'UNZ+1+R'",
    );
    const [out] = messagesOf(bytes);
    expect(() => readMessage(out as Message, corpusRegistries)).toThrow(
      expect.objectContaining({
        code: "SEGMENT_OUT_OF_PLACE",
        message: expect.stringContaining("(LIN)"),
      }),
    );
  });
  it.each([
    ["an element past the last", "BGM+231+X+9+AA+BB"],
    ["a component past the last", "BGM+231::::EXTRA"],
    ["a component on a simple element", "BGM+231+X+9:EXTRA"],
  ])("refuses %s rather than lose it", (_label, bgm) => {
    const bytes = encode(
      `UNB+UNOA:3+A+B+301015:0830+R'UNH+1+ORDRSP:D:96A:UN'${bgm}'UNT+3+1'UNZ+1+R'`,
    );
    const [read] = messagesOf(bytes);
    expect(() => readMessage(read as Message, corpusRegistries)).toThrow(
      expect.objectContaining({ code: "UNEXPECTED_DATA" }),
    );
  });
});

describe("buildInterchange", () => {
  it.each(bodies)("builds back what it reads of %s, and the result is valid", (name) => {
    const original = messagesOf(readSample("valid", name));
    const documents = original.map((m) => readMessage(m, corpusRegistries));
    const first = documents[0] as MessageDocument;
    const header = first["interchange"] as Record<string, Record<string, string>>;
    const identity = first["message"] as Record<string, string>;
    const version = header["syntax"]?.["version"] === "4" ? 4 : 3;
    const { declared: _, ...separators } = (original[0] as Message).interchange.separators;
    const written = build(
      documents.map((document, i) => ({
        ...message(identity["type"] as string, document, identity["release"]),
        reference: String(i + 1),
      })),
      {
        ...ENVELOPE,
        syntax: { identifier: header["syntax"]?.["identifier"] as string, version },
        preparedAt: version === 4 ? "2030-10-20T08:30" : "2030-10-15T08:30",
        separators,
      },
    );
    const again = messagesOf(written).map((m) => readMessage(m, corpusRegistries));
    const body = (d: MessageDocument) =>
      Object.fromEntries(
        Object.entries(d).filter(([key]) => key !== "interchange" && key !== "message"),
      );
    expect(again.map(body)).toEqual(documents.map(body));
  });

  it("writes the envelope from the settings, with the counts and the references", () => {
    const document = {
      BGM: { e1: { c1: "231" }, e2: "ORS-1", e3: "29" },
      UNS: { e1: "S" },
    };
    expect(
      built([message("ORDRSP", document), { ...message("ORDRSP", document), reference: "2" }], {
        ...ENVELOPE,
        sender: { id: "SENDER", qualifier: "ZZ", routingAddress: "ROUTE" },
        recipient: { id: "RECEIVER" },
        applicationReference: "ORDRSP",
        acknowledgementRequest: true,
        test: true,
        lineBreak: "\n",
      }),
    ).toBe(
      [
        "UNA:+.? '",
        "UNB+UNOC:3+SENDER:ZZ:ROUTE+RECEIVER+301015:0830+IC000900++ORDRSP++1++1'",
        "UNH+1+ORDRSP:D:96A:UN'",
        "BGM+231+ORS-1+29'",
        "UNS+S'",
        "UNT+4+1'",
        "UNH+2+ORDRSP:D:96A:UN'",
        "BGM+231+ORS-1+29'",
        "UNS+S'",
        "UNT+4+2'",
        "UNZ+2+IC000900'",
        "",
      ].join("\n"),
    );
  });

  it("writes the longest values the settings of a flow may have, which the validator takes", () => {
    // The limits of contracts/flow/flow.schema.json.
    const limits = (version: 3 | 4): EnvelopeSettings => ({
      ...ENVELOPE,
      syntax: { identifier: "UNOC", version },
      sender: { id: "S".repeat(35), qualifier: "QUAL", routingAddress: "A".repeat(14) },
      recipient: { id: "É".repeat(35), qualifier: "QUAL", routingAddress: "B".repeat(14) },
      reference: "R".repeat(14),
      applicationReference: "P".repeat(14),
      acknowledgementRequest: true,
      test: true,
    });
    const order = messagesOf(readSample("valid", ORDRSP))[0] as Message;
    for (const version of [3, 4] as const) {
      // `build` expects no issue, not even a warning.
      build([message("ORDRSP", readMessage(order, corpusRegistries))], limits(version));
    }
  });

  it("orders the segments as the structure does, whatever the order of the properties", () => {
    const document = {
      UNS: { e1: "S" },
      SG26: [
        {
          SG30: { PRI: { e1: { c1: "AAA", c2: "1.00" } } },
          QTY: { e1: { c1: "21", c2: "1" } },
          LIN: { e1: 1 },
        },
      ],
      SG3: { NAD: { e1: "BY", e2: { c1: "9520000000011", c3: "9" } } },
      BGM: { e1: { c1: "231" } },
    };
    const written = built([{ ...message("ORDRSP", document), associationCode: "EAN005" }], {
      ...ENVELOPE,
      syntax: { identifier: "UNOW", version: 4 },
      una: false,
    });
    expect(written).toBe(
      "UNB+UNOW:4+9520000000035:14+9520000000011:14+20301015:0830+IC000900'" +
        "UNH+1+ORDRSP:D:96A:UN:EAN005'BGM+231'NAD+BY+9520000000011::9'" +
        "LIN+1'QTY+21:1'PRI+AAA:1.00'UNS+S'UNT+8+1'UNZ+1+IC000900'",
    );
  });

  it("writes repetitions and escapes the service characters", () => {
    const document = {
      BGM: { e1: { c1: "220" } },
      SG2: [
        {
          NAD: { e1: "BY" },
          SG5: [
            {
              CTA: { e1: "IC" },
              COM: [
                {
                  e1: [
                    { c1: "ONE+TWO", c2: "TE" },
                    { c1: "THREE?", c2: "EM" },
                  ],
                },
              ],
            },
          ],
        },
      ],
      UNS: { e1: "S" },
    };
    const written = built([message("ORDERS", document, "01B")], {
      ...ENVELOPE,
      syntax: { identifier: "UNOC", version: 4 },
    });
    expect(written).toContain("COM+ONE?+TWO:TE*THREE??:EM'");
  });

  it("writes numbers with the decimal mark of the envelope, and reads them back with a point", () => {
    const document = {
      BGM: { e1: { c1: "220" }, e2: "PO-0042" },
      SG25: [
        {
          LIN: { e1: "1" },
          IMD: [{ e1: "F", e3: { c4: "BISCUITS, 200G" } }],
          QTY: [{ e1: { c1: "21", c2: "12.5", c3: "KGM" } }],
          SG28: [{ PRI: { e1: { c1: "AAA", c2: "-1.25" } } }],
        },
      ],
      UNS: { e1: "S" },
    };
    const comma = {
      component: 0x3a,
      element: 0x2b,
      decimalMark: 0x2c,
      release: 0x3f,
      repetition: null,
      terminator: 0x27,
    };
    const written = built([message("ORDERS", document)], { ...ENVELOPE, separators: comma });
    expect(written).toContain("UNA:+,? '");
    expect(written).toContain("PRI+AAA:-1,25'");
    // Only data elements of type n change: a quantity of type an in this registry, and text, stay.
    expect(written).toContain("QTY+21:12.5:KGM'");
    expect(written).toContain("IMD+F++:::BISCUITS, 200G'");

    const [read] = messagesOf(encode(written));
    const back = readMessage(read as Message, corpusRegistries) as Record<string, unknown>;
    const line = (back["SG25"] as Record<string, unknown>[])[0] as Record<string, unknown>;
    expect(line["QTY"]).toEqual([{ e1: { c1: "21", c2: "12.5", c3: "KGM" } }]);
    expect(line["SG28"]).toEqual([{ PRI: { e1: { c1: "AAA", c2: "-1.25" } } }]);
    expect(line["IMD"]).toEqual([{ e1: "F", e3: { c4: "BISCUITS, 200G" } }]);
    // With a point as decimal mark, nothing changes.
    expect(built([message("ORDERS", document)])).toContain("PRI+AAA:-1.25'");
  });

  it.each([
    ["012", "12"],
    ["02.50", "2.50"],
    ["24.", "24"],
    [".5", "0.5"],
    ["-.5", "-0.5"],
    ["-0012.3400", "-12.3400"],
    ["000", "0"],
    ["0.50", "0.50"],
    ["-1.25", "-1.25"],
  ])("reads the number %s as %s, the form of a canonical decimal (#534)", (written, read) => {
    const priced = (price: string) => ({
      BGM: { e1: { c1: "220" }, e2: "PO-0042" },
      SG25: [{ LIN: { e1: "1" }, SG28: [{ PRI: { e1: { c1: "AAA", c2: price } } }] }],
      UNS: { e1: "S" },
    });
    const comma = {
      component: 0x3a,
      element: 0x2b,
      decimalMark: 0x2c,
      release: 0x3f,
      repetition: null,
      terminator: 0x27,
    };
    for (const text of [
      built([message("ORDERS", priced(written))]),
      built([message("ORDERS", priced(written))], { ...ENVELOPE, separators: comma }),
    ]) {
      const [one] = messagesOf(encode(text));
      const back = readMessage(one as Message, corpusRegistries) as Record<string, unknown>;
      const line = (back["SG25"] as Record<string, unknown>[])[0] as Record<string, unknown>;
      expect(line["SG28"]).toEqual([{ PRI: { e1: { c1: "AAA", c2: read } } }]);
    }
  });

  it("names the second place of a tag in one group TAG_2", () => {
    const registry: RegistryView = {
      ...(corpusRegistries[0] as RegistryView),
      messages: {
        TWICE: {
          nodes: [
            { kind: "segment", tag: "BGM", status: "M", maxOccurs: 1 },
            { kind: "segment", tag: "UNS", status: "M", maxOccurs: 1 },
            { kind: "group", id: "SG1", status: "C", maxOccurs: 9, trigger: { tag: "LIN" } },
            { kind: "segment", tag: "UNS", status: "M", maxOccurs: 1 },
          ],
        },
      },
    };
    const document = {
      BGM: { e1: { c1: "1" } },
      UNS: { e1: "D" },
      SG1: [{ LIN: { e1: "1" } }],
      UNS_2: { e1: "S" },
    };
    const written = built([message("TWICE", document)], ENVELOPE, [registry]);
    expect(written).toContain("BGM+1'UNS+D'LIN+1'UNS+S'UNT+6+1'");
    const [read] = messagesOf(encode(written));
    expect(readMessage(read as Message, [registry])).toMatchObject(document);
  });

  it("keeps a trigger and the same tag after it apart (DTM, DTM_2)", () => {
    const registry: RegistryView = {
      ...(corpusRegistries[0] as RegistryView),
      messages: {
        DATES: {
          nodes: [
            { kind: "segment", tag: "BGM", status: "M", maxOccurs: 1 },
            {
              kind: "group",
              id: "SG1",
              status: "C",
              maxOccurs: 9,
              trigger: { tag: "DTM" },
              nodes: [{ kind: "segment", tag: "DTM", status: "C", maxOccurs: 3 }],
            },
          ],
        },
      },
    };
    const document = {
      BGM: { e1: { c1: "1" } },
      SG1: [
        {
          DTM: { e1: { c1: "137", c2: "20301015" } },
          DTM_2: [{ e1: { c1: "2", c2: "20301016" } }, { e1: { c1: "3", c2: "20301017" } }],
        },
      ],
    };
    const written = built([message("DATES", document)], ENVELOPE, [registry]);
    expect(written).toContain("DTM+137:20301015'DTM+2:20301016'DTM+3:20301017'UNT+6+1'");
    const [read] = messagesOf(encode(written));
    expect(readMessage(read as Message, [registry])).toMatchObject(document);
  });

  it("writes a message of 150,000 segments", () => {
    const lines = Array.from({ length: 50_000 }, (_, i) => ({
      LIN: { e1: String(i + 1) },
      QTY: { e1: { c1: "21", c2: "1" } },
      SG30: { PRI: { e1: { c1: "AAA", c2: "1.00" } } },
    }));
    const data = buildInterchange(ENVELOPE, [message("ORDRSP", { SG26: lines })], corpusRegistries);
    expect(data.segments.length).toBe(150_004);
    expect(data.segments.at(-2)).toEqual({ tag: "UNT", elements: ["150002", "1"] });
  });

  it("writes many messages one at a time: each document is read once, when its turn comes", () => {
    const events: string[] = [];
    const messages = Array.from({ length: 50 }, (_, i): MessageToBuild => {
      const number = String(i + 1);
      return {
        ...message("ORDRSP", {}),
        reference: number,
        get document() {
          events.push(`document ${number}`);
          // An accessor is a value like any other for who writes the document.
          const BGM = {
            e1: { c1: "231" },
            get e2() {
              events.push(`written ${number}`);
              return `R${number}`;
            },
          };
          return { BGM, UNS: { e1: "S" } };
        },
      };
    });
    const bytes = writeInterchange(ENVELOPE, messages, corpusRegistries);
    expect(events).toEqual(
      messages.flatMap(({ reference }) => [`document ${reference}`, `written ${reference}`]),
    );
    expect(messagesOf(bytes)).toHaveLength(50);
    expect(text(bytes)).toContain("UNH+50+ORDRSP:D:96A:UN'BGM+231+R50'UNS+S'UNT+4+50'UNZ+50+");
    // And an error still says which message it is in.
    const last = messages.length - 1;
    messages[last] = { ...message("ORDRSP", { XXX: {} }), reference: "50" };
    expect(() => writeInterchange(ENVELOPE, messages, corpusRegistries)).toThrow(
      "messages[49].XXX: is not a segment or group at this place",
    );
  });

  it("leaves out empty values, as readMessage does", () => {
    const document = {
      BGM: { e1: { c1: "231" }, e3: "" },
      SG26: [{ LIN: { e1: "1", e3: { c1: "", c2: "" } } }],
      UNS: { e1: "S" },
    };
    expect(built([message("ORDRSP", document)])).toContain("BGM+231'LIN+1'UNS+S'");
    const party = (com: unknown) => ({
      BGM: { e1: { c1: "220" } },
      SG2: [{ NAD: { e1: "BY" }, SG5: [{ CTA: { e1: "IC" }, COM: [com] }] }],
      UNS: { e1: "S" },
    });
    const syntax4 = { ...ENVELOPE, syntax: { identifier: "UNOC", version: 4 as const } };
    const repeated = party({ e1: [{}, { c1: "Y", c2: "TE" }] });
    expect(built([message("ORDERS", repeated, "01B")], syntax4)).toContain("CTA+IC'COM+Y:TE'");
  });

  it.each([
    ["an unknown segment", { BGN: {} }, "UNKNOWN_PROPERTY", "BGN"],
    ["an element past the last", { BGM: { e5: "1" } }, "UNKNOWN_PROPERTY", "BGM.e5"],
    ["a component past the last", { BGM: { e1: { c5: "1" } } }, "UNKNOWN_PROPERTY", "BGM.e1.c5"],
    ["text for a composite", { BGM: { e1: "231" } }, "INVALID_VALUE", "BGM.e1"],
    [
      "a list for an element that does not repeat",
      { BGM: { e3: ["1", "2"] } },
      "INVALID_VALUE",
      "BGM.e3",
    ],
    ["a number with decimals", { BGM: { e3: 1.5 } }, "INVALID_VALUE", "BGM.e3"],
    [
      "a group without its trigger",
      { SG26: [{ QTY: { e1: { c1: "21" } } }] },
      "MISSING_TRIGGER",
      "SG26[0]",
    ],
    ["a segment that is not an object", { UNS: "S" }, "INVALID_VALUE", "UNS"],
    ["a date for a segment", { UNS: new Date(0) }, "INVALID_VALUE", "UNS"],
    ["a document that is not an object", null, "INVALID_VALUE", ""],
  ])("refuses %s, with the path", (_label, document, code, path) => {
    expect(() =>
      buildInterchange(
        ENVELOPE,
        [message("ORDRSP", document as MessageDocument)],
        corpusRegistries,
      ),
    ).toThrow(expect.objectContaining({ code, path }));
  });

  it("says which message is wrong, and refuses a directory with no registry or a bad date", () => {
    const good = message("ORDRSP", { BGM: { e1: { c1: "231" } } });
    expect(() =>
      buildInterchange(ENVELOPE, [good, message("ORDRSP", { BGM: { e9: "1" } })], corpusRegistries),
    ).toThrow(expect.objectContaining({ code: "UNKNOWN_PROPERTY", path: "messages[1].BGM.e9" }));
    expect(() =>
      buildInterchange(ENVELOPE, [{ ...good, release: "99B" }], corpusRegistries),
    ).toThrow("no registry describes the directory D.99B (UN)");
    expect(() =>
      buildInterchange({ ...ENVELOPE, preparedAt: "15/10/2030" }, [good], corpusRegistries),
    ).toThrow(expect.objectContaining({ code: "INVALID_VALUE", path: "preparedAt" }));
  });
  it.each([
    ["a date that does not exist", { preparedAt: "2030-02-30T08:30" }, "preparedAt"],
    ["an hour that does not exist", { preparedAt: "2030-10-15T24:00" }, "preparedAt"],
    ["an empty interchange reference", { reference: "" }, "reference"],
    ["an empty sender", { sender: { id: "" } }, "sender.id"],
    [
      "an unknown syntax identifier",
      { syntax: { identifier: "UNOZ", version: 3 as const } },
      "syntax",
    ],
  ])("refuses an envelope with %s", (_label, change, path) => {
    const good = message("ORDRSP", { BGM: { e1: { c1: "231" } } });
    expect(() => buildInterchange({ ...ENVELOPE, ...change }, [good], corpusRegistries)).toThrow(
      expect.objectContaining({ code: "INVALID_VALUE", path }),
    );
  });
});
