import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cli } from "./testing.ts";

const flows = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));
const DESPATCHES = `${flows}xml-to-desadv/despatches.xml.yaml`;
const XML = `${flows}xml-to-desadv/fixtures/des-0100.xml`;

describe("libredi format check", () => {
  let work: string;
  const write = async (name: string, text: string): Promise<string> => {
    const path = join(work, name);
    await writeFile(path, text);
    return path;
  };
  const check = (...args: string[]) => cli(["format", "check", ...args]);
  let description: string;

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), "libredi-check-"));
    description = await write(
      "orders.csv.yaml",
      `formatVersion: 1
format: csv
separator: ";"
decimalMark: ","
datePattern: dd/MM/yyyy
encoding: utf-8
lineEnding: lf
files:
  - name: orders.csv
    header: true
    records:
      - name: line
        source: lines
        columns:
          - { name: ORDER, field: number, groupBy: true }
          - { name: DATE, documentField: date, type: date }
          - { name: ITEM, field: item, required: true }
          - { name: QUANTITY, field: quantity, type: decimal }
          - { name: BATCH, field: batch }
`,
    );
  });
  afterAll(() => rm(work, { recursive: true, force: true }));
  const HEADER = "ORDER;DATE;ITEM;QUANTITY;BATCH\n";

  it("says that a description is valid, and every problem of one that is not", async () => {
    const valid = await check(DESPATCHES);
    expect([valid.status, valid.err, valid.out]).toEqual([
      0,
      "",
      `${DESPATCHES}: a valid description of XML files\n`,
    ]);
    const wrong = await write(
      "wrong.yaml",
      "formatVersion: 1\nformat: csv\nfiles:\n  - name: a.csv\n    records:\n      - name: r\n        columns:\n          - { name: A, field: a, scale: 2 }\n          - { name: A, field: b, type: date, datePattern: dd/mm/yyyy }\n",
    );
    const ran = await check(wrong);
    expect([ran.status, ran.out]).toEqual([3, ""]);
    expect(ran.err).toContain(`libredi: ${wrong} is not a valid description:\n  /files/0/`);
    expect(ran.err.trimEnd().split("\n").length).toBeGreaterThan(2);
    const broken = await check(await write("broken.yaml", "format: [csv\n"));
    expect([broken.status, broken.out]).toEqual([3, ""]);
    expect(broken.err).toMatch(/^libredi: cannot read .*broken\.yaml: /);
  });

  it("reads each file, and says where one does not follow the description", async () => {
    const good = await write(
      "2030-10-01.csv",
      `${HEADER}PO-1;15/10/2030;A;12,50;\nPO-1;15/10/2030;B;1;\nPO-2;16/10/2030;A;3;\n`,
    );
    const other = await write("2030-10-02.csv", `${HEADER}PO-3;17/10/2030;A;007,50;\n`);
    const bad = await write(
      "2030-10-03.csv",
      `${HEADER}PO-4;15/10/2030;A;1;\nPO-5;31/02/2030;A;1;\n`,
    );
    const ran = await check(description, good, other, bad);
    expect([ran.status, ran.err]).toEqual([1, ""]);
    expect(ran.out.split("\n")).toEqual([
      `${description}: a valid description of CSV files`,
      `${good}: 2 documents; written again, the same file`,
      `${other}: 1 document; written again, another file from line 2`,
      expect.stringMatching(/2030-10-03\.csv: line 3, .*column DATE: "31\/02\/2030" is not a date/),
      "2 of 3 files read",
      "What the files hold, to compare with what you know of them:",
      '  ORDER (lines[].number): 4 texts, the first "PO-1"',
      "  DATE (date): 3 dates, from 2030-10-15 to 2030-10-17",
      '  ITEM (lines[].item): 4 texts, the first "A"',
      "  QUANTITY (lines[].quantity): 4 numbers, from 1 to 12.50",
      "No file that was read has a value for:",
      "  BATCH (lines[].batch)",
      "",
    ]);
    expect((await check(description, good, other)).status).toBe(0);
  });

  it("finds the field of an XML description whose path is not in the files", async () => {
    const text = await readFile(DESPATCHES, "utf8");
    const mistyped = await write("mistyped.yaml", text.replace("path: Batch,", "path: Bach,"));
    const ran = await check(mistyped, XML);
    expect(ran.status).toBe(0);
    expect(ran.out).toContain(
      "No file that was read has a value for:\n  /Pallets/Pallet/Content/Bach (pallets[].contents[].batch)\n",
    );
    const right = await check(DESPATCHES, XML);
    expect(right.out).not.toContain("has a value for");
  });

  it("says what a description that reads everything may have wrong", async () => {
    // Every date of the sample could be read the other way round, and every line written again.
    const early = await write(
      "early.csv",
      `${HEADER}PO-1;01/02/2030;A;1;\nPO-1;01/02/2030;B;-2;\n`,
    );
    const ran = await check(description, early);
    expect(ran.status).toBe(0);
    expect(ran.out).toContain("written again, the same file");
    expect(ran.out).toContain(
      "DATE (date): 1 date, 2030-02-01; no day is over 12, so that dd/MM/yyyy may take the month for the day",
    );
    expect(ran.out).toContain("QUANTITY (lines[].quantity): 2 numbers, from -2 to 1");
    // The same day and month, or a day over 12 in any file: no doubt is left.
    const same = await write("same.csv", `${HEADER}PO-1;02/02/2030;A;1;\n`);
    expect((await check(description, same)).out).not.toContain("no day is over 12");
    const late = await write("late.csv", `${HEADER}PO-2;25/02/2030;A;1;\n`);
    expect((await check(description, early, late)).out).not.toContain("no day is over 12");
  });

  it("compares numbers as numbers, whatever their length", async () => {
    const file = await write(
      "numbers.csv",
      `${HEADER}PO-1;15/10/2030;A;9,5;\nPO-1;15/10/2030;B;10,25;\nPO-1;15/10/2030;C;-3;\nPO-1;15/10/2030;D;-20,5;\nPO-1;15/10/2030;E;123456789012345678901,10;\n`,
    );
    expect((await check(description, file)).out).toContain(
      "QUANTITY (lines[].quantity): 5 numbers, from -20.5 to 123456789012345678901.10",
    );
  });

  it("says that a file may be cut, and why one cannot be written again", async () => {
    const cut = await write("cut.csv", `${HEADER}PO-1;15/10/2030;COF;1;`);
    const ran = await check(description, cut);
    expect([ran.status, ran.out.split("\n")[1]]).toEqual([
      0,
      `${cut}: 1 document; written again, the same file; its last line has no end, as in a file that was cut`,
    ]);
    const strict = await write(
      "strict.yaml",
      (await readFile(description, "utf8")).replace(
        "lineEnding: lf",
        "lineEnding: lf\nformulaGuard: reject",
      ),
    );
    const formula = await write("formula.csv", `${HEADER}PO-1;15/10/2030;=12+1;1;\n`);
    expect((await check(strict, formula)).out).toMatch(
      /formula\.csv: 1 document; cannot be written again: document 1, .*formulaGuard: reject/,
    );
  });

  it("looks at the last character, and not at the last byte, in UTF-16", async () => {
    const wide = await write(
      "wide.yaml",
      (await readFile(description, "utf8")).replace("encoding: utf-8", "encoding: utf-16le"),
    );
    const line = (end: string) => `${HEADER}PO-1;15/10/2030;A;1;${end}`;
    const path = join(work, "wide.csv");
    // The last byte of this letter is the one of a line feed in other encodings.
    for (const [end, cut] of [
      ["\n", false],
      ["\u0a05", true],
      ["B\n", false],
    ] as const) {
      await writeFile(path, Buffer.from(line(end), "utf16le"));
      const { out } = await check(wide, path);
      expect(out.includes("its last line has no end"), JSON.stringify(end)).toBe(cut);
    }
  });

  it("does not call a yes or a no a number", async () => {
    const paid = await write(
      "paid.yaml",
      "formatVersion: 1\nformat: json\nlayout: lines\nfields: [{ path: paid, field: paid, type: boolean }]\n",
    );
    const file = await write("paid.jsonl", '{"paid":true}\n{"paid":false}\n');
    expect((await check(paid, file)).out).toContain('/paid (paid): 2 values, the first "true"');
  });

  it("fails when no file gives a document, as with the name of another element", async () => {
    const text = await readFile(DESPATCHES, "utf8");
    const other = await write("other.yaml", text.replace("root: Despatch", "root: Delivery"));
    const ran = await check(other, XML);
    expect(ran.status).toBe(1);
    expect(ran.out).toContain("no document, and a flow refuses such a file");
    expect(ran.out).toContain("No file gives a document: the description may name another element");
  });

  it("writes the documents, as a mapping takes them, and the report apart", async () => {
    const file = await write("documents.csv", `${HEADER}PO-1;15/10/2030;A;12,50;B\nPO-2;;A;3;\n`);
    const ran = await check(description, file, "--documents");
    expect(ran.status).toBe(0);
    expect(JSON.parse(ran.out)).toEqual([
      {
        date: "2030-10-15",
        lines: [{ number: "PO-1", item: "A", quantity: "12.50", batch: "B" }],
      },
      { lines: [{ number: "PO-2", item: "A", quantity: "3" }] },
    ]);
    expect(ran.err).toContain("2 documents; written again, the same file");
    const none = await check(description, await write("none.csv", HEADER), "--documents");
    expect([none.status, JSON.parse(none.out)]).toEqual([1, []]);
    expect(none.err).toContain("No file gives a document: the description may name another");
    expect(none.err).toContain("none.csv: no document, and a flow refuses such a file");
    expect(none.err).not.toContain("has a value for");
  });

  it("opens every file before it writes the documents of the first", async () => {
    const file = await write("first.csv", `${HEADER}PO-1;15/10/2030;A;12,50;\n`);
    for (const missing of [join(work, "no-such.csv"), work]) {
      const ran = await check(description, file, missing, "--documents");
      expect([ran.status, ran.out]).toEqual([3, ""]);
      expect(ran.err).toContain(`cannot read ${missing}: E`);
    }
  });

  it("names a file as it was given, whatever is in its name", async () => {
    const file = await write("a, b.csv", `${HEADER}PO-5;31/02/2030;A;1;\n`);
    const ran = await check(description, file);
    expect(ran.out.split("\n")[1]).toMatch(/a, b\.csv: line 2, /);
  });

  it("writes the report as JSON", async () => {
    const file = await write("one.csv", `${HEADER}PO-1;15/10/2030;A;12,50;\n`);
    const bad = await write("bad.csv", "ORDER\n");
    const ran = await check(description, file, bad, "--json");
    expect(ran.status).toBe(1);
    expect(JSON.parse(ran.out)).toEqual({
      valid: true,
      files: [
        { file, reads: true, documents: 1, same: true },
        { file: bad, reads: false, problem: expect.stringContaining("line 1") },
      ],
      values: [
        { place: "ORDER", field: "lines[].number", count: 1, from: "PO-1" },
        { place: "DATE", field: "date", count: 1, from: "2030-10-15", to: "2030-10-15" },
        { place: "ITEM", field: "lines[].item", count: 1, from: "A" },
        { place: "QUANTITY", field: "lines[].quantity", count: 1, from: "12.50", to: "12.50" },
        { place: "BATCH", field: "lines[].batch", count: 0 },
      ],
    });
  });

  it("reads standard input", async () => {
    const ran = await cli(["format", "check", description, "-"], {
      stdin: new TextEncoder().encode(`${HEADER}PO-1;15/10/2030;A;12,50;\n`),
    });
    expect([ran.status, ran.out.split("\n")[1]]).toEqual([
      0,
      "-: 1 document; written again, the same file",
    ]);
  });

  it("takes the files of one export together, by the names of the description", async () => {
    const both = await write(
      "both.yaml",
      `formatVersion: 1
format: csv
encoding: utf-8
lineEnding: lf
files:
  - name: headers.csv
    records:
      - name: header
        columns: [{ name: ORDER, field: number }]
  - name: lines.csv
    records:
      - name: line
        source: lines
        columns:
          - { name: ORDER, documentField: number }
          - { name: ITEM, field: item }
`,
    );
    await mkdir(join(work, "export"), { recursive: true });
    const headers = await write("export/headers.csv", "PO-1\n");
    const lines = await write("export/lines.csv", "PO-1,A\n");
    const ran = await check(both, headers, lines);
    expect([ran.status, ran.out.split("\n")[1]]).toEqual([
      0,
      "headers.csv, lines.csv: 1 document; written again, the same file",
    ]);
    const alone = await check(both, headers);
    expect(alone.status).toBe(1);
    expect(alone.out).toContain("headers.csv: file lines.csv: is missing");
    const unknown = await check(both, headers, description);
    expect(unknown.status).toBe(2);
    expect(unknown.err).toContain("which has headers.csv, lines.csv");
  });

  it("refuses to read with a description that only writes", async () => {
    const writes = await write(
      "writes.yaml",
      "formatVersion: 1\nformat: xml\nroot: Order\nencoding: utf-8\n",
    );
    expect((await check(writes)).status).toBe(0);
    const ran = await check(writes, XML);
    expect([ran.status, ran.out]).toEqual([3, ""]);
    expect(ran.err).toContain("reads no file: it describes no fields or records");
  });

  it.each([
    [[], "format check needs a description"],
    [["a.yaml", "--documents"], "--documents needs a file to read"],
    [["a.yaml", "b.csv", "--documents", "--json"], "cannot be used together"],
    [["a.yaml", "--frobnicate"], "--frobnicate"],
  ])("is a usage error (2) for %j", async (args, message) => {
    const ran = await check(...args);
    expect([ran.status, ran.out]).toEqual([2, ""]);
    expect(ran.err).toContain(message);
    expect(ran.err).toContain("Usage: libredi format check <description>");
  });

  it("says which file cannot be opened", async () => {
    const ran = await check(description, join(work, "no-such.csv"));
    expect([ran.status, ran.out]).toEqual([3, ""]);
    expect(ran.err).toContain("no-such.csv: ENOENT");
  });

  it("prints its help", async () => {
    const ran = await check("--help");
    expect([ran.status, ran.err]).toEqual([0, ""]);
    expect(ran.out).toContain("Usage: libredi format check <description>");
  });
});
