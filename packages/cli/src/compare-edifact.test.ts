import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareInterchanges } from "./compare-edifact.ts";
import { RULE_NAMES, rulesWith } from "./edifact-rules.ts";
import { cli } from "./testing.ts";

/*
 * `libredi compare-edifact` on fictitious documents. What a rule may take as equal, and above all
 * what none may: each rule has its real-looking differences here, and every value of an invoice
 * is changed, one at a time, to see that nothing lets it through.
 */

const fixtures = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));

/** An invoice as Libredi writes it: the parts a test changes, then the rest. */
const invoice = [
  "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950'",
  "UNH+1+INVOIC:D:96A:UN:EAN008'",
  "BGM+380+INV-2030-0101+9'",
  "DTM+137:20301025:102'",
  "DTM+35:20301022:102'",
  "RFF+ON:PO-0100'",
  "RFF+AAK:DES-0100'",
  "NAD+SU+9520000000035::9'",
  "RFF+VA:FR00000000000'",
  "NAD+BY+9520000000011::9'",
  "CUX+2:EUR:4'",
  "LIN+1++9520000010010:EN'",
  "PIA+1+SUP-001:SA'",
  "QTY+47:12:PCE'",
  "MOA+203:12.00'",
  "PRI+AAA:1.00'",
  "TAX+7+VAT+++:::5.5+S'",
  "LIN+2++9520000010027:EN'",
  "QTY+47:1250:PCE'",
  "MOA+203:1875.00'",
  "PRI+AAA:1.5'",
  "FTX+AAI+++SAMPLE TEXT'",
  "UNS+S'",
  "CNT+2:2'",
  "MOA+79:1887.00'",
  "MOA+176:103.79'",
  "MOA+77:1990.79'",
  "UNT+27+1'",
  "UNZ+1+IC000950'",
];

/** The same segments with some replaced (by their text, whole), removed or added after. */
function changed(segments: readonly string[], changes: Readonly<Record<string, string>>) {
  const left = new Set(Object.keys(changes));
  const result = segments.flatMap((segment) => {
    const change = changes[segment];
    if (change === undefined) return [segment];
    left.delete(segment);
    return change === "" ? [] : change.split("\n");
  });
  expect([...left], "segments to change that are not there").toEqual([]);
  // The count of UNT follows, as any tool writes it.
  const count = result.length - 2;
  return result.map((segment) => segment.replace(/^UNT\+27\+/, `UNT+${count}+`));
}

interface Json {
  result: string;
  summary: Record<string, number>;
  rules: { rule: string; on: boolean; applied: number; text: string }[];
  ignore: { place: string; applied: number }[];
  messages: {
    result: string;
    type: string;
    document: string;
    ours: { file: string; message: string; parties: string } | null;
    theirs: { file: string; message: string; parties: string } | null;
    problem?: string;
    differences?: Record<string, unknown>[];
    aligned?: boolean;
    otherErrors?: Record<"ours" | "theirs", Record<string, number>>;
    absorbed?: { rule: string; segment?: string; ours: string; theirs: string }[];
  }[];
  unreadable: { side: string; file: string; message: string }[];
  otherTypes: { ours: Record<string, number>; theirs: Record<string, number> };
  skipped: { side: string; path: string; reason: string }[];
}

describe("libredi compare-edifact", () => {
  let work: string;
  let next = 0;
  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), "libredi-compare-edifact-"));
  });
  afterAll(async () => {
    await rm(work, { recursive: true, force: true });
  });

  /** Two folders with these files; a text is the one file of its side. */
  async function folders(
    ours: string | Record<string, string>,
    theirs: string | Record<string, string>,
  ): Promise<[string, string]> {
    const folder = join(work, String(next++));
    for (const [side, files] of [
      ["ours", ours],
      ["theirs", theirs],
    ] as const) {
      await mkdir(join(folder, side), { recursive: true });
      for (const [name, text] of Object.entries(
        typeof files === "string" ? { [`${side}.edi`]: files } : files,
      )) {
        await writeFile(join(folder, side, name), text, "latin1");
      }
    }
    return [join(folder, "ours"), join(folder, "theirs")];
  }
  const text = (segments: readonly string[], separator = "\n") =>
    segments.map((segment) => `${segment}${separator}`).join("");
  async function compare(
    ours: string | Record<string, string>,
    theirs: string | Record<string, string>,
    ...args: string[]
  ) {
    const ran = await cli(["compare-edifact", ...(await folders(ours, theirs)), ...args, "--json"]);
    expect(ran.err).toBe("");
    return { status: ran.status, report: JSON.parse(ran.out) as Json };
  }
  const differences = (report: Json) =>
    report.messages.flatMap((message) => message.differences ?? []);
  const absorbed = (report: Json) => report.messages.flatMap((message) => message.absorbed ?? []);

  it("finds two tools' invoice the same, and says what each rule took as equal", async () => {
    // As another tool writes it: its own service characters, references, time and number format.
    const provider = text(
      [
        "UNA;*,# |",
        "UNB*UNOA;3*9520000000035;14*9520000000011;14*301030;1642*000000000000877|",
        ...changed(invoice, {
          "QTY+47:12:PCE'": "QTY+47:12,000:PCE'",
          "MOA+203:12.00'": "MOA+203:12'",
          "PRI+AAA:1.5'": "PRI+AAA:1,50'",
          "TAX+7+VAT+++:::5.5+S'": "TAX+7+VAT+++:::5,50+S++'",
          "LIN+1++9520000010010:EN'": "LIN+1++9520000010010:EN::+++'",
        })
          .slice(1, -1)
          .map((segment) =>
            segment
              .replace(/^(UNH|UNT\+27)\+1/, "$1+000877001")
              .replaceAll(":", ";")
              .replaceAll("+", "*")
              .replaceAll(/\.(?=[0-9])/g, ",")
              .replace(/'$/, "|"),
          ),
        "UNZ*1*000000000000877|",
      ],
      "\r\n",
    );
    // A reference of 15 characters is not one: the provider's own is cut to 14 below.
    const { status, report } = await compare(
      text(invoice, ""),
      provider.replaceAll("000000000000877", "00000000000877"),
    );
    expect(differences(report)).toEqual([]);
    expect([status, report.result]).toEqual([0, "identical"]);
    expect(absorbed(report)).toEqual(
      expect.arrayContaining([
        {
          rule: "separators",
          what: "service characters",
          ours: ":+.? '",
          theirs: ";*,# |",
        },
        { rule: "separators", what: "between segments", ours: "nothing", theirs: '"\\r\\n"' },
        {
          rule: "interchange-reference",
          segment: "UNB",
          element: 5,
          component: 1,
          ours: "IC000950",
          theirs: "00000000000877",
        },
        {
          rule: "preparation-time",
          segment: "UNB",
          element: 4,
          component: 2,
          ours: "1000",
          theirs: "1642",
        },
        {
          rule: "numbers",
          segment: "QTY",
          qualifier: "47",
          within: "LIN 1",
          element: 1,
          component: 2,
          ours: "12",
          theirs: "12,000",
        },
        expect.objectContaining({ rule: "trailing-separators", segment: "LIN", ours: "0" }),
      ]),
    );
    const used = Object.fromEntries(report.rules.map(({ rule, applied }) => [rule, applied]));
    expect(used).toEqual({
      separators: 3, // the service characters, UNA, the line breaks
      "trailing-separators": 2,
      "interchange-reference": 2, // UNB, and UNZ which repeats it
      "message-reference": 2,
      "preparation-time": 1,
      batching: 0,
      numbers: 9,
      "document-time": 0,
      "qualified-order": 0,
    });
  });

  /** For each rule, what it takes as equal, as a change of the invoice. */
  const ABSORBED: [string, Record<string, string>][] = [
    ["trailing-separators", { "LIN+1++9520000010010:EN'": "LIN+1++9520000010010:EN::+'" }],
    [
      "interchange-reference",
      {
        "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950'":
          "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+877'",
        "UNZ+1+IC000950'": "UNZ+1+877'",
      },
    ],
    [
      "message-reference",
      {
        "UNH+1+INVOIC:D:96A:UN:EAN008'": "UNH+M0001+INVOIC:D:96A:UN:EAN008'",
        "UNT+27+1'": "UNT+27+M0001'",
      },
    ],
    [
      "preparation-time",
      {
        "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950'":
          "UNB+UNOA:3+9520000000035:14+9520000000011:14+301031:0015+IC000950'",
      },
    ],
    ["numbers", { "MOA+203:12.00'": "MOA+203:12'", "PRI+AAA:1.5'": "PRI+AAA:01.500'" }],
    ["document-time", { "DTM+137:20301025:102'": "DTM+137:203010251642:203'" }],
    [
      "qualified-order",
      { "RFF+ON:PO-0100'": "RFF+AAK:DES-0100'", "RFF+AAK:DES-0100'": "RFF+ON:PO-0100'" },
    ],
  ];
  it.each(ABSORBED)("has a rule %s that can be turned on and off", async (rule, changes) => {
    const theirs = text(changed(invoice, changes));
    const on = await compare(text(invoice), theirs, "--rule", rule);
    expect([on.status, differences(on.report)]).toEqual([0, []]);
    expect(new Set(absorbed(on.report).map((pair) => pair.rule))).toEqual(new Set([rule]));
    const off = await compare(text(invoice), theirs, "--no-rule", rule);
    expect(off.status).toBe(1);
    expect(differences(off.report).length).toBeGreaterThan(0);
    expect(off.report.rules.find((other) => other.rule === rule)?.on).toBe(false);
  });

  it("takes other service characters and another grouping as equal, unless told not to", async () => {
    const second = changed(invoice, { "BGM+380+INV-2030-0101+9'": "BGM+380+INV-2030-0102+9'" });
    const ours = {
      "1.edi": text(invoice),
      "2.edi": text(second).replaceAll("IC000950", "IC000951"),
    };
    const both = text([
      ...invoice.slice(0, -1),
      ...changed(second, {
        "UNH+1+INVOIC:D:96A:UN:EAN008'": "UNH+2+INVOIC:D:96A:UN:EAN008'",
      }).slice(1, -2),
      "UNT+27+2'",
      "UNZ+2+IC000950'",
    ]);
    const together = await compare(ours, both);
    expect([together.status, together.report.summary["identical"]]).toEqual([0, 2]);
    const apart = await compare(ours, both, "--no-rule", "batching");
    expect(apart.status).toBe(1);
    expect(differences(apart.report)).toEqual(
      Array(2).fill({
        kind: "writing",
        what: "messages in the interchange",
        ours: "1",
        theirs: "2",
      }),
    );
    const written = await compare(text(invoice, ""), text(invoice), "--no-rule", "separators");
    expect(differences(written.report)).toEqual([
      { kind: "writing", what: "between segments", ours: "nothing", theirs: '"\\n"' },
    ]);
  });

  it("finds a reference that one side gives twice, which its partner would take for a duplicate", async () => {
    const number = (n: number) => ({ "BGM+380+INV-2030-0101+9'": `BGM+380+INV-2030-010${n}+9'` });
    const second = changed(invoice, number(2));
    const own = (reference: string, file: readonly string[] = second) =>
      text(file).replaceAll("IC000950", reference);
    const theirs = { "1.edi": text(invoice), "2.edi": own("501") };
    const twice = await compare({ "1.edi": text(invoice), "2.edi": text(second) }, theirs);
    expect(twice.status).toBe(1);
    expect(differences(twice.report)).toEqual([
      {
        kind: "envelope",
        side: "ours",
        code: "INTERCHANGE_REFERENCE_REPEATED",
        message: expect.stringContaining("has its reference, IC000950"),
      },
    ]);
    // The same number to another recipient is another series.
    const other = (from: string) => from.replaceAll("9520000000011", "9520000000059");
    const apart = await compare(
      { "1.edi": text(invoice), "2.edi": other(text(second)) },
      { "1.edi": text(invoice), "2.edi": other(own("501")) },
    );
    expect(apart.status).toBe(0);

    // Two messages of one interchange with the same reference.
    const batch = (reference: number) =>
      text([
        ...invoice.slice(0, -1),
        ...second
          .slice(1, -1)
          .map((segment) =>
            segment
              .replace(/^UNH\+1\+/, `UNH+${reference}+`)
              .replace(/^(UNT\+[0-9]+)\+1'/, `$1+${reference}'`),
          ),
        "UNZ+2+IC000950'",
      ]);
    const repeated = await compare(batch(1), batch(2));
    expect(differences(repeated.report)).toMatchObject([
      { kind: "envelope", side: "ours", code: "MESSAGE_REFERENCE_REPEATED" },
    ]);
  });

  it("says what else is written otherwise, though it changes no value", async () => {
    const ours = text(invoice);
    const said = async (theirs: string) => {
      const { status, report } = await compare(ours, theirs);
      expect(status, theirs.slice(0, 40)).toBe(0);
      return absorbed(report).filter(({ rule }) => rule === "separators");
    };
    expect(await said(ours)).toEqual([]);
    expect(await said(`UNA:+.? '\n${ours}`)).toMatchObject([
      { what: "service string advice (UNA)", ours: "absent", theirs: "present" },
    ]);
    expect(await said(ours.replace("SAMPLE TEXT", "S?AMPLE ?TEXT"))).toMatchObject([
      { what: "release characters that nothing needs", ours: "0", theirs: "2" },
    ]);
    expect(await said(ours.replace("'\nCNT", "'CNT"))).toMatchObject([
      { what: "between segments", ours: '"\\n"', theirs: '"\\n" and nothing' },
    ]);
    const marked = await compare(ours, ours, "--no-rule", "separators");
    expect(marked.status).toBe(0);
    // A second component of a count is a value that the other does not have.
    const unt = invoice.at(-2) as string;
    const more = text(invoice).replace(unt, unt.replace("+1'", ":9+1'"));
    expect((await compare(ours, more)).status).toBe(1);
  });

  it("compares the segments that end a message and an interchange, and says how a count is written", async () => {
    const last = invoice.at(-1) as string;
    const more = await compare(
      text(invoice),
      text(changed(invoice, { [last]: "UNZ+1+IC000950+X'" })),
    );
    expect(more.status).toBe(1);
    // Both: the file is not valid, and what is in it that should not be.
    expect(differences(more.report)).toMatchObject([
      { kind: "envelope", side: "theirs", code: "UNEXPECTED_ELEMENT" },
      { kind: "element", segment: "UNZ", element: 3, ours: { value: "" }, theirs: { value: "X" } },
    ]);
    const unt = invoice.at(-2) as string;
    const padded = { [unt]: unt.replace(/\+([0-9]+)\+/, "+00$1+") };
    const written = await compare(text(invoice), text(changed(invoice, padded)));
    expect(written.status).toBe(0);
    expect(absorbed(written.report)).toMatchObject([
      { rule: "numbers", segment: "UNT", what: "count of UNT" },
    ]);
    const off = await compare(
      text(invoice),
      text(changed(invoice, padded)),
      "--no-rule",
      "numbers",
    );
    expect(differences(off.report)).toMatchObject([{ kind: "writing", what: "count of UNT" }]);
  });

  it("finds no segment moved when two references before the same date differ", async () => {
    const reference = invoice.find((segment) => segment.startsWith("RFF+")) as string;
    const before = (qualifier: string, day: string) =>
      text(
        changed(invoice, {
          [reference]: `RFF+${qualifier}:1'\nDTM+171:203001${day}:102'\n${reference}`,
          [invoice.at(-2) as string]: (invoice.at(-2) as string).replace(
            /\+([0-9]+)\+/,
            (_, count) => `+${Number(count) + 2}+`,
          ),
        }),
      );
    const { report } = await compare(before("AAK", "01"), before("DQ", "02"));
    expect(differences(report).map((one) => [one["kind"], one["segment"]])).toEqual([
      ["element", "RFF"],
      ["element", "DTM"],
    ]);
  });

  /**
   * Differences that look like what a rule is for, and that a partner would see: with every rule
   * on, each must still be one.
   */
  const REAL: [string, string, Record<string, string>][] = [
    [
      "trailing-separators",
      "a code list qualifier left out",
      {
        "LIN+1++9520000010010:EN'": "LIN+1++9520000010010'",
      },
    ],
    [
      "trailing-separators",
      "a rate one element too early",
      {
        "TAX+7+VAT+++:::5.5+S'": "TAX+7+VAT++:::5.5+S'",
      },
    ],
    [
      "interchange-reference",
      "a reference over 14 characters",
      {
        "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950'":
          "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+000000000000950'",
        "UNZ+1+IC000950'": "UNZ+1+000000000000950'",
      },
    ],
    [
      "interchange-reference",
      "an end that closes another interchange",
      {
        "UNZ+1+IC000950'": "UNZ+1+IC000949'",
      },
    ],
    ["message-reference", "an end that closes another message", { "UNT+27+1'": "UNT+27+2'" }],
    [
      "preparation-time",
      "a day that does not exist",
      {
        "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950'":
          "UNB+UNOA:3+9520000000035:14+9520000000011:14+301332:1000+IC000950'",
      },
    ],
    [
      "preparation-time",
      "a time left out",
      {
        "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950'":
          "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030+IC000950'",
      },
    ],
    ["batching", "a count of messages that is wrong", { "UNZ+1+IC000950'": "UNZ+2+IC000950'" }],
    ["numbers", "a quantity ten times smaller", { "QTY+47:1250:PCE'": "QTY+47:125.0:PCE'" }],
    ["numbers", "a price rounded", { "PRI+AAA:1.5'": "PRI+AAA:1.49'" }],
    ["numbers", "an amount of the other sign", { "MOA+203:12.00'": "MOA+203:-12.00'" }],
    ["numbers", "a comma that may group thousands", { "MOA+203:1875.00'": "MOA+203:1,875'" }],
    ["numbers", "an amount of 0 for none", { "MOA+176:103.79'": "MOA+176:0'" }],
    [
      "numbers",
      "a zero in front of an article number",
      {
        "LIN+1++9520000010010:EN'": "LIN+1++09520000010010:EN'",
      },
    ],
    [
      "numbers",
      "a zero in front of an order number",
      {
        "RFF+ON:PO-0100'": "RFF+ON:0100'",
      },
    ],
    [
      "document-time",
      "the day after, just past midnight",
      {
        "DTM+137:20301025:102'": "DTM+137:203010260010:203'",
      },
    ],
    [
      "document-time",
      "the date of delivery with a time",
      {
        "DTM+35:20301022:102'": "DTM+35:203010220800:203'",
      },
    ],
    [
      "document-time",
      "a date whose format is another",
      {
        "DTM+137:20301025:102'": "DTM+137:20301025:203'",
      },
    ],
    [
      "qualified-order",
      "a reference moved to another party",
      {
        "RFF+VA:FR00000000000'": "",
        "NAD+BY+9520000000011::9'": "NAD+BY+9520000000011::9'\nRFF+VA:FR00000000000'",
      },
    ],
    [
      "qualified-order",
      "the parties in another order",
      {
        "NAD+SU+9520000000035::9'": "NAD+SU+9520000000011::9'",
        "NAD+BY+9520000000011::9'": "NAD+BY+9520000000035::9'",
      },
    ],
    [
      "separators",
      "a character of a name lost with its release character",
      {
        "FTX+AAI+++SAMPLE TEXT'": "FTX+AAI+++SAMPLE?+TEXT'",
      },
    ],
    [
      "none",
      "a test interchange",
      {
        "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950'":
          "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950++++++1'",
      },
    ],
    [
      "none",
      "another character set",
      {
        "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950'":
          "UNB+UNOC:3+9520000000035:14+9520000000011:14+301030:1000+IC000950'",
      },
    ],
    [
      "none",
      "another version of the message",
      {
        "UNH+1+INVOIC:D:96A:UN:EAN008'": "UNH+1+INVOIC:D:01B:UN:EAN010'",
      },
    ],
  ];
  const everyRule = RULE_NAMES.flatMap((name) => ["--rule", name]);
  it.each(REAL)("does not let the rule %s hide %s", async (_rule, _what, changes) => {
    const { status, report } = await compare(
      text(invoice),
      text(changed(invoice, changes)),
      ...everyRule,
    );
    expect(status).toBe(1);
    expect(differences(report).length).toBeGreaterThan(0);
  });

  it("does not let qualified-order hide references of one qualifier, or the date of another", async () => {
    const orders = changed(invoice, {
      "RFF+AAK:DES-0100'": "RFF+ON:PO-0099'",
    });
    const swapped = changed(orders, {
      "RFF+ON:PO-0100'": "RFF+ON:PO-0099'",
      "RFF+ON:PO-0099'": "RFF+ON:PO-0100'",
    });
    const same = await compare(text(orders), text(swapped), ...everyRule);
    expect(differences(same.report).length).toBeGreaterThan(0);
    // The DTM after the references is the date of the last one.
    const date = "DTM+171:20301001:102'";
    const dated = changed(invoice, { "RFF+AAK:DES-0100'": `RFF+AAK:DES-0100'\n${date}` });
    const other = changed(invoice, {
      "RFF+ON:PO-0100'": "RFF+AAK:DES-0100'",
      "RFF+AAK:DES-0100'": `RFF+ON:PO-0100'\n${date}`,
    });
    const moved = await compare(text(dated), text(other), ...everyRule);
    expect(moved.status).toBe(1);
    expect(differences(moved.report)).toEqual([
      expect.objectContaining({ kind: "moved", segment: "RFF" }),
    ]);
  });

  /** A message with many segments in an order of its own, each once. */
  const long = (segments: readonly string[]) => [
    ...invoice.slice(0, 3),
    ...segments,
    `UNT+${segments.length + 3}+1'`,
    "UNZ+1+IC000950'",
  ];
  const line = (n: number) => [`LIN+${n}++9520000010010:EN'`, `QTY+47:${n}:PCE'`, "PRI+AAA:1.00'"];

  it("sees the order of messages too different to align, however long they are", async () => {
    const numbers = Array.from({ length: 1200 }, (_, i) => i + 1);
    const ours = long(numbers.flatMap(line));
    const theirs = long([...numbers].reverse().flatMap(line));
    const { status, report } = await compare(text(ours), text(theirs));
    expect(status).toBe(1);
    expect(report.messages[0]).toMatchObject({ result: "different", aligned: false });
    expect(new Set(differences(report).map(({ kind }) => kind))).toEqual(new Set(["moved"]));
    // In the same order, the same length is nothing to report.
    expect((await compare(text(ours), text(ours))).status).toBe(0);
  });

  it("does not take two texts that cannot be read for the same", async () => {
    const unreadable = (byte: string) =>
      text(
        changed(invoice, {
          "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950'":
            "UNB+UNOW:4+9520000000035:14+9520000000011:14+20301030:1000+IC000950'",
          "FTX+AAI+++SAMPLE TEXT'": `FTX+AAI+++SAMPLE ${byte}A'`,
        }),
      );
    // No character of UTF-8, either of them: both show as the replacement character.
    const { status, report } = await compare(unreadable("\xff"), unreadable("\xfe"));
    expect(status).toBe(1);
    expect(differences(report)).toEqual([
      expect.objectContaining({
        segment: "FTX",
        reason: expect.stringContaining("no character of its character set"),
      }),
    ]);
    expect((await compare(unreadable("\xff"), unreadable("\xff"))).status).toBe(0);
  });

  it.each([
    ["UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950'", "301030"],
    ["DTM+137:20301025:102'", "20301025"],
    ["MOA+203:12.00'", "12.00"],
  ])(
    "does not take a text of a file for what a rule makes of another: %s",
    async (segment, value) => {
      for (const forged of ["\0time", "~time", "~reference", "\x0020301025", "@20301025", "#12"]) {
        const theirs = changed(invoice, { [segment]: segment.replace(value, forged) });
        const { status } = await compare(text(invoice), text(theirs), ...everyRule);
        expect(status, JSON.stringify(forged)).toBe(1);
      }
    },
  );

  it("says which errors it does not judge, and gives those of an envelope to what is compared", async () => {
    // UNOA has no accented letter.
    const accented = { "FTX+AAI+++SAMPLE TEXT'": "FTX+AAI+++SAMPLE T\xc9XT'" };
    const both = text(changed(invoice, accented));
    const { status, report } = await compare(both, both);
    expect(status).toBe(0);
    expect(report.messages[0]).toMatchObject({
      otherErrors: { ours: { INVALID_CHARACTER: 1 }, theirs: { INVALID_CHARACTER: 1 } },
    });
    // The wrong count of the interchange is said, though its last message is of another type.
    const answer = [
      "UNH+2+CONTRL:D:3:UN'",
      "UCI+IC9+9520000000011:14+9520000000035:14+8'",
      "UNT+3+2'",
    ];
    const mixed = (count: number) =>
      text([...invoice.slice(0, -1), ...answer, `UNZ+${count}+IC000950'`]);
    const wrong = await compare(mixed(2), mixed(3), "--type", "INVOIC");
    expect(differences(wrong.report)).toEqual([
      expect.objectContaining({ kind: "envelope", side: "theirs", code: "UNZ_COUNT_MISMATCH" }),
    ]);
  });

  it("sees any value of an invoice that changes, whatever the rules", async () => {
    const file = await readFile(`${fixtures}csv-to-invoic/fixtures/inv-2030-0101.edi`, "latin1");
    const segments = file.split("\n").filter((segment) => segment !== "");
    const scope = { types: [], options: { rules: rulesWith(["document-time"], []), ignore: [] } };
    const missed: string[] = [];
    let tried = 0;
    const mutants: [string, string[]][] = [];
    for (const [i, segment] of segments.entries()) {
      if (segment.startsWith("UNA")) continue;
      const around = (replacement: string[]) => [
        ...segments.slice(0, i),
        ...replacement,
        ...segments.slice(i + 1),
      ];
      // Each value: another one of the same kind, and none.
      for (const match of segment.slice(0, -1).matchAll(/(?<=[+:])[^+:]+/g)) {
        const [value] = match;
        const other = value.replace(/[0-9A-Za-z](?=[^0-9A-Za-z]*$)/, (last) =>
          last === "1" || last === "A" ? "2" : "1",
        );
        for (const replaced of [other, ""]) {
          const at = match.index;
          mutants.push([
            `${segment} with ${JSON.stringify(replaced)} for ${value}`,
            around([segment.slice(0, at) + replaced + segment.slice(at + value.length)]),
          ]);
        }
      }
      // The segment lost, twice, or after the next one.
      mutants.push(
        [`${segment} lost`, around([])],
        [`${segment} twice`, around([segment, segment])],
      );
      const after = segments[i + 1];
      if (after !== undefined && after !== segment) {
        mutants.push([
          `${segment} after ${after}`,
          [...segments.slice(0, i), after, segment, ...segments.slice(i + 2)],
        ]);
      }
    }
    for (const [what, mutant] of mutants) {
      tried++;
      const { result } = compareInterchanges(
        {
          ours: [{ name: "ours", bytes: Buffer.from(file, "latin1") }],
          theirs: [{ name: "theirs", bytes: Buffer.from(text(mutant), "latin1") }],
        },
        scope,
      );
      if (result === "identical") missed.push(what);
    }
    expect(tried).toBeGreaterThan(400);
    // When each tool wrote it: all that the rules let through.
    expect(missed).toEqual([
      'UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950\' with "301031" for 301030',
      'UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950\' with "1001" for 1000',
    ]);
  });

  it("says which segment and which element differ, under which line", async () => {
    const theirs = changed(invoice, {
      "QTY+47:1250:PCE'": "QTY+47:1205:PCE'",
      "PIA+1+SUP-001:SA'": "",
      "FTX+AAI+++SAMPLE TEXT'": "FTX+AAI+++SAMPLE TEXT'\nFTX+ZZZ+++ANOTHER'",
      "RFF+ON:PO-0100'": "RFF+AAK:DES-0100'",
      "RFF+AAK:DES-0100'": "RFF+ON:PO-0100'",
    });
    const ran = await cli(["compare-edifact", ...(await folders(text(invoice), text(theirs)))]);
    expect([ran.status, ran.err]).toEqual([1, ""]);
    expect(ran.out.split("\n").slice(0, 6)).toEqual([
      "INVOIC INV-2030-0101 (ours.edi / theirs.edi): 4 differences",
      expect.stringMatching(
        /^ {2}segment [56] of ours is segment [56] of theirs, at another place: RFF\+/,
      ),
      "  segment 12 of ours, under LIN 1, only in ours: PIA+1+SUP-001:SA",
      '  segment 18 of ours, 17 of theirs, QTY+47, under LIN 2, element 1.2: ours "1250", theirs "1205"',
      "  segment 21 of theirs, under LIN 2, only in theirs: FTX+ZZZ+++ANOTHER",
      expect.stringContaining(
        "Rules on, and how often each took two values as equal: separators (0)",
      ),
    ]);
  });

  it("leaves out what is asked, and says each time it did", async () => {
    const theirs = changed(invoice, {
      "FTX+AAI+++SAMPLE TEXT'": "",
      "DTM+35:20301022:102'": "DTM+35:20301023:102'",
      "QTY+47:12:PCE'": "QTY+47:13:PCE'",
    });
    const args = ["--ignore", "FTX+AAI", "--ignore", "DTM+35.1.2"];
    const { status, report } = await compare(text(invoice), text(theirs), ...args);
    expect(status).toBe(1);
    expect(differences(report)).toEqual([
      expect.objectContaining({ segment: "QTY", within: "LIN 1" }),
    ]);
    expect(report.ignore).toEqual([
      { place: "FTX+AAI", applied: 1 },
      { place: "DTM+35.1.2", applied: 1 },
    ]);
    expect(absorbed(report).filter(({ rule }) => rule.startsWith("ignore"))).toEqual([
      expect.objectContaining({
        rule: "ignore FTX+AAI",
        ours: "FTX+AAI+++SAMPLE TEXT",
        theirs: "",
      }),
      expect.objectContaining({ rule: "ignore DTM+35.1.2", ours: "20301022", theirs: "20301023" }),
    ]);
  });

  let sent = 0;
  const contrl = (reference: string, to: string, action: string) =>
    text([
      `UNB+UNOA:3+9520000000035:14+${to}:14+301030:1000+${++sent}'`,
      "UNH+1+CONTRL:D:3:UN'",
      `UCI+${reference}+${to}:14+9520000000035:14+${action}'`,
      "UNT+3+1'",
      `UNZ+1+${sent}'`,
    ]);

  it("pairs the CONTRLs by the interchange they answer, and sees one that answers otherwise", async () => {
    const ours = {
      "a.edi": contrl("IC1", "9520000000011", "8"),
      "b.edi": contrl("IC1", "9520000000028", "8"),
      // Received, then accepted: two for one interchange.
      "c.edi": contrl("IC2", "9520000000011", "7"),
      "d.edi": contrl("IC2", "9520000000011", "8"),
    };
    const theirs = {
      "1.edi": contrl("IC2", "9520000000011", "8"),
      "2.edi": contrl("IC2", "9520000000011", "7"),
      "3.edi": contrl("IC1", "9520000000028", "8"),
      "4.edi": contrl("IC1", "9520000000011", "4"),
    };
    const { report } = await compare(ours, theirs);
    expect(report.summary).toMatchObject({
      identical: 3,
      different: 1,
      onlyOurs: 0,
      onlyTheirs: 0,
    });
    expect(report.messages.find((message) => message.result === "different")).toMatchObject({
      type: "CONTRL",
      document: "IC1",
      differences: [
        {
          kind: "element",
          segment: "UCI",
          element: 4,
          component: 1,
          ours: { number: 2, value: "8" },
          theirs: { number: 2, value: "4" },
        },
      ],
    });
  });

  it("finds a document that one side only has, or has twice, and one it cannot pair", async () => {
    const numberless = changed(invoice, { "BGM+380+INV-2030-0101+9'": "BGM+380'" });
    const { status, report } = await compare(
      { "1.edi": text(invoice), "2.edi": text(invoice), "3.edi": text(numberless) },
      { "1.edi": text(invoice), "4.edi": contrl("IC9", "9520000000011", "8") },
    );
    expect(status).toBe(1);
    expect(report.messages.map(({ result, type, document }) => [result, type, document])).toEqual([
      ["unreadable", "INVOIC", ""],
      ["onlyTheirs", "CONTRL", "IC9"],
      ["identical", "INVOIC", "INV-2030-0101"],
      ["onlyOurs", "INVOIC", "INV-2030-0101"],
    ]);
    expect(report.messages[0]?.problem).toBe("has no value at BGM.2.1 to pair it by");
    // By another reference, the same documents are paired.
    const byOrder = await compare(text(numberless), text(numberless), "--pair-by", "RFF+ON.1.2");
    expect([byOrder.status, byOrder.report.messages[0]?.document]).toEqual([0, "PO-0100"]);
  });

  it("counts a type that has the name of something else in the language", async () => {
    const odd = contrl("IC8", "9520000000011", "8").replace("CONTRL", "constructor");
    const files = { "1.edi": text(invoice), "2.edi": odd };
    const { report } = await compare(files, files, "--type", "INVOIC");
    expect(report.otherTypes).toEqual({ ours: { constructor: 1 }, theirs: { constructor: 1 } });
  });

  it("says that it took an empty repetition at the end as equal", async () => {
    const syntax4 = (end: string) =>
      text(
        changed(invoice, {
          "UNB+UNOA:3+9520000000035:14+9520000000011:14+301030:1000+IC000950'":
            "UNB+UNOC:4+9520000000035:14+9520000000011:14+20301030:1000+IC000950'",
          "FTX+AAI+++SAMPLE TEXT'": `FTX+AAI+++SAMPLE TEXT${end}'`,
        }),
      );
    const { status, report } = await compare(syntax4(""), syntax4("*"));
    expect(status).toBe(0);
    expect(absorbed(report)).toEqual([
      expect.objectContaining({
        rule: "trailing-separators",
        segment: "FTX",
        ours: "0",
        theirs: "1",
      }),
    ]);
  });

  it("compares the types asked for, and counts the others", async () => {
    const { status, report } = await compare(
      { "1.edi": text(invoice), "2.edi": contrl("IC9", "9520000000011", "8") },
      text(invoice),
      "--type",
      "INVOIC",
    );
    expect([status, report.summary["identical"]]).toEqual([0, 1]);
    expect(report.otherTypes).toEqual({ ours: { CONTRL: 1 }, theirs: {} });
  });

  it("says what it could not read, and that nothing was compared", async () => {
    const [ours, theirs] = await folders(
      { "1.edi": text(invoice).slice(0, 400), "2.csv": "a;b\n", ".hidden": "x" },
      {},
    );
    await mkdir(join(ours, "done"));
    await symlink(join(work, "nowhere"), join(ours, "link"));
    const ran = await cli(["compare-edifact", ours, theirs, "--json"]);
    const report = JSON.parse(ran.out) as Json;
    expect([ran.status, report.result, report.summary["unreadable"]]).toEqual([1, "different", 2]);
    expect(report.skipped.map(({ reason }) => reason).sort()).toEqual([
      "a link to nothing",
      "a subfolder, whose files are not compared",
      "hidden",
    ]);
    const nothing = await compare({}, {});
    expect([nothing.status, nothing.report.result]).toEqual([1, "empty"]);
    expect((await compare({}, {}, "--allow-empty")).status).toBe(0);
    const missing = await cli(["compare-edifact", ours, join(work, "nowhere")]);
    expect([missing.status, missing.out]).toEqual([3, ""]);
  });

  it.each([
    [["one"], "needs two files or two folders"],
    [["a", "b", "--rule", "everything"], "no rule is named everything"],
    [["a", "b", "--rule", "numbers", "--no-rule", "numbers"], "turned on and off"],
    [["a", "b", "--ignore", "qty"], "qty is not a segment"],
    [["a", "b", "--ignore", "QTY.0"], "QTY.0 is not a segment"],
    [["a", "b", "--pair-by", "RFF+ON"], "--pair-by expects an element"],
    [["a", "b", "--type", "invoice"], "--type expects a message type"],
    [["a", "b", "--limit", "all"], "--limit expects a number"],
    [["a", "b", "--unknown"], "--unknown"],
  ])("refuses the command line %j", async (args, message) => {
    const ran = await cli(["compare-edifact", ...args]);
    expect([ran.status, ran.out]).toEqual([2, ""]);
    expect(ran.err).toContain(message);
  });

  it("explains its rules in its help", async () => {
    const ran = await cli(["compare-edifact", "--help"]);
    expect(ran.status).toBe(0);
    for (const name of RULE_NAMES) expect(ran.out).toMatch(new RegExp(`^  ${name} `, "m"));
    for (const line of ran.out.split("\n")) expect(line.length).toBeLessThanOrEqual(100);
  });
});
