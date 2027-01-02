import { describe, expect, it } from "vitest";
import {
  type AcknowledgeOptions,
  acknowledge,
  correlate,
  readContrl,
  type SentInterchange,
  validate,
} from "./index.ts";
import { corpusRegistries } from "./testing/corpus-registry.ts";
import { bytesOf, textOf } from "./testing/helpers.ts";

/*
 * The CONTRL, level by level: what is written for an error of the interchange (UCI), of a group
 * (UCF), of a message (UCM), of a segment (UCS) and of a data element (UCD), with the code and the
 * position that ISO 9735 gives them, and what is read of the ones that partners write.
 */

const NOW = new Date("2030-10-15T08:30Z");
const unb = (version = "3", request = "1") =>
  `UNB+UNOB:${version}+US:14+THEM:14+${version === "4" ? "20301015" : "301015"}:0830+IC1++++${request}'`;
const unz = (count: number) => `UNZ+${count}+IC1'`;
const order = (n: number, body = "") =>
  `UNH+${n}+ORDERS:D:96A:UN'BGM+220+PO${n}'DTM+137:20301015:102'NAD+BY+1::9'NAD+SU+2::9'LIN+1++3:EN'QTY+21:1'${body}UNS+S'UNT+${9 + (body.match(/'/g)?.length ?? 0)}+${n}'`;
const ung = (reference: string) => `UNG+ORDERS+A:1+B:1+301015:0830+${reference}+UN+D:96A'`;
const group = (reference: string, ...messages: string[]) =>
  `${ung(reference)}${messages.join("")}UNE+${messages.length}+${reference}'`;

/** What the CONTRL says: its segments between UNH and UNT. */
function saysOf(file: string, options: Partial<AcknowledgeOptions> = {}): string[] {
  const { interchanges } = acknowledge(bytesOf(file), {
    reference: "C1",
    now: NOW,
    validate: { registries: corpusRegistries },
    ...options,
  });
  expect(interchanges).toHaveLength(1);
  const contrl = interchanges[0]?.contrl;
  if (contrl === null || contrl === undefined) {
    return [`no CONTRL: ${interchanges[0]?.notAnswered}`];
  }
  // Whatever it says, it is a file without a fault, and reads back as the same outcome.
  expect(validate(contrl).issues).toEqual([]);
  const segments = textOf(contrl).split("\n").filter(Boolean);
  const said = readContrl(contrl).acknowledgements[0]?.outcome;
  expect(said).toBe(segments[3] === `${UCI}+8'` ? "received" : interchanges[0]?.outcome);
  return segments.slice(3, -2).map((segment) => segment.slice(0, -1));
}

const UCI = "UCI+IC1+US:14+THEM:14";
const UCM = (n: number) => `UCM+${n}+ORDERS:D:96A:UN`;
const UCF = (reference: string) => `UCF+${reference}+A:1+B:1`;

describe("an error, at its level", () => {
  it.each([
    ["nothing wrong", `${unb()}${order(1)}${unz(1)}`, [`${UCI}+7`, `${UCM(1)}+7`]],

    // The interchange: UNA, UNB and UNZ. Nothing below it is named.
    ["the count of UNZ", `${unb()}${order(1)}${unz(2)}`, [`${UCI}+4+29+UNZ+2`]],
    ["the reference of UNZ", `${unb()}${order(1)}UNZ+1+IC2'`, [`${UCI}+4+28+UNZ+3`]],
    ["no UNZ", `${unb()}${order(1)}`, [`${UCI}+4+13+UNZ`]],
    ["a file cut in a segment", `${unb()}${order(1)}UNH+2+ORD`, [`${UCI}+4+13+UNZ`]],
    ["no message", `${unb()}${unz(0)}`, [`${UCI}+4+32+UNZ`]],
    ["a version that does not exist", `${unb("9")}${order(1)}${unz(1)}`, [`${UCI}+4+2+UNB+2:2`]],
    [
      "a recipient whose identification is too long",
      `${unb().replace("THEM:14", `${"T".repeat(36)}:14`)}${order(1)}${unz(1)}`,
      [`${UCI.replace("THEM", `${"T".repeat(34)}??`)}+4+39+UNB+4:1`],
    ],
    // A segment that no message holds cannot be named in a UCI: the code says what it is.
    ["a segment between messages", `${unb()}${order(1)}BGM+1'${unz(1)}`, [`${UCI}+4+33`]],
    ["a tag that is not one", `${unb()}${order(1)}bgm+1'${unz(1)}`, [`${UCI}+4+18`]],
    [
      "groups and messages mixed",
      `${unb()}${group("G1", order(1))}${order(2)}${unz(1)}`,
      [`${UCI}+4+30`],
    ],

    // The message: UNH and UNT.
    [
      "the count of UNT",
      `${unb()}${order(1).replace("UNT+9", "UNT+8")}${order(2)}${unz(2)}`,
      [`${UCI}+7`, `${UCM(1)}+4+29+UNT+2`, `${UCM(2)}+7`],
    ],
    [
      "the reference of UNT",
      `${unb()}${order(1).replace("UNT+9+1", "UNT+9+7")}${unz(1)}`,
      [`${UCI}+7`, `${UCM(1)}+4+28+UNT+3`],
    ],
    [
      "no UNT",
      `${unb()}${order(1).replace("UNT+9+1'", "")}${order(2)}${unz(2)}`,
      [`${UCI}+7`, `${UCM(1)}+4+13+UNT`, `${UCM(2)}+7`],
    ],

    // A segment of a message: UCS alone. A missing one is placed at the segment before it.
    [
      "a mandatory segment that is missing",
      `${unb()}${order(1).replace("BGM+220+PO1'", "").replace("UNT+9", "UNT+8")}${unz(1)}`,
      [`${UCI}+7`, `${UCM(1)}+4`, "UCS+1+13"],
    ],
    [
      "a segment that occurs too often",
      `${unb()}${order(1).replace("'DTM", "'BGM+1'DTM").replace("UNT+9", "UNT+10")}${unz(1)}`,
      [`${UCI}+7`, `${UCM(1)}+4`, "UCS+3+35"],
    ],
    [
      "a segment that the message does not have",
      `${unb()}${order(1, "XXX+1'")}${unz(1)}`,
      [`${UCI}+7`, `${UCM(1)}+4`, "UCS+8+15"],
    ],

    // A data element: UCS with the place of the segment, UCD with the error and the place in it.
    [
      "a mandatory component that is missing",
      `${unb()}${order(1).replace("DTM+137:", "DTM+:")}${unz(1)}`,
      [`${UCI}+7`, `${UCM(1)}+4`, "UCS+3", "UCD+13+2:1"],
    ],
    [
      "a code that is not in its list",
      `${unb()}${order(1).replace("NAD+BY", "NAD+QQQ")}${unz(1)}`,
      [`${UCI}+7`, `${UCM(1)}+4`, "UCS+4", "UCD+12+2"],
    ],
    [
      "a value that is too long",
      `${unb()}${order(1).replace("PO1", "P".repeat(36))}${unz(1)}`,
      [`${UCI}+7`, `${UCM(1)}+4`, "UCS+2", "UCD+39+3"],
    ],
    [
      "more elements than the segment has",
      `${unb()}${order(1).replace("BGM+220+PO1", "BGM+220+PO1+++X")}${unz(1)}`,
      [`${UCI}+7`, `${UCM(1)}+4`, "UCS+2", "UCD+16+6"],
    ],
  ])("%s", (_name, file, says) => {
    expect(saysOf(file)).toEqual(says);
  });

  it("says 36 for a group of segments that occurs too often, and 35 for a segment", () => {
    const registry = {
      directory: { agency: "UN", version: "D", release: "96A" },
      dataElements: {},
      composites: {},
      segments: {},
      codeLists: {},
      messages: {
        ORDERS: {
          nodes: [
            { kind: "segment", tag: "BGM", status: "M" },
            {
              kind: "group",
              id: "SG1",
              status: "C",
              maxOccurs: 2,
              trigger: { tag: "LIN" },
              nodes: [{ kind: "segment", tag: "QTY", status: "C" }],
            },
          ],
        },
      },
    } as const;
    const file = (...segments: string[]) =>
      `${unb()}UNH+1+ORDERS:D:96A:UN'${segments.map((s) => `${s}+1'`).join("")}UNT+${segments.length + 2}+1'${unz(1)}`;
    const says = (text: string) => saysOf(text, { validate: { registries: [registry] } });
    expect(says(file("BGM", "LIN", "QTY", "LIN", "LIN"))).toContain("UCS+6+36");
    expect(says(file("BGM", "LIN", "QTY", "QTY"))).toContain("UCS+5+35");
  });

  it("gives the repetition of a data element in syntax version 4, which has them", () => {
    const file = (body: string) =>
      `UNA:+.?*'${unb("4")}UNH+1+ORDERS:D:01B:UN'BGM+220+X+9'DTM+137:20301015:102'NAD+BY+1::9'CTA+IC+:X'${body}'NAD+SU+2::9'LIN+1++3:EN'QTY+21:1'UNS+S'UNT+11+1'${unz(1)}`;
    const long = "T".repeat(600);
    // The second component of the third repetition; then an element that may not repeat at all.
    expect(saysOf(file(`COM+1:TE*2:TE*3:${long}`)).slice(2)).toEqual(["UCS+6", "UCD+39+2:2:3"]);
    expect(saysOf(file("COM+1:TE").replace("BGM+220", "BGM+220*X")).slice(2)).toEqual([
      "UCS+2",
      "UCD+35+2::2",
    ]);
  });
});

describe("an interchange with groups", () => {
  it("is answered group by group, each with its messages", () => {
    const file = (one: string, two: string) => `${unb()}${one}${two}${unz(2)}`;
    expect(saysOf(file(group("G1", order(1), order(2)), group("G2", order(1))))).toEqual([
      `${UCI}+7`,
      `${UCF("G1")}+7`,
      `${UCM(1)}+7`,
      `${UCM(2)}+7`,
      `${UCF("G2")}+7`,
      `${UCM(1)}+7`,
    ]);
    // A message at fault, in the group that holds it: the same reference is in the other one.
    const bad = order(1).replace("UNT+9", "UNT+8");
    expect(saysOf(file(group("G1", order(1)), group("G2", bad)))).toEqual([
      `${UCI}+7`,
      `${UCF("G1")}+7`,
      `${UCM(1)}+7`,
      `${UCF("G2")}+7`,
      `${UCM(1)}+4+29+UNT+2`,
    ]);
  });

  it.each([
    ["the count of UNE", (g: string) => g.replace("UNE+1", "UNE+2"), "4+29+UNE+2"],
    ["the reference of UNE", (g: string) => g.replace("UNE+1+G1", "UNE+1+GX"), "4+28+UNE+3"],
    ["no UNE", (g: string) => g.replace("UNE+1+G1'", ""), "4+13+UNE"],
    ["an empty group", () => `${ung("G1")}UNE+0+G1'`, "4+32+UNE"],
    ["a missing version", (g: string) => g.replace("+D:96A'U", "'U"), "4+13+UNG+8"],
    [
      "a character of no set",
      (g: string) => g.replace("+UN+D:96A'U", "+\x01+D:96A'U"),
      "4+21+UNG+7",
    ],
  ])("rejects a group for %s, and accepts the other", (_name, change, says) => {
    const one = change(group("G1", order(1)));
    expect(saysOf(`${unb()}${one}${group("G2", order(2))}${unz(2)}`)).toEqual([
      `${UCI}+7`,
      `${UCF("G1")}+${says}`,
      `${UCF("G2")}+7`,
      `${UCM(2)}+7`,
    ]);
    // The other way round: the group at fault is the second.
    const last = saysOf(`${unb()}${group("G2", order(2))}${one}${unz(2)}`);
    expect(last.at(-1)).toBe(`${UCF("G1")}+${says}`);
    expect(last.slice(0, -1)).toEqual([`${UCI}+7`, `${UCF("G2")}+7`, `${UCM(2)}+7`]);
  });

  it("charges what is wrong with a UNE that closes nothing to no group", () => {
    const stray = "UNE+1+G\x01'";
    const file = `${unb()}${group("G1", order(1))}${stray}${unz(1)}`;
    const { interchanges } = validate(bytesOf(file), { summary: true });
    expect(interchanges[0]?.groups).toMatchObject([{ reference: "G1", errorCount: 0 }]);
    expect(interchanges[0]?.errorCount).toBe(2);
  });

  it("names, in a file that is not taken, the groups and messages at fault only", () => {
    const bad = order(1).replace("UNT+9", "UNT+8");
    const file = `${unb()}${group("G1", order(1))}${group("G2", bad, order(2))}${unz(2)}`;
    expect(saysOf(file, { rejected: true })).toEqual([
      `${UCI}+4`,
      `${UCF("G2")}+4`,
      `${UCM(1)}+4+29+UNT+2`,
    ]);
  });
});

describe("an interchange with many groups", () => {
  it("names the messages outside them, when a partner's rules let those through", () => {
    const overrides = [
      {
        directory: { agency: "UN", version: "D", release: "96A" },
        severity: { GROUPS_AND_MESSAGES_MIXED: "warning" },
      } as const,
    ];
    const bad = order(2).replace("UNT+9", "UNT+8");
    const file = `${unb()}${group("G1", order(1))}${bad}${unz(1)}`;
    expect(saysOf(file, { validate: { registries: corpusRegistries, overrides } })).toEqual([
      `${UCI}+7`,
      `${UCM(2)}+4+29+UNT+2`,
      `${UCF("G1")}+7`,
      `${UCM(1)}+7`,
    ]);
  });

  it("is answered in a time that does not grow with their number", () => {
    const n = 40_000;
    const groups = Array.from({ length: n }, (_, i) =>
      group(`G${i}`, `UNH+${i}+ORDERS:D:96A:UN'BGM+220'UNT+3+${i}'`),
    );
    const started = performance.now();
    const { interchanges } = acknowledge(bytesOf(`${unb()}${groups.join("")}${unz(n)}`), {
      reference: "C1",
    });
    expect(performance.now() - started).toBeLessThan(10_000);
    const reading = readContrl(interchanges[0]?.contrl as Uint8Array);
    expect(reading.acknowledgements[0]?.groups).toHaveLength(n);
    expect(reading.acknowledgements[0]?.messages).toHaveLength(n);
  }, 30_000);
});

describe("interchanges that hold acknowledgements", () => {
  const contrl = (n: number) => `UNH+${n}+CONTRL:D:3:UN'UCI+X+THEM:14+US:14+7'UNT+3+${n}'`;

  it("are not answered when they hold nothing else, whatever they ask", () => {
    for (const file of [
      `${unb()}${contrl(1)}${unz(1)}`,
      `${unb()}${contrl(1)}${contrl(2)}${unz(3)}`,
      `${unb()}${contrl(1).replace("UNT+3", "UNT+4")}${unz(1)}`,
    ]) {
      for (const options of [{}, { always: true }, { rejected: true }]) {
        expect(saysOf(file, options)).toEqual(["no CONTRL: only_acknowledgements"]);
      }
    }
  });

  it("are answered as if they had none when they hold business messages too", () => {
    expect(saysOf(`${unb()}${order(1)}${contrl(2)}${unz(2)}`)).toEqual([`${UCI}+7`, `${UCM(1)}+7`]);
  });

  it("tell the receiver of their own errors, and not the partner", () => {
    const broken = contrl(2).replace("UNT+3", "UNT+4");
    const answers = (file: string) =>
      acknowledge(bytesOf(file), { reference: "C1", now: NOW }).interchanges[0];
    const mixed = answers(`${unb()}${order(1)}${broken}${unz(2)}`);
    expect(mixed?.outcome).toBe("partially_rejected");
    expect(textOf(mixed?.contrl as Uint8Array)).not.toContain("CONTRL:D:3:UN+4");
    expect(readContrl(mixed?.contrl as Uint8Array).acknowledgements).toMatchObject([
      { status: "accepted", messages: [{ reference: "1", status: "accepted" }] },
    ]);
    expect(answers(`${unb()}${broken}${unz(1)}`)).toMatchObject({
      outcome: "partially_rejected",
      contrl: null,
    });
    expect(answers(`${unb()}${contrl(1)}${unz(2)}`)).toMatchObject({
      outcome: "rejected",
      contrl: null,
    });
  });
});

describe("what UNB asks for", () => {
  it("is an answer with 1, a receipt with 2, and nothing otherwise", () => {
    const file = (request: string, body = order(1)) => `${unb("4", request)}${body}${unz(1)}`;
    const ok = (request: string) => saysOf(file(request).replaceAll("D:96A", "D:01B"));
    expect(ok("1")).toEqual([`${UCI}+7`, "UCM+1+ORDERS:D:01B:UN+7"]);
    expect(ok("2")).toEqual([`${UCI}+8`]);
    expect(ok("")).toEqual(["no CONTRL: not_requested"]);
    expect(ok("0")).toEqual(["no CONTRL: not_requested"]);
  });

  it("does not hide a rejection behind a receipt", () => {
    const file = `${unb("4", "2")}${order(1)}${unz(3)}`;
    expect(saysOf(file)).toEqual([`${UCI}+4+29+UNZ+2`]);
    expect(saysOf(`${unb("4", "2")}${order(1)}${unz(1)}`, { rejected: true })).toEqual([
      `${UCI}+4`,
    ]);
  });
});

describe("a CONTRL as partners write them", () => {
  const reading = (...says: string[]) =>
    readContrl(
      bytesOf(
        `UNB+UNOA:3+THEM:14+US:14+301015:0900+C1'UNH+1+CONTRL:D:3:UN'${says.map((s) => `${s}'`).join("")}UNT+${says.length + 2}+1'UNZ+1+C1'`,
      ),
    );
  const read = (...says: string[]) => {
    const { complete, acknowledgements } = reading(...says);
    expect(complete).toBe(true);
    return acknowledgements;
  };
  const sent = (messages: string[] = ["1", "2"]): SentInterchange => ({
    reference: "IC1",
    sender: "US",
    senderQualifier: "14",
    recipient: "THEM",
    recipientQualifier: "14",
    messages,
  });

  it("rejects a group, and so the interchange in part, without naming a message", () => {
    const [answer] = read(`${UCI}+7`, `${UCF("G1")}+4+29+UNE+2`, `${UCF("G2")}+7`, `${UCM(1)}+7`);
    expect(answer).toMatchObject({
      status: "accepted",
      outcome: "partially_rejected",
      groups: [
        {
          reference: "G1",
          sender: ["A", "1"],
          recipient: ["B", "1"],
          status: "rejected",
          code: "29",
          segment: "UNE",
          element: 1,
        },
        { reference: "G2", status: "accepted", code: null },
      ],
      messages: [{ reference: "1", group: "G2", status: "accepted" }],
    });
  });

  it("names the group of each message, and none without a UCF", () => {
    const [answer] = read(
      `${UCI}+7`,
      `${UCF("G1")}+7`,
      `${UCM(1)}+4`,
      "UCS+4",
      "UCD+39+5:2:3",
      `${UCF("G2")}+7`,
      `${UCM(1)}+7`,
    );
    expect(answer?.messages).toMatchObject([
      {
        group: "G1",
        status: "rejected",
        segmentErrors: [
          { position: 4, elements: [{ code: "39", element: 4, component: 2, repetition: 3 }] },
        ],
      },
      { group: "G2", status: "accepted", segmentErrors: [] },
    ]);
    expect(read(`${UCI}+7`, `${UCM(1)}+7`)[0]).toMatchObject({
      groups: [],
      messages: [{ group: null }],
    });
  });

  it("accepts the messages it does not name, when it accepts the interchange", () => {
    for (const says of [[`${UCI}+7`], [`${UCI}+7`, `${UCM(1)}+7`]]) {
      const { correlations, pending } = correlate(read(...says), [sent()]);
      expect(correlations).toMatchObject([{ sent: sent(), problems: [] }]);
      expect(pending).toEqual([]);
    }
  });

  it("names a message that was not sent: that is a problem, and the match stays", () => {
    const { correlations } = correlate(read(`${UCI}+7`, `${UCM(9)}+4+13`), [sent()]);
    expect(correlations).toMatchObject([{ sent: sent(), problems: ["UNKNOWN_MESSAGE"] }]);
  });

  it("says first that the interchange was received, then what became of it", () => {
    const received = `${UCI}+8`;
    const accepted = `${UCI}+7`;
    for (const order of [
      [received, accepted],
      [accepted, received],
      [received, received, accepted],
    ]) {
      const { correlations, pending } = correlate(read(...order), [sent()]);
      expect(correlations.map((c) => c.problems)).toEqual(order.map(() => []));
      expect(correlations.every((c) => c.sent !== null)).toBe(true);
      expect(pending).toEqual([]);
    }
    // A receipt is not an answer: the interchange still waits for one.
    expect(correlate(read(received), [sent()]).pending).toEqual([sent()]);
    // And two answers are one too many.
    expect(
      correlate(read(accepted, received, accepted), [sent()]).correlations.map((c) => c.problems),
    ).toEqual([[], [], ["DUPLICATE_ACKNOWLEDGEMENT"]]);
  });

  it("knows nothing of the interchange it names, or has the parties of another", () => {
    const { correlations, pending } = correlate(
      read("UCI+IC9+US:14+THEM:14+7", "UCI+IC1+US:14+OTHERS:14+4", "UCI+IC9+US:14+THEM:14+8"),
      [sent()],
    );
    expect(correlations.map((c) => [c.sent, c.problems])).toEqual([
      [null, ["UNKNOWN_INTERCHANGE"]],
      [null, ["PARTIES_DIFFER"]],
      [null, ["UNKNOWN_INTERCHANGE"]],
    ]);
    expect(pending).toEqual([sent()]);
  });

  it("is not whole when a part of it is about nothing: it could be a rejection", () => {
    for (const [says, tag] of [
      [[`${UCM(1)}+4+12`, `${UCI}+7`], "UCM"],
      [[`${UCF("G1")}+4`, `${UCI}+7`], "UCF"],
      [["UCS+1+13", `${UCI}+7`], "UCS"],
      [["UCD+13+2", `${UCI}+7`], "UCD"],
      [[`${UCI}+7`, "UCS+3+15"], "UCS"],
      [[`${UCI}+7`, `${UCM(1)}+4`, "UCD+13+2"], "UCD"],
      [[`${UCI}+7`, `${UCM(1)}+4`, "UCS+3", `${UCF("G1")}+7`, "UCS+3+15", "UCD+13+2"], "UCS"],
      [["FTX+AAI"], "UNH"],
      [[], "UNH"],
    ] as const) {
      const { complete, stopped, acknowledgements } = reading(...says);
      expect(complete, says.join()).toBe(false);
      expect(stopped, says.join()).toMatchObject({ code: "RESPONSE_OF_NOTHING", tag });
      expect(acknowledgements).toHaveLength(says.some((one) => one.startsWith("UCI")) ? 1 : 0);
    }
  });

  it("rejects in part an interchange only received when a part of it is rejected", () => {
    const outcome = (...says: string[]) => read(...says)[0]?.outcome;
    expect(outcome(`${UCI}+8`, `${UCM(1)}+7`)).toBe("received");
    expect(outcome(`${UCI}+8`, `${UCM(1)}+4+12`)).toBe("partially_rejected");
    expect(outcome(`${UCI}+8`, `${UCF("G1")}+4+29+UNE+2`)).toBe("partially_rejected");
    const { correlations, pending } = correlate(read(`${UCI}+8`, `${UCM(1)}+4`), [sent()]);
    expect(correlations).toMatchObject([{ sent: sent(), problems: [] }]);
    expect(pending).toEqual([]);
  });

  it("is unknown when an action that decides is not one of the standard, and is then no answer", () => {
    for (const says of [
      [`${UCI}+5`],
      [`${UCI}`],
      [`${UCI}+7`, `${UCM(1)}+5`],
      [`${UCI}+7`, `${UCF("G1")}+5`],
    ]) {
      const acknowledgements = read(...says);
      expect(acknowledgements[0]?.outcome).toBe("unknown");
      expect(correlate(acknowledgements, [sent()]).pending).toEqual([sent()]);
    }
    // What is rejected is known, whatever else is not.
    expect(read(`${UCI}+7`, `${UCM(1)}+5`, `${UCM(2)}+4+12`)[0]?.outcome).toBe(
      "partially_rejected",
    );
    expect(read(`${UCI}+4`, `${UCM(1)}+5`)[0]?.outcome).toBe("rejected");
  });

  it("is odd in ways that change nothing: empty values, other segments", () => {
    expect(read(`${UCI}+7`, "FTX+AAI")).toMatchObject([
      { reference: "IC1", outcome: "accepted", groups: [], messages: [] },
    ]);
    expect(read("UCI")).toMatchObject([
      {
        reference: "",
        sender: [],
        recipient: [],
        action: "",
        status: "unknown",
        outcome: "unknown",
      },
    ]);
    expect(read(`${UCI}+9`)).toMatchObject([{ status: "unknown", outcome: "unknown" }]);
  });

  it("gives no acknowledgement when it is cut, at whatever byte: the rest might reject", () => {
    const text = `UNB+UNOA:3+THEM:14+US:14+301015:0900+C1'UNH+1+CONTRL:D:3:UN'${UCI}+7'${UCM(1)}+7'${UCM(2)}+4+13'UNT+5+1'UNZ+1+C1'`;
    const start = text.indexOf("UNH");
    const whole = text.indexOf("UNZ");
    for (let cut = 0; cut <= text.length; cut++) {
      const { acknowledgements, complete, stopped } = readContrl(bytesOf(text.slice(0, cut)));
      expect(
        acknowledgements.map((a) => a.outcome),
        `cut at ${cut}`,
      ).toEqual(cut >= whole ? ["partially_rejected"] : []);
      // Whole only with its UNZ: another CONTRL may have been before it, or after the cut.
      if (cut > start) {
        expect(complete, `cut at ${cut}`).toBe(cut === text.length);
        expect(stopped === null).toBe(complete);
        expect(stopped?.code ?? "").toMatch(
          /^(UNEXPECTED_END_OF_FILE|ACKNOWLEDGEMENT_NOT_WHOLE|)$/,
        );
      }
    }
  });

  it("goes on after a CONTRL with no UNT, and says that one was not whole", () => {
    const head = "UNB+UNOA:3+THEM:14+US:14+301015:0900+C1'";
    const message = (n: number, end: string) =>
      `UNH+${n}+CONTRL:D:3:UN'UCI+IC${n}+US+THEM+7'${end}`;
    const text = `${head}${message(1, "")}${message(2, "UNT+3+2'")}UNZ+2+C1'`;
    const reading = readContrl(bytesOf(text));
    expect(reading.acknowledgements.map((a) => a.reference)).toEqual(["IC2"]);
    expect(reading).toMatchObject({
      complete: false,
      stopped: { code: "ACKNOWLEDGEMENT_NOT_WHOLE", segment: 4, tag: "UNH" },
    });
    expect(reading.stopped?.message).toContain("UNT");
  });

  it("is whole as partners write it: zeros before a count, groups, line breaks, orders beside it", () => {
    const head = "UNB+UNOB:3+THEM:14+US:14+301015:0900+C1'\n";
    const body = `UNH+1+CONTRL:D:3:UN'\n${UCI}+7'\nFTX+AAI+++SEE YOU'\nUNT+0004+1'\n`;
    for (const text of [
      `${head}${body}UNZ+01+C1'\n`,
      `${head}${ung("G1")}${body}UNE+1+G1'UNZ+1+C1'`,
      `${head}${body}${order(2)}UNZ+2+C1'`,
      `${head}UNZ+0+C1'${head}${body}UNZ+1+C1'`,
    ]) {
      const { complete, acknowledgements } = readContrl(bytesOf(text));
      expect([complete, acknowledgements.length], text).toEqual([true, 1]);
    }
    // No CONTRL at all is nothing wrong with one.
    expect(readContrl(bytesOf(""))).toEqual({
      acknowledgements: [],
      complete: true,
      stopped: null,
    });
  });

  it("is not whole when its envelopes say that something is missing, or out of its place", () => {
    const head = "UNB+UNOA:3+THEM:14+US:14+301015:0900+C1'";
    const body = `UNH+1+CONTRL:D:3:UN'${UCI}+7'${UCM(1)}+7'`;
    for (const [name, text, found, tag] of [
      // Lines were lost: one of them may have rejected a message.
      ["the count of UNT", `${head}${body}UNT+6+1'UNZ+1+C1'`, 0, "UNT"],
      ["the reference of UNT", `${head}${body}UNT+4+2'UNZ+1+C1'`, 0, "UNT"],
      ["the count of UNZ", `${head}${body}UNT+4+1'UNZ+2+C1'`, 1, "UNZ"],
      ["no UNZ", `${head}${body}UNT+4+1'`, 1, null],
      // Nobody can tell whether lines were lost.
      ["a UNT without a count", `${head}${body}UNT++1'UNZ+1+C1'`, 0, "UNT"],
      ["a UNT whose count is no number", `${head}${body}UNT+X+1'UNZ+1+C1'`, 0, "UNT"],
      ["a UNT without a reference", `${head}${body}UNT+4'UNZ+1+C1'`, 0, "UNT"],
      ["a UNZ without a count", `${head}${body}UNT+4+1'UNZ++C1'`, 1, "UNZ"],
      ["a UNZ without a reference", `${head}${body}UNT+4+1'UNZ+1'`, 1, "UNZ"],
      [
        "a CONTRL outside the groups, which UNZ does not count",
        `${head}${body}UNT+4+1'${ung("G1")}${body}UNT+4+1'UNE+1+G1'UNZ+1+C1'`,
        2,
        "UNG",
      ],
      [
        "a message without a type",
        `${head}${body.replace("+CONTRL:D:3:UN", "")}UNT+4+1'UNZ+1+C1'`,
        0,
        "UNH",
      ],
      ["a segment after UNT", `${head}${body}UNT+4+1'${UCM(2)}+4+12'UNZ+1+C1'`, 1, "UCM"],
    ] as const) {
      const { complete, stopped, acknowledgements } = readContrl(bytesOf(text));
      expect(complete, name).toBe(false);
      expect(stopped, name).toMatchObject({ code: "ACKNOWLEDGEMENT_NOT_WHOLE" });
      if (tag !== null) {
        expect(stopped?.tag, name).toBe(tag);
      }
      // What is whole is given, and a message that is not is left out.
      expect(acknowledgements, name).toHaveLength(found);
    }
  });
});
