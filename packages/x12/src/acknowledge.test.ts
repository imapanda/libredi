import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type AcknowledgementDocument,
  type AcknowledgeOptions,
  acknowledge,
  acknowledgeInterchange,
  type InterchangeAcknowledgement,
  readSegments,
  validate,
} from "./index.ts";
import { MAX_INTERCHANGES, MAX_RECORDS } from "./summary.ts";
import { fictitious } from "./testing/fictitious-schema.ts";
import { bytesOf, GS, interchange, isa, textOf } from "./testing/helpers.ts";

const layout = fictitious.document.acknowledgement as AcknowledgementDocument;
const options: AcknowledgeOptions = {
  layout,
  schemas: [fictitious],
  agreement: {
    authorization: { qualifier: "Q0" },
    password: { qualifier: "Q0" },
    acknowledgementRequest: "Q",
  },
  controlNumber: (level) => (level === "interchange" ? "42" : "7"),
  notChecked: "accept",
  now: new Date("2030-10-16T09:05:59Z"),
};

const answers = (
  text: string,
  more: Partial<AcknowledgeOptions> = {},
): readonly InterchangeAcknowledgement[] =>
  acknowledge(bytesOf(text), { ...options, ...more }).interchanges;
const answer = (
  text: string,
  more: Partial<AcknowledgeOptions> = {},
): InterchangeAcknowledgement => {
  const [one, ...others] = answers(text, more);
  expect(others).toEqual([]);
  return one as InterchangeAcknowledgement;
};
/** The segments of an answer between its ST and its SE. */
const told = (one: InterchangeAcknowledgement): string[] => {
  const segments = textOf(one.bytes as Uint8Array).split("~");
  return segments.slice(
    3,
    segments.findIndex((segment) => segment.startsWith("SE*")),
  );
};

const ORDER = [
  "QHD*PO-0001*20301015",
  "QPT*BUYER*SAMPLE RETAIL ONE",
  "QLN*1*12*EACH*ITEM-100",
  "QTL*1",
];
const set = (number: string, body: readonly string[] = ORDER): string[] => [
  `ST*Q50*${number}`,
  ...body,
  `SE*${body.length + 2}*${number}`,
];
const group = (...sets: string[][]): string[] => [GS, ...sets.flat(), `GE*${sets.length}*1`];

describe("the answer to an interchange", () => {
  it("goes back to the sender, with numbers, a date and a count of its own", () => {
    const one = answer(interchange(group(set("0001"))), { lineBreak: "\n" });
    expect(one).toMatchObject({ outcome: "accepted", notAnswered: null, problem: null });
    expect(textOf(one.bytes as Uint8Array)).toBe(
      [
        "ISA*Q0*          *Q0*          *QB*SAMPLESELLER   *QA*SAMPLEBUYER    *301016*0905*^*00000*000000042*Q*Q*:",
        "GS*QF*SELLERAPP*BUYERAPP*20301016*0905*7*Q*Q00100",
        "ST*QRE*0001",
        "QRG*RESULT*Q00100*1*QQQ",
        "QRT*0001*TAKEN*Q50",
        "QRF**1*1*1*TAKEN",
        "SE*5*0001",
        "GE*1*7",
        "IEA*1*000000042",
        "",
      ]
        .join("~\n")
        .replace("IEA*1*000000042~\n", "IEA*1*42~\n"),
    );
  });

  it("is valid itself, whatever the delimiters of what it answers", () => {
    const header = isa({ element: "|", repetition: "Q", component: ">" });
    const text = `${header}\n${[...group(set("0001", ["QHD*PO^1*20301015"])), "IEA*1*1"].join("\n").replaceAll("*", "|")}\n`;
    const one = answer(text);
    expect(one.outcome).toBe("rejected");
    const segments = [...readSegments(one.bytes as Uint8Array)];
    expect(segments[0]?.interchange.delimiters).toMatchObject({ element: 0x7c, repetition: null });
    expect(segments[0]?.text(11)).toBe("Q");
    expect(validate(one.bytes as Uint8Array).issues).toEqual([]);
  });

  it("answers each group on its own, and each interchange of the file", () => {
    const second = [GS.replace("*1*Q*", "*2*Q*"), ...set("0001", ["QHD*X"]), "GE*1*2"];
    const numbers: string[] = [];
    const all = answers(interchange([...group(set("0001")), ...second], 2).repeat(2), {
      controlNumber: (level, { index }) => {
        numbers.push(`${level} ${index}`);
        return String(numbers.length);
      },
    });
    expect(all.map((one) => one.outcome)).toEqual(["partlyAccepted", "partlyAccepted"]);
    expect(all[0]?.groups.map((one) => one.outcome)).toEqual(["accepted", "rejected"]);
    expect(numbers).toEqual([
      "interchange 0",
      "group 0",
      "group 0",
      "interchange 1",
      "group 1",
      "group 1",
    ]);
    const tags = [...readSegments(all[1]?.bytes as Uint8Array)];
    expect(tags.filter((s) => s.tag === "GS").map((s) => s.text(6))).toEqual(["5", "6"]);
    expect(tags.at(-1)?.text(1)).toBe("2");
  });

  it("is the same from the summary of a validation, its numbers taken in between", () => {
    const text = interchange([...group(set("0001")), ...group(set("0001", ["QHD*X"]))], 2)
      .replace(/GS(.*?)\*1\*Q\*/, "GS$1*2*Q*")
      .replace("GE*1*1", "GE*1*2");
    const { interchanges } = validate(bytesOf(text), { schemas: [fictitious], summary: true });
    const summary = interchanges[0] as (typeof interchanges)[number];
    const numbers = ["8", "9", "10"];
    expect(numbers).toHaveLength(summary.groups.length + 1);
    const take = (): (() => string) => {
      let next = 0;
      return () => numbers[next++] as string;
    };
    const one = acknowledgeInterchange(summary, { ...options, controlNumber: take() });
    expect(one.bytes).not.toBeNull();
    expect(one).toEqual(answer(text, { controlNumber: take() }));
  });

  it("is written for a group of tens of thousands of transaction sets", () => {
    const count = 50_000;
    const text = interchange([
      GS,
      ..."ST~SE~".repeat(count).split("~").slice(0, -1),
      `GE*${count}*1`,
    ]);
    const one = answer(text);
    expect(one).toMatchObject({ outcome: "rejected", notAnswered: null });
    expect(told(one).at(-1)).toBe(`QRF**0*${count}*${count}*REFUSED`);
  });
});

describe("the group of an answer", () => {
  it("is between the parties of ISA when the one it answers names no application", () => {
    const text = interchange(group(set("0001"))).replace("*BUYERAPP*SELLERAPP*", "***");
    const sent = textOf(answer(text).bytes as Uint8Array);
    expect(sent).toContain("~GS*QF*SAMPLESELLER*SAMPLEBUYER*");
  });

  it("has the version of the layout when it gives one", () => {
    const one = answer(interchange(group(set("0001"))), { layout: { ...layout, version: "Q009" } });
    expect(textOf(one.bytes as Uint8Array)).toContain("*7*Q*Q009~");
  });
});

describe("what it says of the transaction sets", () => {
  it("names the segments and the elements at fault, with the codes of the layout", () => {
    const body = [
      "QHD**20301015",
      "QPT*BUYER*SAMPLE RETAIL ONE",
      "QZZ*1",
      "QLN*1*12*PALLET*:BLUE",
      "QTX*A^B^C^D^E^F",
      "QLN*2*A*EACH*ITEM",
    ];
    const one = answer(interchange(group(set("0001"), set("0002", body))));
    expect(one.outcome).toBe("partlyAccepted");
    expect(one.groups[0]?.accepted).toEqual([true, false]);
    expect(told(one)).toEqual([
      "QRG*RESULT*Q00100*1*QQQ",
      "QRT*0001*TAKEN*Q50",
      "QRS*VALUES*:QHD*2*0002",
      "QRV*order-number*ABSENT*1",
      "QRS*STRANGER*buyer:QZZ*4*0002",
      "QRS*VALUES*line:QLN*5*0002",
      "QRV*unit*NOCODE*3",
      "QRV*item-number*ABSENT*4**1",
      "QRS*VALUES*line:QTX*6*0002",
      "QRV*note*OTHER*1*6",
      "QRS*VALUES*line:QLN*7*0002",
      "QRV*quantity*OTHER*2",
      "QRS*ABSENT*:QTL*8*0002",
      "QRT*0002*REFUSED*Q50*CONTENT",
      "QRF**1*2*2*PARTLY",
    ]);
  });

  it("tells a missing segment from the one found in its place, when both are at fault", () => {
    const body = ["QPT*NOBODY", "QLN*1*12*EACH*ITEM-100", "QTL*1"];
    const lines = told(answer(interchange(group(set("0001", body)))));
    expect(lines.filter((line) => /^QR[SV]/.test(line))).toEqual([
      "QRS*ABSENT*:QHD*2*0001",
      "QRS*ABSENT*buyer:QPT*2*0001",
      "QRS*VALUES*party:QPT*2*0001",
      "QRV*role*NOCODE*1",
      "QRV*party-name*OTHER*2",
    ]);
  });

  it("tells a missing segment from the one found in its place, whichever fault comes first", () => {
    // A character that is not allowed is found before the structure is looked at.
    const body = ["QPT*BUYER*SAMPLE\x07RETAIL", "QLN*1*12*EACH*ITEM-100", "QTL*1"];
    const lines = told(answer(interchange(group(set("0001", body)))));
    expect(lines.filter((line) => /^QR[SV]/.test(line))).toEqual([
      "QRS*VALUES*:QPT*2*0001",
      "QRV**OTHER*2",
      "QRS*ABSENT*:QHD*2*0001",
    ]);
  });

  it("says what is wrong with the transaction set itself", () => {
    const text = interchange(group(set("0001"))).replace("SE*6*0001", "SE*9*0002");
    expect(told(answer(text)).slice(-2)).toEqual([
      "QRT*0001*REFUSED*Q50*COUNT:NUMBER",
      "QRF**0*1*1*REFUSED",
    ]);
    // Two faults with one code are told once.
    const errorCodes = { transactionSet: { default: "ANY" } };
    const same = answer(text, { layout: { ...layout, errorCodes } });
    expect(told(same).slice(-2)).toEqual(["QRT*0001*REFUSED*Q50*ANY", "QRF**0*1*1*REFUSED"]);
    // One without a code leaves its place to the next.
    const one = answer(text, {
      layout: { ...layout, errorCodes: { transactionSet: { SE_CONTROL_NUMBER_MISMATCH: "NUM" } } },
    });
    expect(told(one).at(-2)).toBe("QRT*0001*REFUSED*Q50*NUM");
  });

  it("can open each transaction set, before its errors, and say how many there are", () => {
    const transactionSetStart = [
      {
        tag: "QRB",
        elements: [
          { from: "transactionSet.controlNumber" as const },
          { from: "transactionSet.errorCount" as const },
        ],
      },
    ];
    const segments = { ...layout.segments, transactionSetStart };
    const body = ORDER.map((segment) => segment.replace("EACH", "PALLET"));
    const one = answer(interchange(group(set("0001"), set("0002", body))), {
      layout: { ...layout, segments },
    });
    expect(told(one).filter((segment) => segment.startsWith("QRB"))).toEqual([
      "QRB*0001*0",
      "QRB*0002*1",
    ]);
    expect(told(one).map((segment) => segment.split("*").slice(0, 2).join(" "))).toEqual([
      "QRG RESULT",
      "QRB 0001",
      "QRT 0001",
      "QRB 0002",
      "QRS VALUES",
      "QRV unit",
      "QRT 0002",
      "QRF ",
    ]);
  });

  it("leaves out the errors when there are too many, and never what was decided", () => {
    const strangers = Array<string>(100).fill("QZZ*1");
    const sets = Array.from({ length: 400 }, (_none, i) =>
      set(String(i + 1).padStart(4, "0"), strangers),
    );
    const lines = told(answer(interchange(group(...sets))));
    const count = (tag: string): number => lines.filter((line) => line.startsWith(tag)).length;
    expect(count("QRT")).toBe(400);
    expect(lines.at(-2)).toBe("QRT*0400*REFUSED*Q50*CONTENT");
    expect(count("QRS")).toBeGreaterThan(15_000);
    expect(count("QRS")).toBeLessThan(25_000);
  });

  it("says that something in a transaction set is wrong, be it one thing", () => {
    const body = ORDER.map((segment) => segment.replace("EACH", "PALLET"));
    const lines = told(answer(interchange(group(set("0001", body)))));
    expect(lines.slice(-2)).toEqual(["QRT*0001*REFUSED*Q50*CONTENT", "QRF**0*1*1*REFUSED"]);
  });

  it("accepts one that only has warnings", () => {
    const one = answer(interchange(group(set("0001"))).replace("Q00100", "Q00200"));
    expect(one.outcome).toBe("accepted");
    expect(told(one)[0]).toBe("QRG*RESULT*Q00200*1*QQQ");
  });
});

describe("what rejects a group whole", () => {
  it.each([
    [
      "an error of its own",
      (text: string) => text.replace("GE*1*1", "GE*3*2"),
      "QRF*COUNT*0*1*3*REFUSED",
    ],
    ["an interchange that is cut", (text: string) => text.slice(0, -3), "QRF*OTHER*0*1*1*REFUSED"],
    [
      "another interchange number in IEA",
      (text: string) => text.replace(/1~$/, "9~"),
      "QRF*OTHER*0*1*1*REFUSED",
    ],
  ])("is %s", (_what, edit, last) => {
    const one = answer(edit(interchange(group(set("0001")))));
    expect(one.outcome).toBe("rejected");
    expect(one.groups[0]?.accepted).toEqual([false]);
    expect(told(one).slice(-2)).toEqual(["QRT*0001*REFUSED*Q50", last]);
  });

  it("is a receiver that did not take the file", () => {
    const one = answer(interchange(group(set("0001"))), { rejected: true });
    expect(one.outcome).toBe("rejected");
    expect(told(one).slice(-2)).toEqual(["QRT*0001*REFUSED*Q50", "QRF*OTHER*0*1*1*REFUSED"]);
  });

  it("is told with the code of its reason, in each group", () => {
    const errorCodes = {
      group: { notTaken: "LATER", IEA_COUNT_MISMATCH: "TOTAL", default: "ANY" },
    };
    const coded = { layout: { ...layout, errorCodes } };
    const two = interchange([...group(set("0001")), ...group(set("0001"))], 3)
      .replace("*1*Q*Q00100~ST", "*2*Q*Q00100~ST")
      .replace("GE*1*1", "GE*1*2");
    let number = 0;
    const one = answer(two, { ...coded, controlNumber: () => String(++number) });
    const ends = textOf(one.bytes as Uint8Array)
      .split("~")
      .filter((segment) => segment.startsWith("QRF"));
    expect(ends).toEqual(["QRF*TOTAL*0*1*1*REFUSED", "QRF*TOTAL*0*1*1*REFUSED"]);
    const good = interchange(group(set("0001")));
    expect(told(answer(good, { ...coded, rejected: true })).at(-1)).toBe("QRF*LATER*0*1*1*REFUSED");
  });
});

describe("a transaction set that no schema describes", () => {
  const unknown = interchange(group(set("0001"), set("0002"))).replace(
    "ST*Q50*0002",
    "ST*Q77*0002",
  );

  it("is accepted only when the caller says so, and the result tells it was not checked", () => {
    const one = answer(unknown, { notChecked: "accept" });
    expect(one.outcome).toBe("accepted");
    expect(one.groups[0]?.summary.transactionSets.map((each) => each.checked)).toEqual([
      true,
      false,
    ]);
    const { report } = acknowledge(bytesOf(unknown), options);
    expect(report).toMatchObject({ valid: true, transactionSetCount: 2, checkedCount: 1 });
  });

  it("is rejected with a code of its own otherwise", () => {
    const one = answer(unknown, { notChecked: "reject" });
    expect(one.groups[0]?.accepted).toEqual([true, false]);
    expect(told(one).slice(1)).toEqual([
      "QRT*0001*TAKEN*Q50",
      "QRT*0002*REFUSED*Q77*OTHER",
      "QRF**1*2*2*PARTLY",
    ]);
    // Without any schema nothing is checked, and nothing is accepted.
    expect(answer(unknown, { notChecked: "reject", schemas: [] }).outcome).toBe("rejected");
  });
});

describe("what gets no answer", () => {
  it("is an acknowledgement, and the answer to an answer", () => {
    const first = answer(interchange(group(set("0001"))));
    const second = answer(textOf(first.bytes as Uint8Array));
    expect(second).toMatchObject({
      bytes: null,
      notAnswered: "is_acknowledgement",
      outcome: "accepted",
    });
    const mixed = [
      ...group(set("0001")),
      GS.replace("QQQ", "QF").replace("*1*Q*", "*2*Q*"),
      "GE*0*2",
    ];
    const some = answer(interchange(mixed, 2));
    expect(told(some)[0]).toBe("QRG*RESULT*Q00100*1*QQQ");
    expect(some.groups.map((one) => one.notAnswered)).toEqual([null, "is_acknowledgement"]);
    expect(second.groups.map((one) => one.notAnswered)).toEqual(["is_acknowledgement"]);
  });

  it("is an interchange without a group that says its number", () => {
    expect(answer(interchange([], 0))).toMatchObject({
      bytes: null,
      notAnswered: "no_group",
      outcome: "rejected",
      groups: [],
    });
    expect(answer(interchange([...set("0001"), "GE*1*1"])).notAnswered).toBe("incomplete_group");
    expect(answer(interchange([GS.replace("*1*Q*", "**Q*"), "GE*0*1"])).notAnswered).toBe(
      "incomplete_group",
    );
  });

  it("is a group without an agency or a version, unless the layout gives one", () => {
    for (const [without, given] of [
      ["*1**Q00100", { agency: "QZ" }],
      ["*1*Q*", { version: "Q009" }],
    ] as const) {
      const text = interchange(group(set("0001"))).replace("*1*Q*Q00100", without);
      expect(answer(text)).toMatchObject({ bytes: null, notAnswered: "incomplete_group" });
      const one = answer(text, { layout: { ...layout, ...given } });
      expect(one).toMatchObject({ outcome: "rejected", notAnswered: null });
      expect(textOf(one.bytes as Uint8Array)).toMatch(/\*7\*(QZ\*Q00100|Q\*Q009)~/);
    }
  });

  it("is a group without a number beside one that has it, and the result says so", () => {
    const text = interchange([...group(set("0001")), GS.replace("*1*Q*", "**Q*"), "GE*0*2"], 2);
    const one = answer(text);
    expect(one.notAnswered).toBeNull();
    expect(one.groups.map((each) => [each.notAnswered, each.outcome])).toEqual([
      [null, "accepted"],
      ["incomplete_group", "rejected"],
    ]);
  });

  it("is a file with more transaction sets than a summary holds", () => {
    const body = (count: number): string =>
      interchange([GS, ..."ST~SE~".repeat(count).split("~").slice(0, -1), `GE*${count}*1`]);
    // One record is for the group.
    const [summary] = acknowledge(bytesOf(body(MAX_RECORDS)), options).interchanges;
    expect(summary).toMatchObject({
      bytes: null,
      notAnswered: "too_large",
      outcome: "rejected",
      summary: { truncated: true },
    });
    expect(summary?.groups[0]?.accepted).toHaveLength(MAX_RECORDS - 1);
    // What is wrong with the one left out is told of its group.
    expect(summary?.groups[0]?.summary.errorCount).toBeGreaterThan(0);
  });

  it("is an interchange whose answer would be too large", () => {
    const sets = Array.from({ length: 2_000 }, (_none, i) => set(String(i + 1).padStart(4, "0")));
    const text = interchange(group(...sets));
    const wordy = (elements: number, length: number): AcknowledgeOptions["layout"] => ({
      ...layout,
      segments: {
        transactionSetEnd: [
          { tag: "QZZ", elements: Array(elements).fill({ text: "X".repeat(length) }) },
        ],
      },
    });
    expect(answer(text, { layout: wordy(100, 1) }).notAnswered).toBeNull();
    // More than 300,000 elements, then more than 16 MiB.
    for (const more of [
      { layout: wordy(100, 1), times: 2 },
      { layout: wordy(100, 80), times: 1.1 },
    ]) {
      const again = Array.from({ length: 2_000 * more.times }, (_none, i) => set(String(i + 1)));
      const one = answer(interchange(group(...again)), { layout: more.layout });
      expect(one).toMatchObject({ bytes: null, notAnswered: "too_large", outcome: "accepted" });
    }
  });

  it("is an interchange after the first 10,000", () => {
    const text = interchange(group(set("0001")));
    const many = bytesOf(text.repeat(MAX_INTERCHANGES + 1));
    const { complete, interchanges, report } = acknowledge(many, {
      ...options,
      layout: { ...layout, segments: { groupEnd: [{ tag: "QZZ", elements: [{ text: "END" }] }] } },
    });
    expect(interchanges).toHaveLength(MAX_INTERCHANGES);
    expect(complete).toBe(false);
    expect(report).toMatchObject({
      complete: true,
      summaryComplete: false,
      interchangeCount: MAX_INTERCHANGES + 1,
    });
  });

  it("is a file that holds no interchange", () => {
    const { stoppedBy, interchanges } = acknowledge(bytesOf("UNB+UNOC:3'"), options);
    expect(interchanges).toEqual([]);
    expect(stoppedBy?.code).toBe("MISSING_ISA");
  });

  it("is an interchange whose ISA cannot be read, after one that is right", () => {
    const good = interchange(group(set("0001")));
    const { stoppedBy, interchanges } = acknowledge(bytesOf(`${good}ISA*bad~`), options);
    expect(interchanges.map((one) => one.outcome)).toEqual(["accepted"]);
    expect(acknowledge(bytesOf(`${good}ISA*bad~`), options).complete).toBe(false);
    expect(acknowledge(bytesOf(good), options).complete).toBe(true);
    expect(stoppedBy).toMatchObject({ code: "INVALID_ISA", interchange: 1 });
    expect(acknowledge(bytesOf(good), options).stoppedBy).toBeNull();
  });

  it("is one whose answer would not be valid, and why", () => {
    const blank = interchange(group(set("0001"))).replace("SAMPLEBUYER    ", " ".repeat(15));
    expect(answer(blank)).toMatchObject({
      bytes: null,
      notAnswered: "not_writable",
      problem: "The receiver (ISA08) of the ISA segment is empty.",
    });
    const long = answer(interchange(group(set("0001"))), { controlNumber: () => "1234567890" });
    expect(long.problem).toContain("ISA13 (the interchange control number) takes 9 bytes");
    const two = interchange([...group(set("0001")), ...group(set("0002"))], 2);
    const same = answer(
      two.replace(/\*1\*Q\*(.*)\*1\*Q\*/, "*1*Q*$1*2*Q*").replace(/1~IEA/, "2~IEA"),
    );
    expect(same).toMatchObject({ bytes: null, notAnswered: "not_writable" });
    expect(same.problem).toContain("7");
  });
});

it("sends nothing back that is not text", () => {
  const text = interchange(group(set("0001")))
    .replace("BUYERAPP", "BUYER\x07APP")
    .replaceAll("*0001", "*00\x1b1");
  const one = answer(text);
  expect(one.outcome).toBe("rejected");
  const sent = textOf(one.bytes as Uint8Array);
  expect(sent).toContain("GS*QF*SELLERAPP*BUYER?APP*");
  expect(sent).toContain("~QRT*00?1*REFUSED*Q50");
});

it("says nothing that the layout does not ask for, and everything it does", () => {
  const empty = {
    ...layout,
    errorCodes: {},
    segments: {
      groupEnd: [
        {
          tag: "QZZ",
          elements: [
            { text: "END" },
            { components: [{ text: "" }, { text: "" }] },
            { from: "group.error" as const },
          ],
        },
      ],
    },
  };
  const text = interchange(group(set("0001"))).replace("GE*1*1", "GE*3*1");
  expect(told(answer(text, { layout: empty }))).toEqual(["QZZ*END"]);
});

it("shows a separator in a quoted value as ?, rather than give no answer", () => {
  const text = interchange(group(set("0001")))
    .replace("BUYERAPP", "BUYER:A\u202ePP")
    .replaceAll("*0001", "*00^1");
  const one = answer(text);
  expect(one.problem).toBeNull();
  const sent = textOf(one.bytes as Uint8Array);
  expect(sent).toContain("GS*QF*SELLERAPP*BUYER?A?PP*");
  expect(sent).toContain("~QRT*00?1*");
});

it("refuses a date that an envelope cannot say, before a number is used", () => {
  const controlNumber = (): string => {
    throw new Error("a number was asked for");
  };
  for (const now of [new Date(Number.NaN), new Date("+012030-01-01T00:00:00Z")]) {
    expect(() => answers(interchange(group(set("0001"))), { now, controlNumber })).toThrow(
      RangeError,
    );
  }
});

it("never throws, and never gives an answer that is not valid, for a file bent in any way", () => {
  const good = interchange([...group(set("0001"), set("0002")), ...group(set("0003"))], 2);
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          at: fc.nat(),
          remove: fc.nat({ max: 12 }),
          put: fc.constantFrom(
            "",
            "*",
            "~",
            ":",
            "^",
            "~SE*1*1~",
            "~GE*1*1~",
            "~GS*QQQ~",
            "~ST*Q50~",
            "é",
            "\x07",
            `~${isa()}~`,
          ),
        }),
        { maxLength: 4 },
      ),
      (edits) => {
        const text = edits.reduce((all, { at, remove, put }) => {
          const start = at % (all.length + 1);
          return all.slice(0, start) + put + all.slice(start + remove);
        }, good);
        let number = 0;
        const { report, interchanges } = acknowledge(bytesOf(text), {
          ...options,
          controlNumber: () => String(++number),
        });
        expect(interchanges.length).toBe(report.interchangeCount);
        for (const one of interchanges) {
          expect(one.bytes === null).toBe(one.notAnswered !== null);
          if (one.bytes !== null) {
            expect(validate(one.bytes).issues).toEqual([]);
          }
          if (one.outcome === "accepted") {
            expect(one.summary.errorCount).toBe(0);
          }
        }
        if (report.valid && interchanges.length > 0) {
          expect(interchanges.every((one) => one.outcome === "accepted")).toBe(true);
        }
      },
    ),
    { numRuns: 500 },
  );
});
