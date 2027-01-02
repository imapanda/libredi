import { describe, expect, it } from "vitest";
import {
  acknowledge,
  type IssueCode,
  parseInterchanges,
  parseMessages,
  type RegistryView,
  readContrl,
  readMessage,
  type ValidationIssue,
  validate,
} from "./index.ts";
import { readSample } from "./testing/corpus.ts";
import { corpusRegistries } from "./testing/corpus-registry.ts";
import { bytesOf, textOf } from "./testing/helpers.ts";

/*
 * The data of the segments that wrap the messages, and how interchanges, groups and messages stand
 * together: what ISO 9735 itself defines, and that no registry is needed for.
 */

const SOUND = {
  UNB: "UNB+UNOB:3+SENDER:14+RECEIVER:14+301015:0830+REF1",
  UNG: "UNG+ORDERS+A:14+B:14+301015:0830+G1+UN+D:96A",
  UNH: "UNH+1+ORDERS:D:96A:UN",
  BGM: "BGM+220+X",
  UNT: "UNT+3+1",
  UNE: "UNE+1+G1",
  UNZ: "UNZ+1+REF1",
} as const;
type Tag = keyof typeof SOUND;

/** One interchange with one group and one message, some of its segments written otherwise. */
function interchange(changed: Partial<Record<Tag, string>> = {}, una = ""): string {
  // The date of the group is written as the version of the interchange writes it.
  const ung = /^UNB\+\w+:4/.test(changed.UNB ?? "")
    ? SOUND.UNG.replace("301015", "20301015")
    : SOUND.UNG;
  const segments = { ...SOUND, UNG: ung, ...changed };
  return `${una}${(Object.keys(SOUND) as Tag[]).map((tag) => `${segments[tag]}'`).join("\n")}`;
}

const issuesOf = (input: string): readonly ValidationIssue[] => validate(bytesOf(input)).issues;
const codesOf = (input: string): IssueCode[] => issuesOf(input).map((issue) => issue.code);

/** The segment with the value at a place: elements and components are added as far as it. */
function put(segment: string, element: number, component: number, value: string): string {
  const [tag, ...elements] = segment.split("+") as [string, ...string[]];
  while (elements.length < element) {
    elements.push("");
  }
  const components = (elements[element - 1] as string).split(":");
  while (components.length < component) {
    components.push("");
  }
  components[component - 1] = value;
  elements[element - 1] = components.join(":");
  return [tag, ...elements].join("+");
}

/** The value of `length` characters that the other segments repeat too, where they must. */
function withValue(tag: Tag, element: number, component: number, value: string): string {
  const changed: Partial<Record<Tag, string>> = {
    [tag]: put(SOUND[tag], element, component, value),
  };
  const repeated: [Tag, number, Tag][] = [
    ["UNB", 5, "UNZ"],
    ["UNG", 5, "UNE"],
    ["UNH", 1, "UNT"],
  ];
  for (const [opening, at, closing] of repeated) {
    if (tag === opening && element === at) {
      changed[closing] = put(SOUND[closing], 2, 1, value);
    }
  }
  return interchange(changed);
}

describe("the length of a value of an envelope segment", () => {
  // [segment, element, component (0 for a simple data element), the most characters, severity]. An
  // error for what names something, which another system would cut; a warning for the rest.
  const places: [Tag, number, number, number, "error" | "warning"][] = [
    ["UNB", 2, 1, 35, "error"],
    ["UNB", 2, 2, 4, "error"],
    ["UNB", 2, 3, 35, "warning"],
    ["UNB", 3, 1, 35, "error"],
    ["UNB", 3, 2, 4, "error"],
    ["UNB", 3, 3, 35, "warning"],
    ["UNB", 5, 0, 14, "error"],
    ["UNB", 6, 1, 14, "warning"],
    ["UNB", 7, 0, 14, "warning"],
    ["UNB", 10, 0, 35, "warning"],
    ["UNG", 1, 0, 6, "warning"],
    ["UNG", 2, 1, 35, "error"],
    ["UNG", 2, 2, 4, "error"],
    ["UNG", 3, 1, 35, "error"],
    ["UNG", 5, 0, 14, "error"],
    ["UNG", 6, 0, 3, "warning"],
    ["UNG", 7, 1, 3, "warning"],
    ["UNG", 7, 2, 3, "warning"],
    ["UNG", 7, 3, 6, "warning"],
    ["UNG", 8, 0, 14, "warning"],
    ["UNH", 1, 0, 14, "error"],
    ["UNH", 2, 1, 6, "error"],
    ["UNH", 2, 2, 3, "error"],
    ["UNH", 2, 3, 3, "error"],
    ["UNH", 2, 4, 3, "error"],
    ["UNH", 2, 5, 6, "warning"],
    ["UNH", 3, 0, 35, "warning"],
  ];

  it.each(places)(
    "%s element %i component %i: %i characters, and more is told (%s)",
    (...place) => {
      const [tag, e, c, max, severity] = place;
      expect(codesOf(withValue(tag, e, c || 1, "X".repeat(max)))).toEqual([]);
      // Where another segment repeats it, it is told once, where it is first.
      const long = withValue(tag, e, c || 1, "X".repeat(max + 1));
      expect(issuesOf(long)).toMatchObject([
        {
          code: "VALUE_TOO_LONG",
          severity,
          layer: "envelope",
          position: { tag, element: e, component: c === 0 ? null : c, repetition: null },
          offset: long.indexOf("X".repeat(max + 1)),
          expected: `${max} characters`,
          found: `${max + 1} characters`,
        },
      ]);
    },
  );

  it("stays an error for a name when a partner's rule lets long values through", () => {
    const [registry] = corpusRegistries;
    const overrides = [
      {
        directory: registry?.directory as RegistryView["directory"],
        severity: { VALUE_TOO_LONG: "off" },
      } as const,
    ];
    const left = (text: string) =>
      validate(bytesOf(text), { overrides }).issues.map((i) => [i.code, i.severity]);
    expect(left(withValue("UNB", 5, 1, "X".repeat(15)))).toEqual([["VALUE_TOO_LONG", "error"]]);
    expect(left(withValue("UNB", 7, 1, "X".repeat(15)))).toEqual([]);
  });

  it("counts characters, not bytes", () => {
    const utf8 = (reference: string) =>
      validate(
        new Uint8Array(
          Buffer.from(
            interchange({
              UNB: `UNB+UNOW:4+SENDER:14+RECEIVER:14+20301015:0830+${reference}`,
              UNZ: `UNZ+1+${reference}`,
            }),
          ),
        ),
      ).issues.map((issue) => issue.code);
    expect(utf8("É".repeat(14))).toEqual([]);
    expect(utf8("\u{1F600}".repeat(14))).toEqual([]);
    expect(utf8("É".repeat(15))).toEqual(["VALUE_TOO_LONG"]);
  });

  it("is checked in the status of a transfer too, which UNH has for messages sent in parts", () => {
    const unh = (status: string) => interchange({ UNH: `${SOUND.UNH}+CAR+${status}` });
    expect(codesOf(unh("1:C"))).toEqual([]);
    expect(codesOf(unh("12"))).toEqual([]);
    expect(issuesOf(unh("123:C"))).toMatchObject([
      { code: "VALUE_TOO_LONG", severity: "warning", position: { element: 4, component: 1 } },
    ]);
    expect(issuesOf(unh("X:1"))).toMatchObject([
      { code: "INVALID_DATA_TYPE", severity: "warning", position: { element: 4, component: 1 } },
      { code: "INVALID_DATA_TYPE", severity: "warning", position: { element: 4, component: 2 } },
    ]);
  });

  it("is not that of a count, which is compared with what was counted", () => {
    expect(codesOf(interchange({ UNZ: "UNZ+0000001+REF1" }))).toEqual([]);
    expect(codesOf(interchange({ UNZ: "UNZ+1000000000001+REF1" }))).toEqual(["UNZ_COUNT_MISMATCH"]);
  });
});

describe("a value where an envelope segment has no place for it", () => {
  it.each([
    ["UNB", 11, 1],
    ["UNG", 8, 1],
    ["UNH", 7, 4],
    ["UNT", 2, 1],
    ["UNE", 2, 1],
    ["UNZ", 2, 1],
  ] as const)("%s has %i elements", (tag, elements, components) => {
    // The separators alone say nothing.
    const padded = `${SOUND[tag]}${"+".repeat(20)}`;
    expect(codesOf(interchange({ [tag]: padded }))).toEqual([]);
    const text = interchange({ [tag]: put(SOUND[tag], elements + 1, 1, "XTRA") });
    expect(issuesOf(text)).toMatchObject([
      {
        code: "UNEXPECTED_ELEMENT",
        severity: "error",
        layer: "envelope",
        position: { tag, element: elements + 1, component: null },
        offset: text.indexOf("XTRA"),
      },
    ]);
    // Nor does an element with its separators and nothing between them.
    expect(codesOf(interchange({ [tag]: put(SOUND[tag], elements + 1, 3, "") }))).toEqual([]);
    if (components > 1) {
      const last = interchange({ [tag]: put(SOUND[tag], elements, 1, "XTRA") });
      expect(codesOf(last)).toEqual([]);
    }
  });

  it.each([
    ["UNB", 2, 5],
    ["UNB", 4, 3],
    ["UNB", 5, 2],
    ["UNG", 2, 3],
    ["UNG", 7, 4],
    ["UNH", 1, 2],
    ["UNH", 2, 8],
    ["UNT", 1, 2],
    ["UNT", 2, 2],
    ["UNE", 2, 2],
    ["UNZ", 2, 2],
  ] as const)("%s element %i has no component %i", (tag, element, component) => {
    const text = interchange({ [tag]: put(SOUND[tag], element, component, "XTRA") });
    expect(issuesOf(text)).toMatchObject([
      {
        code: "UNEXPECTED_COMPONENT",
        severity: "error",
        layer: "envelope",
        position: { tag, element, component },
        offset: text.indexOf("XTRA"),
      },
    ]);
  });
});

describe("a data element of an envelope segment that is repeated", () => {
  // `UNA:+.?*'` before an interchange of version 3: some senders declare the asterisk in every
  // version, and a name that holds one is then cut in two.
  const text = (version: string, date: string) =>
    interchange(
      { UNB: `UNB+UNOB:${version}+ACME*CO:14+RECEIVER:14+${date}:0830+REF1` },
      "UNA:+.?*'",
    );

  it("is an error in every version, and not read as its first value", () => {
    expect(issuesOf(text("3", "301015"))).toMatchObject([
      {
        code: "REPETITION_NOT_ALLOWED",
        layer: "envelope",
        position: { segment: 1, tag: "UNB", element: 2, component: null, repetition: 2 },
        offset: text("3", "301015").indexOf("CO:14"),
        found: "3",
      },
    ]);
    expect(issuesOf(text("2", "301015"))[0]).toMatchObject({
      code: "REPETITION_NOT_ALLOWED",
      message: expect.stringContaining("2"),
    });
    expect(issuesOf(text("4", "20301015"))).toMatchObject([
      { code: "ELEMENT_REPEATED_TOO_OFTEN", position: { element: 2, repetition: 2 } },
    ]);
  });

  it("rejects the interchange in its CONTRL", () => {
    const [answer] = acknowledge(bytesOf(text("3", "301015")), {
      reference: "C1",
      always: true,
    }).interchanges;
    expect(answer?.outcome).toBe("rejected");
  });
});

describe("the date and time of preparation", () => {
  const withDate = (version: string, at: string) =>
    interchange({ UNB: `UNB+UNOB:${version}+SENDER:14+RECEIVER:14+${at}+REF1` });

  it.each([
    ["3", "301015:0830"],
    ["3", "280229:2359"],
    ["1", "991231:0000"],
    ["2", "000101:0000"],
    ["4", "20301015:0830"],
    ["4", "20280229:0000"],
  ])("version %s: %s is one", (version, at) => {
    expect(codesOf(withDate(version, at))).toEqual([]);
  });

  it.each([
    ["3", "20301015:0830", 1, "YYMMDD", "20301015"],
    ["4", "301015:0830", 1, "CCYYMMDD", "301015"],
    ["3", "301315:0830", 1, "YYMMDD", "301315"],
    ["3", "300230:0830", 1, "YYMMDD", "300230"],
    ["4", "20290229:0830", 1, "CCYYMMDD", "20290229"],
    ["3", "301000:0830", 1, "YYMMDD", "301000"],
    ["3", "301015:2400", 2, "HHMM", "2400"],
    ["3", "301015:0860", 2, "HHMM", "0860"],
    ["3", "301015:083000", 2, "HHMM", "083000"],
  ])(
    "version %s: %s is flagged, and the file is read",
    (version, at, component, expected, found) => {
      const text = withDate(version, at);
      const report = validate(bytesOf(text));
      expect(report.valid).toBe(true);
      expect(report.issues).toMatchObject([
        {
          code: "INVALID_DATE_TIME",
          severity: "warning",
          layer: "envelope",
          position: { segment: 1, tag: "UNB", element: 4, component },
          offset: text.indexOf(found),
          expected,
          found,
        },
      ]);
      expect(report.issues[0]?.message).toContain(found);
    },
  );

  it("is not judged by a version that is not known", () => {
    // `3A` is no version: the date could be of either.
    for (const at of ["301015:0830", "20301015:0830"]) {
      expect(codesOf(withDate("3A", at))).toEqual(["UNSUPPORTED_SYNTAX_VERSION"]);
    }
  });

  it("is flagged when it is not of digits, and checked in UNG too", () => {
    expect(issuesOf(withDate("3", "OCT15:AM"))).toMatchObject([
      { code: "INVALID_DATA_TYPE", severity: "warning", position: { element: 4, component: 1 } },
      { code: "INVALID_DATA_TYPE", severity: "warning", position: { element: 4, component: 2 } },
    ]);
    expect(issuesOf(interchange({ UNG: put(SOUND.UNG, 4, 1, "309999") }))).toMatchObject([
      { code: "INVALID_DATE_TIME", position: { segment: 2, tag: "UNG", element: 4, component: 1 } },
    ]);
  });
});

describe("flags of UNB", () => {
  const summaryOf = (unb: string) => {
    const report = validate(bytesOf(interchange({ UNB: unb })), { summary: true });
    return {
      codes: report.issues.map((i) => `${i.severity} ${i.code}`),
      ...report.interchanges[0],
    };
  };

  it("tell a test interchange, whatever the kind of test", () => {
    expect(summaryOf(SOUND.UNB).testIndicator).toBe(false);
    expect(summaryOf(put(SOUND.UNB, 11, 1, "0"))).toMatchObject({
      testIndicator: false,
      codes: [],
    });
    for (const indicator of ["1", "2", "5"]) {
      expect(summaryOf(put(SOUND.UNB, 11, 1, indicator))).toMatchObject({
        testIndicator: true,
        codes: [],
      });
    }
    // Not what the syntax allows: a T is a test all the same, and the P of production is not.
    for (const [letter, testIndicator] of [
      ["T", true],
      ["P", false],
      ["N", false],
      ["9", false],
    ] as const) {
      expect(summaryOf(put(SOUND.UNB, 11, 1, letter)), letter).toMatchObject({
        testIndicator,
        codes: letter === "9" ? [] : ["warning INVALID_DATA_TYPE"],
      });
    }
  });

  it("mark the CONTRL of a test interchange as a test, and no other", () => {
    const unbOf = (unb: string, test?: boolean) => {
      const [answer] = acknowledge(bytesOf(interchange({ UNB: unb })), {
        reference: "C1",
        always: true,
        now: new Date("2030-10-15T08:30Z"),
        ...(test === undefined ? {} : { test }),
      }).interchanges;
      const contrl = answer?.contrl as Uint8Array;
      expect(validate(contrl).issues).toEqual([]);
      return textOf(contrl).split("\n")[1];
    };
    const plain = "UNB+UNOB:3+RECEIVER:14+SENDER:14+301015:0830+C1";
    expect(unbOf(SOUND.UNB)).toBe(`${plain}'`);
    expect(unbOf(put(SOUND.UNB, 11, 1, "1"))).toBe(`${plain}++++++1'`);
    expect(unbOf(SOUND.UNB, true)).toBe(`${plain}++++++1'`);
    // A test is never answered as if it were real.
    expect(unbOf(put(SOUND.UNB, 11, 1, "1"), false)).toBe(`${plain}++++++1'`);
  });

  it("ask for an acknowledgement with 1 only, and say when they are something else", () => {
    expect(summaryOf(put(SOUND.UNB, 9, 1, "1")).acknowledgementRequest).toBe(true);
    expect(summaryOf(put(SOUND.UNB, 9, 1, "0")).acknowledgementRequest).toBe(false);
    expect(summaryOf(put(SOUND.UNB, 9, 1, "Y"))).toMatchObject({
      acknowledgementRequest: false,
      codes: ["warning INVALID_DATA_TYPE"],
    });
  });
});

describe("groups", () => {
  const message = (n: number) => `UNH+${n}+ORDERS:D:96A:UN'BGM+220+X'UNT+3+${n}'`;
  const group = (reference: string, ...messages: string[]) =>
    `UNG+ORDERS+A:14+B:14+301015:0830+${reference}+UN+D:96A'${messages.join("")}UNE+${messages.length}+${reference}'`;
  const file = (count: number, ...parts: string[]) =>
    `${SOUND.UNB}'${parts.join("")}UNZ+${count}+REF1'`;

  it("hold any number of messages, and UNZ counts the groups", () => {
    expect(codesOf(file(1, group("G1", message(1), message(2), message(3))))).toEqual([]);
    expect(codesOf(file(2, group("G1", message(1)), group("G2", message(1), message(2))))).toEqual(
      [],
    );
    expect(codesOf(file(3, group("G1", message(1)), group("G2", message(1), message(2))))).toEqual([
      "UNZ_COUNT_MISMATCH",
    ]);
  });

  it("need only their reference in syntax version 4", () => {
    const text = (version: string, date: string) =>
      `UNB+UNOB:${version}+SENDER:14+RECEIVER:14+${date}:0830+REF1'UNG+++++G1'${message(1)}UNE+1+G1'UNZ+1+REF1'`;
    expect(codesOf(text("4", "20301015"))).toEqual([]);
    expect(codesOf(text("3", "301015"))).toEqual(Array(6).fill("MISSING_MANDATORY_ELEMENT"));
  });

  it("do not stand next to messages that are in none: no count would tell of those", () => {
    for (const [text, segment, tag] of [
      [file(1, group("G1", message(1)), message(2)), 7, "UNH"],
      [file(1, message(1), group("G1", message(2))), 5, "UNG"],
      [file(1, message(1), group("G1", message(2)), message(3), group("G2", message(4))), 5, "UNG"],
    ] as const) {
      const report = validate(bytesOf(text), { summary: true });
      const mixed = report.issues.filter((issue) => issue.code === "GROUPS_AND_MESSAGES_MIXED");
      // Once per interchange, and about the interchange.
      expect(mixed, text).toMatchObject([
        { severity: "error", layer: "envelope", position: { segment, tag, element: null } },
      ]);
      expect(report.interchanges[0]?.firstError?.code).toBe("GROUPS_AND_MESSAGES_MIXED");
      expect(report.interchanges[0]?.messages.every((m) => m.errorCount === 0)).toBe(true);
    }
  });
});

describe("an interchange rejected for the data of its envelope", () => {
  it("is answered by a CONTRL that is valid itself, with what fits of a value that is too long", () => {
    const long = (n: number) => "L".repeat(n);
    // Its end is a question mark: the first characters alone could be another reference, or name
    // another partner.
    for (const [changed, uci] of [
      [
        { UNB: put(SOUND.UNB, 5, 1, long(15)), UNZ: `UNZ+1+${long(15)}` },
        `UCI+${long(13)}??+SENDER:14+RECEIVER:14+4+39+UNB+6'`,
      ],
      [
        // The place of the character that needs a release character counts for one.
        { UNB: put(SOUND.UNB, 5, 1, `A?+${long(13)}`), UNZ: `UNZ+1+A?+${long(13)}` },
        `UCI+A?+${long(11)}??+SENDER:14+RECEIVER:14+4+39+UNB+6'`,
      ],
      [
        { UNB: put(SOUND.UNB, 2, 1, long(50)) },
        `UCI+REF1+${long(34)}??:14+RECEIVER:14+4+39+UNB+3:1'`,
      ],
      // An error at a simple data element names no component, even for one that is too many.
      [{ UNB: put(SOUND.UNB, 5, 2, "XTRA") }, "UCI+REF1+SENDER:14+RECEIVER:14+4+16+UNB+6'"],
    ] as const) {
      const [answer] = acknowledge(bytesOf(interchange(changed)), {
        reference: "C1",
        always: true,
      }).interchanges;
      expect(answer?.outcome).toBe("rejected");
      expect(answer?.summary.errorCount).toBe(1);
      const contrl = answer?.contrl as Uint8Array;
      expect(textOf(contrl)).toContain(uci);
      expect(validate(contrl).issues).toEqual([]);
    }
  });

  it("never cuts the internal address of a party, which a network delivers by", () => {
    const address = "VAN-MAILBOX-OF-00412";
    const unb = put(SOUND.UNB, 2, 3, address);
    const [answer] = acknowledge(bytesOf(interchange({ UNB: unb })), {
      reference: "C1",
      always: true,
    }).interchanges;
    expect(answer?.outcome).toBe("accepted");
    const contrl = answer?.contrl as Uint8Array;
    expect(textOf(contrl)).toContain(`+RECEIVER:14+SENDER:14:${address}+`);
    expect(textOf(contrl)).toContain(`UCI+REF1+SENDER:14:${address}+RECEIVER:14+7'`);
    expect(validate(contrl).issues).toEqual([]);
  });

  it("is, for a reference of a message, in the UCM of that message", () => {
    const reference = "M".repeat(15);
    const text = `${SOUND.UNB}'UNH+${reference}+ORDERS:D:96A:UN'${SOUND.BGM}'UNT+3+${reference}'UNZ+1+REF1'`;
    const [answer] = acknowledge(bytesOf(text), { reference: "C1", always: true }).interchanges;
    expect(answer?.outcome).toBe("partially_rejected");
    const contrl = answer?.contrl as Uint8Array;
    expect(textOf(contrl)).toContain(`UCM+${"M".repeat(13)}??+ORDERS:D:96A:UN+4+39+UNH+2'`);
    expect(validate(contrl).issues).toEqual([]);
  });
});

describe("acknowledgements and business messages in one file", () => {
  const orders = textOf(readSample("valid", "orders-d96a-s3-unoa-minimal"));
  const contrl = textOf(readSample("valid", "contrl-s3-unoa-accepted"));
  const typesOf = (bytes: Uint8Array) =>
    [...parseMessages(bytes)].map((message) => message.unh.text(2, 1));

  it("are all read, in every order, as interchanges one after the other", () => {
    for (const parts of [
      [contrl, orders],
      [orders, contrl],
      [contrl, orders, contrl],
      [orders, contrl, orders],
      [contrl, contrl, orders, orders],
    ]) {
      const bytes = bytesOf(parts.join(""));
      const expected = parts.map((part) => (part === contrl ? "CONTRL" : "ORDERS"));
      expect(typesOf(bytes)).toEqual(expected);
      const report = validate(bytes, { registries: corpusRegistries, summary: true });
      expect(report.errorCount).toBe(0);
      expect(report.interchanges.map((i) => i.messages[0]?.identifier[0])).toEqual(expected);
      expect(readContrl(bytes)).toMatchObject({ complete: true });
      expect(readContrl(bytes).acknowledgements).toHaveLength(
        parts.filter((part) => part === contrl).length,
      );
      const documents = [...parseMessages(bytes)]
        .filter((message) => message.unh.text(2, 1) === "ORDERS")
        .map((message) => readMessage(message, corpusRegistries));
      expect(documents).toHaveLength(parts.filter((part) => part === orders).length);
      expect(parseInterchanges(bytes).interchanges).toHaveLength(parts.length);
    }
  });

  it("are all read in one interchange too", () => {
    const acknowledgement = (n: number) =>
      `UNH+${n}+CONTRL:D:3:UN'UCI+R${n}+SENDER:14+RECEIVER:14+7'UNT+3+${n}'`;
    const order = (n: number) => `UNH+${n}+ORDERS:D:96A:UN'BGM+220+X'UNT+3+${n}'`;
    for (const kinds of ["CO", "OC", "COC", "OCCO"]) {
      const messages = [...kinds].map((kind, i) => (kind === "C" ? acknowledgement : order)(i + 1));
      const bytes = bytesOf(`${SOUND.UNB}'${messages.join("")}UNZ+${kinds.length}+REF1'`);
      expect(validate(bytes).issues).toEqual([]);
      expect(typesOf(bytes).join()).toBe(
        [...kinds].map((kind) => (kind === "C" ? "CONTRL" : "ORDERS")).join(),
      );
      expect(readContrl(bytes).acknowledgements).toHaveLength(kinds.split("C").length - 1);
    }
  });

  it("are read up to where the file is damaged, and the damage is told", () => {
    const bytes = bytesOf(`${contrl}${orders}${contrl.slice(0, -30)}`);
    expect(readContrl(bytes)).toMatchObject({
      complete: false,
      stopped: { code: "UNEXPECTED_END_OF_FILE" },
    });
    expect(validate(bytes).complete).toBe(false);
  });
});
