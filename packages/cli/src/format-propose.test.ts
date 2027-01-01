import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadFormat } from "@libredi/erp-formats";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { plain } from "./plain.ts";
import { cli } from "./testing.ts";

const flows = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));
const DESPATCH = `${flows}csv-to-desadv/fixtures/des-0001.csv`;

describe("libredi format propose", () => {
  let work: string;
  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), "libredi-propose-"));
  });
  afterAll(() => rm(work, { recursive: true, force: true }));

  it("writes a draft that loads, with its guesses as comments and every choice on standard error", async () => {
    const ran = await cli(["format", "propose", DESPATCH]);
    expect(ran.status).toBe(0);
    expect(loadFormat(parse(ran.out))).toMatchObject({ format: "csv", separator: "," });
    expect(ran.out).toContain("# Drafted by libredi format propose from des-0001.csv");
    // Next to what it is about, and a column on one line.
    expect(ran.out).toMatch(
      / +# guess: quantity is a text, because [\s\S]*?\n +- \{ name: quantity, field: quantity \}\n/,
    );
    // What is sure is not a comment to read, but it is listed.
    expect(ran.out).not.toContain("# sure");
    expect(ran.err).toContain("sure    /separator: a comma between values, because");
    expect(ran.err).toMatch(
      /^des-0001\.csv: \d+ choices, \d+ of them guesses to check\.\n {2}guess /,
    );
    expect(ran.err).toContain(
      "The draft reads 1 document in the sample, and writes the same file again.",
    );
  });

  it("writes to a file, and never over one that exists", async () => {
    const output = join(work, "despatch.csv.yaml");
    const first = await cli(["format", "propose", DESPATCH, "--output", output]);
    expect([first.status, first.out]).toEqual([0, ""]);
    const draft = await readFile(output, "utf8");
    expect(draft).toContain("format: csv");
    const second = await cli(["format", "propose", DESPATCH, "--output", output]);
    expect(second.status).toBe(4);
    expect(second.err).toContain("exists already: it is not replaced");
    expect(await readFile(output, "utf8")).toBe(draft);
  });

  it("refuses a whole export given by mistake, and an output that exists, before reading", async () => {
    const large = join(work, "large.csv");
    await writeFile(large, Buffer.alloc(3 * 1024 * 1024, "a;b\n"));
    const ran = await cli(["format", "propose", large]);
    expect([ran.status, ran.out]).toEqual([3, ""]);
    expect(ran.err).toContain("larger than 2 MiB: a file of a few documents is enough");
    // The sample is not there either: the output is what is said, since it is looked at first.
    const taken = await cli(["format", "propose", join(work, "missing"), "--output", large]);
    expect(taken.status).toBe(4);
    expect(taken.err).toContain("exists already");
  });

  it("gives the draft, the choices and the trial as JSON", async () => {
    const ran = await cli(["format", "propose", "-", "--json"], {
      stdin: new TextEncoder().encode('[{"a":1},{"a":"x"}]'),
    });
    const report = JSON.parse(ran.out);
    expect(report).toMatchObject({ format: { format: "json" }, trial: { reads: false } });
    expect(report.choices.length).toBeGreaterThan(0);
    expect([ran.status, ran.err]).toEqual([1, ""]);
  });

  it("says when the draft does not read the sample", async () => {
    const ran = await cli(["format", "propose", "-"], {
      stdin: new TextEncoder().encode('[{"a":1},{"a":"x"}]'),
    });
    expect(ran.status).toBe(1);
    expect(ran.err).toContain("The draft does not read the sample: file sample, line 1");
  });

  it("does not let a sample act on the terminal or break out of a comment", async () => {
    const sample = join(work, "hostile.csv");
    // An escape sequence, a bell, and a line separator that would end a comment of YAML.
    const acts = [0x1b, 0x07, 0x2028].map((code) => String.fromCharCode(code)).join("");
    await writeFile(sample, `code;text\nA;${acts}[2J=x\nB;y${acts}format: xml\n`);
    const ran = await cli(["format", "propose", sample]);
    expect(ran.status).toBe(0);
    for (const line of ran.err.split("\n")) expect(plain(line)).toBe(line);
    expect(parse(ran.out)).toMatchObject({ format: "csv" });
  });

  it.each([
    [[], "needs one sample file"],
    [["a", "b"], "needs one sample file"],
    [["a", "--kind", "pdf"], "--kind expects csv, fixed-width, xml, json, not pdf"],
    [["a", "--document", ""], "--document and --output expect a value"],
    [["a", "--unknown"], "Unknown option"],
  ])("refuses the arguments %j", async (args, message) => {
    const ran = await cli(["format", "propose", ...args]);
    expect([ran.status, ran.out]).toEqual([2, ""]);
    expect(ran.err).toContain(message);
    expect(ran.err).toContain("Usage: libredi format propose");
  });

  it("says what it cannot read, and what it is for", async () => {
    const missing = await cli(["format", "propose", join(work, "missing.csv")]);
    expect([missing.status, missing.out]).toEqual([3, ""]);
    expect(missing.err).toContain("ENOENT");
    const text = await cli(["format", "propose", "-"], {
      stdin: new TextEncoder().encode("hello\n"),
    });
    expect([text.status, text.out]).toEqual([3, ""]);
    expect(text.err).toContain("looks like none of CSV, fixed width, XML and JSON");
    expect((await cli(["format", "propose", "--help"])).out).toContain("Exit status:");
    expect((await cli(["format"])).status).toBe(2);
    expect((await cli(["format", "draw"])).err).toContain('format has no command "draw"');
    expect((await cli(["--help"])).out).toContain("format propose <sample>");
  });
});
