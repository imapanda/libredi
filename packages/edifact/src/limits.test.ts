import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  correlate,
  type InterchangeAcknowledgement,
  parseMessages,
  readContrl,
  type SentInterchange,
  validate,
} from "./index.ts";
import { readSample, samples } from "./testing/corpus.ts";
import { bytesOf, contrlOf } from "./testing/helpers.ts";
import { LIMIT_FILES, type LimitResult } from "./testing/limits-run.ts";

/*
 * What one file can make the engine hold and compute. The limits are far above what a partner
 * sends (the README lists them), and a file over one ends in an issue with a position, like any
 * other file that is not right: the service that reads it goes on.
 */

const SCRIPT = fileURLToPath(new URL("testing/limits-run.ts", import.meta.url));
/** Half of what Node.js gives itself in the container of the worker (512 MiB). */
const HEAP_MIB = 128;

describe("a file of a few megabytes made of one thing only", () => {
  /** What stops the check, or null when the file is read to its end. */
  const expected: Record<string, Partial<LimitResult> & { stop: string | null }> = {
    "components of a sender": { stop: "SEGMENT_TOO_LONG" },
    "characters of a recipient": { stop: "SEGMENT_TOO_LONG" },
    "components of an element": { stop: "SEGMENT_TOO_LONG" },
    "elements of a segment": { stop: "SEGMENT_TOO_LONG" },
    "segments with as many components as they may have": { stop: null },
    "senders with as many components as they may have": { stop: null },
    "segments of a message": { stop: "MESSAGE_TOO_LARGE" },
    "segments outside messages": { stop: "TOO_MANY_ISSUES" },
    "UNA strings": { stop: "TOO_MANY_RECORDS", records: 100_000 },
    // The last one begins an interchange that is not read, and is counted as such.
    interchanges: { stop: "TOO_MANY_RECORDS", records: 100_001 },
    messages: { stop: "TOO_MANY_RECORDS", records: 100_000 },
    "units of four bytes": { stop: "TOO_MANY_RECORDS", parse: "TOO_MANY_RECORDS" },
    "groups of nothing": { stop: "TOO_MANY_RECORDS" },
    "long values of an envelope": { stop: null },
    "long values of a CONTRL": { stop: null, stopped: null },
    "invalid characters": { stop: "TOO_MANY_ISSUES" },
    "UCI of a CONTRL": { stop: null, stopped: "TOO_MANY_ACKNOWLEDGEMENTS" },
    "UCM of a CONTRL": { stop: null, stopped: "TOO_MANY_ACKNOWLEDGEMENTS" },
    "UCD of a CONTRL": { stop: null, stopped: "TOO_MANY_ACKNOWLEDGEMENTS" },
    "components of a UCI": { stop: null, stopped: null },
  };

  it("is tried for each thing", () => {
    expect(Object.keys(expected)).toEqual(LIMIT_FILES);
  });

  it.each(LIMIT_FILES)(
    `is read, or refused, in ${HEAP_MIB} MiB of heap: %s`,
    async (name) => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        `--max-old-space-size=${HEAP_MIB}`,
        "--no-warnings",
        SCRIPT,
        name,
      ]);
      const result = JSON.parse(stdout) as LimitResult;
      const { stop, ...rest } = expected[name] as (typeof expected)[string];
      expect(result).toMatchObject({ ...rest, stop, complete: stop === null });
    },
    120_000,
  );
});

describe("the work for a CONTRL grows as its size", () => {
  /** How many items the loops over arrays go through in `work`: spreads and copies are loops too. */
  function iterated(work: () => void): number {
    const original = Array.prototype[Symbol.iterator];
    let count = 0;
    Array.prototype[Symbol.iterator] = function* (this: unknown[]) {
      for (let i = 0; i < this.length; i++) {
        count++;
        yield this[i];
      }
    } as typeof original;
    try {
      work();
    } finally {
      Array.prototype[Symbol.iterator] = original;
    }
    return count;
  }

  const file = (body: string) => bytesOf(contrlOf(body));

  it.each([
    ["UCD", "UCI+1+A+B+7'UCM+1+A+4'UCS+2'", "UCD+12+3:1'"],
    ["UCS", "UCI+1+A+B+7'UCM+1+A+4'", "UCS+2+12'"],
    ["UCM", "UCI+1+A+B+7'", "UCM+1+ORDERS:D:96A:UN+7'"],
    ["UCI", "", "UCI+1+A+B+7'"],
  ])("when its %s segments are ten times as many", (_tag, head, segment) => {
    const work = (n: number) =>
      iterated(() => {
        const { complete } = readContrl(file(head + segment.repeat(n)));
        expect(complete).toBe(true);
      });
    expect(work(4000)).toBeLessThan(20 * work(400) + 4000);
  });

  it("keeps every response of a large answer, in order", () => {
    const messages = Array.from(
      { length: 10_000 },
      (_unused, i) => `UCM+M${i}+ORDERS:D:96A:UN+4'UCS+3'UCD+12+2:1'UCD+39+3'`,
    );
    const { acknowledgements, complete } = readContrl(file(`UCI+1+A+B+7'${messages.join("")}`));
    expect(complete).toBe(true);
    const [answer] = acknowledgements;
    expect(answer?.messages.map((m) => m.reference)).toEqual(messages.map((_, i) => `M${i}`));
    expect(answer?.messages.at(-1)?.segmentErrors).toEqual([
      {
        position: 3,
        code: null,
        elements: [
          { code: "12", element: 1, component: 1, repetition: null },
          { code: "39", element: 2, component: null, repetition: null },
        ],
      },
    ]);
  });

  it("stops at the 100,001st response, and gives the acknowledgements that were whole", () => {
    const most = 100_000;
    const body = `UCI+1+A+B+7'UCM+1+A+7'UCI+2+A+B+7'${"UCM+1+ORDERS:D:96A:UN+7'".repeat(most - 3)}`;
    const all = readContrl(file(body));
    expect(all).toMatchObject({ complete: true, stopped: null });
    expect(all.acknowledgements.map((a) => a.messages.length)).toEqual([1, most - 3]);
    // The last one rejects: what was read of its interchange says that all is accepted.
    const over = readContrl(file(`${body}UCM+LAST+ORDERS:D:96A:UN+4'`));
    expect(over.complete).toBe(false);
    expect(over.stopped).toMatchObject({
      code: "TOO_MANY_ACKNOWLEDGEMENTS",
      segment: most + 3,
      tag: "UCM",
      line: 1,
    });
    expect(over.acknowledgements.map((a) => a.reference)).toEqual(["1"]);
  });
});

describe("what is kept of a file", () => {
  it("has the first 100 characters of a long value, and the value itself is in the file", () => {
    const long = `${"É".repeat(60)}${"?+".repeat(50)}END`;
    const text = `UNB+UNOW:4+${long}:14+R:14+20300101:0830+${long}'UNH+${long}+X:D:96A:UN'UNT+2+1'UNZ+1+1'`;
    const bytes = new Uint8Array(Buffer.from(text, "utf8"));
    const kept = `${"É".repeat(60)}${"+".repeat(40)}`;
    const [summary] = validate(bytes, { summary: true }).interchanges;
    expect(summary).toMatchObject({
      reference: kept,
      sender: [kept, "14"],
      recipient: ["R", "14"],
    });
    expect(summary?.messages[0]?.reference).toBe(kept);
    const [message] = [...parseMessages(bytes)];
    expect(message?.unh.text(1)).toBe(`${"É".repeat(60)}${"+".repeat(50)}END`);
    expect(message?.unh.excerpt(1, 1, 1000)).toBe(message?.unh.text(1));
    expect(message?.unh.excerpt(1, 2, 10)).toBeUndefined();
  });

  it("is, of a CONTRL, its references whatever their length up to there", () => {
    const reference = "R".repeat(100);
    const body = `UCI+${reference}+A+B+7'UCM+${reference}TOO-LONG+ORDERS:D:96A:UN+7'`;
    const [answer] = readContrl(bytesOf(contrlOf(body))).acknowledgements;
    expect(answer?.reference).toBe(reference);
    expect(answer?.messages[0]?.reference).toBe(reference);
  });
});

describe("the records of a summary", () => {
  const MOST = 100_000;
  const messages = (n: number) =>
    `UNB+UNOA:3+S+R+300101:0830+C1'${"UNH+1+X:D:96A:UN'UNT+2+1'".repeat(n)}UNZ+${n}+C1'`;

  it("are 100,000 interchanges and messages, the last one and its UNZ included", () => {
    const full = validate(bytesOf(messages(MOST - 1)), { summary: true });
    expect(full).toMatchObject({ valid: true, complete: true, messageCount: MOST - 1 });
    const over = validate(bytesOf(messages(MOST)), { summary: true });
    expect(over).toMatchObject({ valid: false, complete: false, messageCount: MOST - 1 });
    expect(over.stopped).toMatchObject({
      code: "TOO_MANY_RECORDS",
      position: { segment: 2 * MOST, tag: "UNH" },
    });
    // Whoever asks for more gets it, up to what the parser reads.
    const more = validate(bytesOf(messages(MOST)), { summary: true, maxRecords: MOST + 1 });
    expect(more).toMatchObject({ valid: true, complete: true, messageCount: MOST });
    for (const maxRecords of [0, 1.5, 1_000_001, Number.NaN]) {
      expect(() => validate(bytesOf(messages(1)), { summary: true, maxRecords })).toThrow(
        RangeError,
      );
    }
    // Without a summary nothing is kept, and the file is checked to its end.
    expect(validate(bytesOf(messages(MOST)))).toMatchObject({ valid: true, messageCount: MOST });
  });
});

describe("the work to match acknowledgements grows with their number", () => {
  it("when every interchange sent has the same reference", () => {
    let reads = 0;
    const sentTo = (i: number): SentInterchange => ({
      reference: "1",
      get sender() {
        reads++;
        return "US";
      },
      get recipient() {
        reads++;
        return `P${i}`;
      },
    });
    const answerOf = (i: number): InterchangeAcknowledgement => ({
      reference: "1",
      sender: ["US"],
      recipient: [`P${i}`],
      action: "7",
      status: "accepted",
      messages: [],
      outcome: "accepted",
      code: null,
      segment: null,
      element: null,
      component: null,
      repetition: null,
      groups: [],
    });
    const work = (n: number): number => {
      const all = Array.from({ length: n }, (_unused, i) => i);
      const sent = all.map(sentTo);
      reads = 0;
      const { correlations, pending } = correlate(all.toReversed().map(answerOf), sent);
      expect(correlations.every((c) => c.problems.length === 0)).toBe(true);
      expect(pending).toEqual([]);
      return reads;
    };
    expect(work(3000)).toBeLessThan(20 * work(300));
  });

  it("when none of the interchanges sent has the qualifier of the acknowledgement", () => {
    let reads = 0;
    const work = (n: number): number => {
      const sent = Array.from(
        { length: n },
        (_unused, i): SentInterchange => ({
          reference: "1",
          sender: "US",
          recipient: "THEM",
          recipientQualifier: "14",
          get senderQualifier() {
            reads++;
            return i % 2 === 0 ? "14" : "1";
          },
        }),
      );
      const file = `UCI+1+US:ZZ+THEM:14+7'`.repeat(n);
      const { acknowledgements } = readContrl(bytesOf(contrlOf(file)));
      reads = 0;
      const { correlations, pending } = correlate(acknowledgements, sent);
      expect(correlations.every((c) => c.problems[0] === "PARTIES_DIFFER")).toBe(true);
      expect(pending).toHaveLength(n);
      return reads;
    };
    expect(work(3000)).toBeLessThan(20 * work(300));
  });

  it("and gives each acknowledgement the first interchange sent that it fits", () => {
    const sent = ["14", undefined, "1", "14"].map(
      (qualifier, i): SentInterchange => ({
        reference: "1",
        sender: "US",
        recipient: "THEM",
        messages: [`M${i}`],
        ...(qualifier === undefined ? {} : { senderQualifier: qualifier }),
      }),
    );
    const answers = ["US:1", "US:14", "US", "US:14", "US:14"].map(
      (sender) => `UCI+1+${sender}+THEM+7'`,
    );
    const { acknowledgements } = readContrl(bytesOf(contrlOf(answers.join(""))));
    const { correlations } = correlate(acknowledgements, sent);
    expect(correlations.map((c) => c.sent?.messages?.[0])).toEqual([
      "M1",
      "M0",
      "M2",
      "M3",
      undefined,
    ]);
  });

  it("and matches once an interchange that is listed twice", () => {
    const sent = { reference: "1", sender: "US", recipient: "THEM" };
    const [answer] = readContrl(bytesOf(contrlOf("UCI+1+US+THEM+7'"))).acknowledgements as [
      InterchangeAcknowledgement,
    ];
    const { correlations, pending } = correlate([answer, answer], [sent, sent]);
    expect(correlations.map((c) => c.problems)).toEqual([[], ["DUPLICATE_ACKNOWLEDGEMENT"]]);
    expect(pending).toEqual([]);
  });
});

describe("the limits", () => {
  it("are far above every sample", () => {
    for (const name of samples("valid")) {
      const bytes = readSample("valid", name);
      // A segment ends with one of these two in the corpus; 65,536 bytes is the limit.
      const longest = Math.max(
        ...Buffer.from(bytes)
          .toString("latin1")
          .split(/['~]/)
          .map((s) => s.length),
      );
      expect(longest, name).toBeLessThan(1000);
    }
  });
});
