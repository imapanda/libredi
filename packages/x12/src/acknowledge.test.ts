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
import { MAX_RECORDS } from "./summary.ts";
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
        "ST*Q97*0001",
        "QAG*QQQ*1*Q00100",
        "QAT*Q50*0001",
        "QAR*YES",
        "QAZ*YES*1*1*1",
        "SE*6*0001",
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

  it("is written for more transaction sets than a call can have arguments", () => {
    const count = 130_000;
    const text = interchange([
      GS,
      ..."ST~SE~".repeat(count).split("~").slice(0, -1),
      `GE*${count}*1`,
    ]);
    const one = answer(text);
    expect(one).toMatchObject({ outcome: "rejected", notAnswered: null });
    expect(told(one).at(-1)).toBe(`QAZ*NO*${count}*${count}*0`);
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
      "QAG*QQQ*1*Q00100",
      "QAT*Q50*0001",
      "QAR*YES",
      "QAT*Q50*0002",
      "QAS*QHD*2**S8",
      "QAE*1*order-number*E1",
      "QAS*QZZ*4*buyer*S2",
      "QAS*QLN*5*line*S8",
      "QAE*3*unit*E2",
      "QAE*4:1*item-number*E1",
      "QAS*QTX*6*line*S8",
      "QAE*1::6*note*E9",
      "QAS*QLN*7*line*S8",
      "QAE*2*quantity*E9",
      "QAS*QTL*8**S1",
      "QAR*NO*T5",
      "QAZ*SOME*2*2*1",
    ]);
  });

  it("tells a missing segment from the one found in its place, when both are at fault", () => {
    const body = ["QPT*NOBODY", "QLN*1*12*EACH*ITEM-100", "QTL*1"];
    const lines = told(answer(interchange(group(set("0001", body)))));
    expect(lines.filter((line) => /^QA[SE]/.test(line))).toEqual([
      "QAS*QHD*2**S1",
      "QAS*QPT*2*buyer*S1",
      "QAS*QPT*2*party*S8",
      "QAE*1*role*E2",
      "QAE*2*party-name*E9",
    ]);
  });

  it("tells a missing segment from the one found in its place, whichever fault comes first", () => {
    // A character that is not allowed is found before the structure is looked at.
    const body = ["QPT*BUYER*SAMPLE\x07RETAIL", "QLN*1*12*EACH*ITEM-100", "QTL*1"];
    const lines = told(answer(interchange(group(set("0001", body)))));
    expect(lines.filter((line) => /^QA[SE]/.test(line))).toEqual([
      "QAS*QPT*2**S8",
      "QAE*2**E9",
      "QAS*QHD*2**S1",
    ]);
  });

  it("says what is wrong with the transaction set itself", () => {
    const text = interchange(group(set("0001"))).replace("SE*6*0001", "SE*9*0002");
    expect(told(answer(text)).slice(-2)).toEqual(["QAR*NO*T1*T2", "QAZ*NO*1*1*0"]);
    // Two faults with one code are told once.
    const errorCodes = { transactionSet: { default: "T9" } };
    const same = answer(text, { layout: { ...layout, errorCodes } });
    expect(told(same).slice(-2)).toEqual(["QAR*NO*T9", "QAZ*NO*1*1*0"]);
  });

  it("says that something in a transaction set is wrong, be it one thing", () => {
    const body = ORDER.map((segment) => segment.replace("EACH", "PALLET"));
    const lines = told(answer(interchange(group(set("0001", body)))));
    expect(lines.slice(-2)).toEqual(["QAR*NO*T5", "QAZ*NO*1*1*0"]);
  });

  it("accepts one that only has warnings", () => {
    const one = answer(interchange(group(set("0001"))).replace("Q00100", "Q00200"));
    expect(one.outcome).toBe("accepted");
    expect(told(one)[0]).toBe("QAG*QQQ*1*Q00200");
  });
});

describe("what rejects a group whole", () => {
  it.each([
    ["an error of its own", (text: string) => text.replace("GE*1*1", "GE*3*2"), "QAZ*NO*3*1*0*G1"],
    ["an interchange that is cut", (text: string) => text.slice(0, -3), "QAZ*NO*1*1*0"],
    [
      "another interchange number in IEA",
      (text: string) => text.replace(/1~$/, "9~"),
      "QAZ*NO*1*1*0",
    ],
  ])("is %s", (_what, edit, last) => {
    const one = answer(edit(interchange(group(set("0001")))));
    expect(one.outcome).toBe("rejected");
    expect(one.groups[0]?.accepted).toEqual([false]);
    expect(told(one).slice(-2)).toEqual(["QAR*NO", last]);
  });

  it("is a receiver that did not take the file", () => {
    const one = answer(interchange(group(set("0001"))), { rejected: true });
    expect(one.outcome).toBe("rejected");
    expect(told(one).slice(-2)).toEqual(["QAR*NO", "QAZ*NO*1*1*0"]);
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
    expect(told(some)[0]).toBe("QAG*QQQ*1*Q00100");
    expect(some.groups.map((one) => one.answered)).toEqual([true, false]);
    expect(second.groups.map((one) => one.answered)).toEqual([false]);
  });

  it("is an interchange without a group that says its number", () => {
    expect(answer(interchange([], 0))).toMatchObject({
      bytes: null,
      notAnswered: "no_group",
      outcome: "rejected",
    });
    expect(answer(interchange([...set("0001"), "GE*1*1"])).notAnswered).toBe("no_group");
    expect(answer(interchange([GS.replace("*1*Q*", "**Q*"), "GE*0*1"])).notAnswered).toBe(
      "no_group",
    );
  });

  it("is a group without a number beside one that has it, and the result says so", () => {
    const text = interchange([...group(set("0001")), GS.replace("*1*Q*", "**Q*"), "GE*0*2"], 2);
    const one = answer(text);
    expect(one.notAnswered).toBeNull();
    expect(one.groups.map((each) => [each.answered, each.outcome])).toEqual([
      [true, "accepted"],
      [false, "rejected"],
    ]);
  });

  it("is a file with more transaction sets than a summary holds", () => {
    const body = (count: number): string =>
      interchange([GS, ..."ST~SE~".repeat(count).split("~").slice(0, -1), `GE*${count}*1`]);
    // One record is for the group.
    const [summary] = acknowledge(bytesOf(body(MAX_RECORDS)), options).interchanges;
    expect(summary).toMatchObject({
      bytes: null,
      notAnswered: "too_many_transaction_sets",
      outcome: "rejected",
      summary: { truncated: true },
    });
    expect(summary?.groups[0]?.accepted).toHaveLength(MAX_RECORDS - 1);
    // What is wrong with the one left out is told of its group.
    expect(summary?.groups[0]?.summary.errorCount).toBeGreaterThan(0);
  });

  it("is a file that holds no interchange", () => {
    const { report, interchanges } = acknowledge(bytesOf("UNB+UNOC:3'"), options);
    expect(interchanges).toEqual([]);
    expect(report.stoppedBy?.code).toBe("MISSING_ISA");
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
  expect(sent).toContain("QAT*Q50*00?1~");
});

it("says nothing that the layout does not ask for, and everything it does", () => {
  const empty = {
    ...layout,
    errorCodes: {},
    segments: {
      groupEnd: [
        {
          tag: "QAZ",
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
  expect(told(answer(text, { layout: empty }))).toEqual(["QAZ*END"]);
});

it("refuses a date that an envelope cannot say", () => {
  for (const now of [new Date(Number.NaN), new Date("+012030-01-01T00:00:00Z")]) {
    expect(() => answers(interchange(group(set("0001"))), { now })).toThrow(RangeError);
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
