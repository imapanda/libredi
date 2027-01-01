import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cli } from "./testing.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const FLOW = `${root}examples/flows/orders-to-csv/flow.yaml`;
const FORMAT = `${root}examples/flows/orders-to-csv/orders.csv.yaml`;

/** The order of the reference flow, as Libredi writes it (BOM, CRLF, decimal comma). */
const ours = [
  "H;order;1;PO-0100;2030-10-15;2030-10-22;EUR;9520000000011;SAMPLE RETAIL SA;9520000000035;9520000000028",
  "L;1;9520000010010;SUP-001;SAMPLE BISCUITS 200G;12;PCE;1,00",
  "L;2;9520000010027;SUP-002;SAMPLE JUICE 1L;24;PCE;2,50",
  "L;3;9520000010034;SUP-003;SAMPLE COFFEE 250G;6;PCE;12,00",
];
const libredi = (lines: readonly string[]) => `\uFEFF${lines.join("\r\n")}\r\n`;
/** The same order as a fictitious provider writes it: no BOM, LF, decimal point, other zeros. */
const provider = [
  "H;order;1;PO-0100;2030-10-15;2030-10-22;EUR;9520000000011;SAMPLE RETAIL SA;9520000000035;9520000000028",
  "L;1;9520000010010;SUP-001;SAMPLE BISCUITS 200G;12.0;PCE;1.0",
  "L;2;9520000010027;SUP-002;SAMPLE JUICE 1L;24;PCE;2.5",
  "L;3;9520000010034;SUP-003;SAMPLE COFFEE 250G;6;PCE;12",
];
const theirs = (lines: readonly string[]) => `${lines.join("\n")}\n`;

describe("libredi compare", () => {
  let work: string;
  const write = async (name: string, text: string): Promise<string> => {
    const path = join(work, name);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, text);
    return path;
  };

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), "libredi-compare-"));
  });
  afterAll(async () => {
    await rm(work, { recursive: true, force: true });
  });

  it("finds the file of Libredi and the provider's identical once normalized", async () => {
    const a = await write("a/orders.csv", libredi(ours));
    const b = await write("b/orders.csv", theirs(provider));
    const ran = await cli(["compare", a, b, "--flow", FLOW]);
    expect([ran.status, ran.err]).toEqual([0, ""]);
    expect(ran.out).toBe(
      [
        "orders.csv: identical (4 records)",
        "Taken as equal by the rules: numbers 4, writing 2.",
        "",
      ].join("\n"),
    );
  });

  it("says what each rule took as equal, and gives it as a difference when it is off", async () => {
    const a = await write("rules/a.csv", libredi(ours));
    const b = await write("rules/b.csv", theirs(provider));
    const json = async (...args: string[]) => {
      const ran = await cli(["compare", a, b, "--flow", FLOW, "--json", ...args]);
      return { status: ran.status, report: JSON.parse(ran.out) };
    };
    const on = await json("--ignore", "line.DESCRIPTION");
    expect(on.status).toBe(0);
    expect(on.report.rules).toEqual([
      { rule: "numbers", on: true, applied: 4, text: expect.stringContaining("decimal mark") },
      { rule: "writing", on: true, applied: 2, text: expect.stringContaining("line endings") },
    ]);
    expect(on.report.files[0].absorbed).toEqual([
      {
        rule: "writing",
        what: "byte order mark",
        count: 1,
        examples: [{ ours: "UTF-8", theirs: "none" }],
      },
      {
        rule: "writing",
        what: "line ending",
        count: 1,
        examples: [{ ours: "CRLF", theirs: "LF" }],
      },
      {
        rule: "numbers",
        what: "line.QUANTITY",
        count: 1,
        examples: [{ ours: "12", theirs: "12.0" }],
      },
      {
        rule: "numbers",
        what: "line.UNIT_PRICE",
        count: 3,
        examples: [
          { ours: "1,00", theirs: "1.0" },
          { ours: "2,50", theirs: "2.5" },
          { ours: "12,00", theirs: "12" },
        ],
      },
    ]);
    const off = await json("--no-rule", "numbers", "--no-rule", "writing");
    expect(off.status).toBe(1);
    expect(off.report.files[0].absorbed).toEqual([]);
    expect(
      off.report.files[0].differences.map(
        (one: { kind: string; column?: string; what?: string }) => one.column ?? one.what,
      ),
    ).toEqual([
      "byte order mark",
      "line ending",
      "QUANTITY",
      "UNIT_PRICE",
      "UNIT_PRICE",
      "UNIT_PRICE",
    ]);
    const text = await cli(["compare", a, b, "--flow", FLOW, "--no-rule", "writing"]);
    expect(text.out).toContain("  line ending: ours CRLF, theirs LF\n");
    expect(text.out).toContain("Turned off: writing.\n");
    const unknown = await cli(["compare", a, b, "--flow", FLOW, "--no-rule", "dates"]);
    expect([unknown.status, unknown.out]).toEqual([2, ""]);
    expect(unknown.err).toContain("no rule is named dates: numbers, writing");
  });

  it("counts all that a rule took as equal, and keeps the first pairs of each column", async () => {
    const lines = (price: (i: number) => string) => [
      ours[0] as string,
      ...Array.from({ length: 50 }, (_, i) => `L;${i + 1};9520000010010;S;N;1;PCE;${price(i)}`),
    ];
    const a = await write("many/a.csv", libredi(lines((i) => `${i + 1},50`)));
    const b = await write("many/b.csv", theirs(lines((i) => `${i + 1}.5`)));
    const ran = await cli(["compare", a, b, "--flow", FLOW, "--json"]);
    const report = JSON.parse(ran.out);
    expect([ran.status, report.rules[0].applied]).toEqual([0, 50]);
    const prices = report.files[0].absorbed.at(-1);
    expect(prices).toMatchObject({ rule: "numbers", what: "line.UNIT_PRICE", count: 50 });
    expect(prices.examples).toHaveLength(20);
    expect(prices.examples[19]).toEqual({ ours: "20,50", theirs: "20.5" });
  });

  it("gives an ignored column with both values, so that it can be looked at", async () => {
    const other = provider.map((line) => line.replace("SAMPLE JUICE 1L", "SAMPLE JUICE 2L"));
    const a = await write("ignored/a.csv", libredi(ours));
    const b = await write("ignored/b.csv", theirs(other));
    const args = ["--flow", FLOW, "--ignore", "line.DESCRIPTION", "--json"];
    const report = JSON.parse((await cli(["compare", a, b, ...args])).out);
    expect(report.ignore).toEqual([{ place: "line.DESCRIPTION", applied: 1 }]);
    expect(report.files[0].absorbed).toContainEqual({
      rule: "ignore",
      what: "line.DESCRIPTION",
      count: 1,
      examples: [{ ours: "SAMPLE JUICE 1L", theirs: "SAMPLE JUICE 2L" }],
    });
  });

  it("gives each field that differs, with its line, column and both values, and exits 1", async () => {
    const changed = [...provider];
    changed[2] = "L;2;9520000010027;SUP-002;SAMPLE JUICE 1L;25;PCE;2.40";
    const a = await write("c/ours.csv", libredi(ours));
    const b = await write("c/theirs.csv", theirs(changed));
    const ran = await cli(["compare", a, b, "--format", FORMAT]);
    expect([ran.status, ran.err]).toEqual([1, ""]);
    expect(ran.out).toBe(
      [
        "ours.csv / theirs.csv: 2 differences (4 records)",
        '  line 3, line, column 6 QUANTITY: ours "24", theirs "25"',
        '  line 3, line, column 8 UNIT_PRICE: ours "2,50", theirs "2.40"',
        "Taken as equal by the rules: numbers 3, writing 2.",
        "",
      ].join("\n"),
    );
  });

  it("writes the report as JSON", async () => {
    const changed = provider.slice(0, 3);
    const a = await write("d/orders.csv", libredi(ours));
    const b = await write("e/orders.csv", theirs(changed));
    const ran = await cli(["compare", a, b, "--flow", FLOW, "--json"]);
    expect(ran.status).toBe(1);
    expect(JSON.parse(ran.out)).toMatchObject({
      result: "different",
      summary: {
        identical: 0,
        different: 1,
        onlyOurs: 0,
        onlyTheirs: 0,
        unreadable: 0,
        skipped: 0,
      },
      files: [
        {
          result: "different",
          file: "orders.csv",
          ours: a,
          theirs: b,
          records: { ours: 4, theirs: 3 },
          aligned: true,
          differences: [
            {
              kind: "onlyOurs",
              record: "line",
              line: 4,
              values: [
                "L",
                "3",
                "9520000010034",
                "SUP-003",
                "SAMPLE COFFEE 250G",
                "6",
                "PCE",
                "12,00",
              ],
            },
          ],
        },
      ],
      skipped: [],
    });
  });

  it("sorts lines whose order does not matter, and leaves out ignored columns", async () => {
    const shuffled = [provider[0], provider[3], provider[1], provider[2]] as string[];
    shuffled[0] = (shuffled[0] as string).replace("2030-10-22", "2030-10-23");
    const a = await write("f/orders.csv", libredi(ours));
    const b = await write("g/orders.csv", theirs(shuffled));
    const plain = await cli(["compare", a, b, "--flow", FLOW]);
    expect(plain.status).toBe(1);
    const ran = await cli([
      "compare",
      a,
      b,
      "--flow",
      FLOW,
      "--sort",
      "line=SUPPLIER_ITEM",
      "--ignore",
      "header.DELIVERY_DATE",
    ]);
    expect([ran.status, ran.out]).toEqual([
      0,
      "orders.csv: identical (4 records)\nTaken as equal by the rules: numbers 4, writing 2, ignore header.DELIVERY_DATE 1.\n",
    ]);
  });

  it("says which side does not follow the format", async () => {
    const a = await write("h/orders.csv", libredi(ours));
    const b = await write("i/orders.csv", theirs([...provider, "X;nothing"]));
    const ran = await cli(["compare", a, b, "--flow", FLOW]);
    expect(ran.status).toBe(1);
    expect(ran.out).toMatch(/^orders\.csv: theirs does not follow the format: .*line 5/);
  });

  describe("folders", () => {
    let ourFolder: string;
    let theirFolder: string;
    beforeAll(async () => {
      const order = (number: string, lines: readonly string[]) =>
        lines.map((line) => line.replace("PO-0100", number));
      ourFolder = join(work, "libredi");
      theirFolder = join(work, "provider");
      await write("libredi/po-1.orders.csv", libredi(order("PO-1", ours)));
      await write("libredi/po-2.orders.csv", libredi(order("PO-2", ours)));
      await write("libredi/po-3.orders.csv", libredi(order("PO-3", ours)));
      // The provider names its files its own way, and lacks PO-3 but has PO-4.
      await write("provider/0001.orders.csv", theirs(order("PO-1", provider)));
      const changed = order("PO-2", provider);
      changed[1] = (changed[1] as string).replace("12.0;", "13;");
      await write("provider/0002.orders.csv", theirs(changed));
      await write("provider/0004.orders.csv", theirs(order("PO-4", provider)));
      await write("provider/.hidden", "not compared");
    });

    it("pairs the files by a reference they hold, with a summary", async () => {
      const ran = await cli([
        "compare",
        ourFolder,
        theirFolder,
        "--flow",
        FLOW,
        "--pair-by",
        "header.ORDER_NO",
      ]);
      expect([ran.status, ran.err]).toEqual([1, ""]);
      expect(ran.out).toBe(
        [
          "PO-1 (po-1.orders.csv / 0001.orders.csv): identical (4 records)",
          "PO-2 (po-2.orders.csv / 0002.orders.csv): 1 difference (4 records)",
          '  line 2, line, column 6 QUANTITY: ours "12", theirs "13"',
          "PO-3 (po-3.orders.csv): only in ours",
          "PO-4 (0004.orders.csv): only in theirs",
          `${join(theirFolder, ".hidden")}: not compared: hidden`,
          "Taken as equal by the rules: numbers 7, writing 4.",
          "Identical: 1, different: 1, only in ours: 1, only in theirs: 1, not readable: 0, not compared: 1.",
          "",
        ].join("\n"),
      );
    });

    it("pairs the files by name by default", async () => {
      const ran = await cli(["compare", ourFolder, theirFolder, "--flow", FLOW, "--json"]);
      const report = JSON.parse(ran.out);
      expect(ran.status).toBe(1);
      expect(report.summary).toEqual({
        identical: 0,
        different: 0,
        onlyOurs: 3,
        onlyTheirs: 3,
        unreadable: 0,
        skipped: 1,
      });
      expect(report.skipped).toEqual([
        { side: "theirs", path: join(theirFolder, ".hidden"), reason: "hidden" },
      ]);
    });

    it("is identical when every pair is", async () => {
      const ran = await cli([
        "compare",
        join(work, "libredi"),
        join(work, "libredi"),
        "--flow",
        FLOW,
      ]);
      expect(ran.status).toBe(0);
      expect(ran.out.split("\n").at(-2)).toBe(
        "Identical: 3, different: 0, only in ours: 0, only in theirs: 0, not readable: 0.",
      );
    });
  });

  describe("folders that hold more than files (#535)", () => {
    it("compares a link to a file as the file", async () => {
      const changed = [...provider];
      changed[1] = (changed[1] as string).replace("12.0;", "7;");
      await write("store/ours/po.orders.csv", libredi(ours));
      await write("store/theirs/po.orders.csv", theirs(changed));
      await mkdir(join(work, "linked/ours"), { recursive: true });
      await mkdir(join(work, "linked/theirs"), { recursive: true });
      await symlink(
        join(work, "store/ours/po.orders.csv"),
        join(work, "linked/ours/po.orders.csv"),
      );
      await symlink(
        join(work, "store/theirs/po.orders.csv"),
        join(work, "linked/theirs/po.orders.csv"),
      );
      const ran = await cli([
        "compare",
        join(work, "linked/ours"),
        join(work, "linked/theirs"),
        "--flow",
        FLOW,
      ]);
      expect(ran.status).toBe(1);
      expect(ran.out).toContain('column 6 QUANTITY: ours "12", theirs "7"');
      expect(ran.out).toContain("Identical: 0, different: 1,");
    });

    it("lists what it does not compare: a subfolder, a hidden entry, a link to a folder or to nothing", async () => {
      await write("mixed/ours/po.orders.csv", libredi(ours));
      await write("mixed/theirs/po.orders.csv", theirs(provider));
      await write("mixed/theirs/2030-10-15/po.orders.csv", theirs(provider));
      await write("mixed/theirs/.swap", "x");
      await symlink(join(work, "mixed/theirs/2030-10-15"), join(work, "mixed/ours/day"));
      await symlink(join(work, "nowhere.csv"), join(work, "mixed/ours/gone.orders.csv"));
      const a = join(work, "mixed/ours");
      const b = join(work, "mixed/theirs");
      const ran = await cli(["compare", a, b, "--flow", FLOW]);
      expect([ran.status, ran.err]).toEqual([0, ""]);
      expect(ran.out).toBe(
        [
          "po.orders.csv: identical (4 records)",
          `${join(a, "day")}: not compared: a link to a folder`,
          `${join(a, "gone.orders.csv")}: not compared: a link to nothing`,
          `${join(b, ".swap")}: not compared: hidden`,
          `${join(b, "2030-10-15")}: not compared: a subfolder, whose files are not compared`,
          "Taken as equal by the rules: numbers 4, writing 2.",
          "Identical: 1, different: 0, only in ours: 0, only in theirs: 0, not readable: 0, not compared: 4.",
          "",
        ].join("\n"),
      );
    });

    it("fails when nothing was compared, unless --allow-empty", async () => {
      await write("empty/ours/2030-10-15/po.orders.csv", libredi(ours));
      await write("empty/theirs/2030-10-15/po.orders.csv", theirs(provider));
      const a = join(work, "empty/ours");
      const b = join(work, "empty/theirs");
      const ran = await cli(["compare", a, b, "--flow", FLOW]);
      expect(ran.status).toBe(1);
      expect(ran.out.split("\n").slice(-3)).toEqual([
        "Identical: 0, different: 0, only in ours: 0, only in theirs: 0, not readable: 0, not compared: 2.",
        "Nothing was compared: neither folder holds a file. For a day without files, --allow-empty.",
        "",
      ]);
      const json = await cli(["compare", a, b, "--flow", FLOW, "--json"]);
      expect(json.status).toBe(1);
      expect(JSON.parse(json.out)).toMatchObject({
        result: "empty",
        summary: { identical: 0, skipped: 2 },
        files: [],
      });
      const allowed = await cli(["compare", a, b, "--flow", FLOW, "--allow-empty"]);
      expect(allowed.status).toBe(0);
      expect(allowed.out).toContain(
        "Nothing was compared: neither folder holds a file (--allow-empty).",
      );
      await mkdir(join(work, "bare/ours"), { recursive: true });
      await mkdir(join(work, "bare/theirs"), { recursive: true });
      const bare = await cli([
        "compare",
        join(work, "bare/ours"),
        join(work, "bare/theirs"),
        "--flow",
        FLOW,
      ]);
      expect(bare.status).toBe(1);
    });
  });

  it("finds 1,500 and a grouped 1.500 different, and says why (#536)", async () => {
    const grouped = [...provider];
    grouped[3] = (grouped[3] as string).replace(
      "SAMPLE COFFEE 250G;6;",
      "SAMPLE COFFEE 250G;6.000;",
    );
    const a = await write("m/orders.csv", libredi(ours));
    const b = await write("n/orders.csv", theirs(grouped));
    const ran = await cli(["compare", a, b, "--flow", FLOW]);
    expect(ran.status).toBe(1);
    expect(ran.out).toContain(
      'column 6 QUANTITY: ours "6", theirs "6.000" (written with the other decimal mark than the column\'s, which may also be a thousands separator: not read as a number)',
    );
  });

  describe("usage and unreadable inputs", () => {
    it.each([
      [["compare", "a"], "two files or two folders"],
      [["compare", "a", "b"], "--flow"],
      [["compare", "a", "b", "--flow", FLOW, "--format", FORMAT], "not both"],
      [["compare", "a", "b", "--flow", FLOW, "--sort", "line"], "--sort expects"],
      [["compare", "a", "b", "--flow", FLOW, "--pair-by", "header"], "--pair-by expects"],
      [["compare", "a", "b", "--flow", FLOW, "--limit", "x"], "--limit expects"],
    ])("refuses %j with exit 2", async (args, message) => {
      const ran = await cli(args);
      expect(ran.status).toBe(2);
      expect(ran.err).toContain(message);
    });

    it("refuses a column the format does not have, with exit 2", async () => {
      const a = await write("j/orders.csv", libredi(ours));
      const ran = await cli(["compare", a, a, "--flow", FLOW, "--ignore", "NOPE"]);
      expect(ran.status).toBe(2);
      expect(ran.err).toContain("no column NOPE");
    });

    it("exits 3 for a file that cannot be read", async () => {
      const ran = await cli([
        "compare",
        join(work, "none.csv"),
        join(work, "none.csv"),
        "--flow",
        FLOW,
      ]);
      expect(ran.status).toBe(3);
      expect(ran.err).toContain("cannot read");
    });

    it("exits 3 for a format that is not CSV or fixed width", async () => {
      const format = await write(
        "k/orders.json.yaml",
        await readFile(`${root}contracts/erp-formats/v1/examples/order.json.yaml`, "utf8"),
      );
      const a = await write("k/orders.json", "{}");
      const ran = await cli(["compare", a, a, "--format", format]);
      expect(ran.status).toBe(3);
      expect(ran.err).toContain("CSV and fixed-width");
    });

    it("shows its help", async () => {
      const ran = await cli(["compare", "--help"]);
      expect(ran.status).toBe(0);
      expect(ran.out).toContain("Usage: libredi compare");
    });
  });
});
