import { spawnSync } from "node:child_process";
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cli, corpusRegistryFolder, samplePath } from "./testing.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const flows = `${root}examples/flows/`;
const ORDERS = `${flows}orders-to-csv/`;
const ORDRSP = `${flows}csv-to-ordrsp/`;

describe("libredi convert", () => {
  let registry: { folder: string; remove: () => Promise<void> };
  let work: string;
  /** Writes a file in the working folder and gives its path. */
  const write = async (name: string, text: string): Promise<string> => {
    const path = join(work, name);
    await writeFile(path, text);
    return path;
  };
  const convert = (...args: string[]) => cli(["convert", ...args, "--registry", registry.folder]);

  beforeAll(async () => {
    registry = await corpusRegistryFolder();
    work = await mkdtemp(join(tmpdir(), "libredi-convert-"));
  });
  afterAll(async () => {
    await registry.remove();
    await rm(work, { recursive: true, force: true });
  });

  it("converts an EDIFACT file into the ERP file, to standard output", async () => {
    const ran = await convert(`${ORDERS}fixtures/po-0100.edi`, "--flow", `${ORDERS}flow.yaml`);
    expect([ran.status, ran.err, ran.out]).toEqual([0, "", ""]);
    expect(Buffer.from(ran.bytes)).toEqual(await readFile(`${ORDERS}fixtures/po-0100.orders.csv`));
  });

  it("converts the ERP file into an EDIFACT interchange, to a file", async () => {
    const output = join(work, "ors-1000.edi");
    const ran = await convert(
      `${ORDRSP}fixtures/ors-1000.csv`,
      "--flow",
      `${ORDRSP}flow.yaml`,
      "--reference",
      "IC000900",
      "--prepared-at",
      "2030-10-16T09:00",
      "--output",
      output,
    );
    expect([ran.status, ran.err]).toEqual([0, ""]);
    expect(await readFile(output)).toEqual(await readFile(`${ORDRSP}fixtures/ors-1000.edi`));
  });

  it("warns of a column that nothing fills, and converts", async () => {
    const folder = join(work, "typo");
    await cp(ORDERS, folder, { recursive: true });
    const format = join(folder, "orders.csv.yaml");
    await writeFile(
      format,
      (await readFile(format, "utf8")).replace("parties.buyer.name", "parties.buyer.label"),
    );
    const ran = await convert(`${ORDERS}fixtures/po-0100.edi`, "--flow", join(folder, "flow.yaml"));
    expect(ran.status).toBe(0);
    expect(Buffer.from(ran.bytes).toString()).toContain("PO-0100");
    expect(ran.err).toMatch(
      /^libredi: warning: orders\.csv\.yaml: header\.BUYER_NAME is empty in every file: .*\n$/,
    );
  });

  it("checks the file with the partner's rules that the flow names (#711)", async () => {
    const folder = join(work, "ruled");
    await cp(ORDERS, folder, { recursive: true });
    const flow = join(folder, "flow.yaml");
    await appendFile(flow, "\noverrides: [partner.json, flow.json]\n");
    const directory = { agency: "UN", version: "D", release: "96A" };
    const rules = (name: string, document: object) =>
      writeFile(join(folder, name), JSON.stringify({ schemaVersion: 1, directory, ...document }));
    const run = () => convert(`${ORDERS}fixtures/po-0100.edi`, "--flow", flow);
    await rules("partner.json", { dataElements: { "1004": { maxLength: 3 } } });
    await rules("flow.json", {});
    const strict = await run();
    expect([strict.status, strict.out]).toEqual([1, ""]);
    expect(strict.err).toContain("The EDIFACT file is not valid");
    // The last document wins.
    await rules("flow.json", { dataElements: { "1004": { maxLength: 20 } } });
    expect(await run()).toMatchObject({ status: 0, err: "" });
    for (const [document, problem] of [
      [{ dataElements: { "9999": { maxLength: 3 } } }, 'data element "9999" does not exist'],
      [{ dataElement: {} }, "flow.json is not a valid document of overrides"],
      [{ directory: { ...directory, release: "01B" } }, "it would change nothing"],
    ] as const) {
      await rules("flow.json", document);
      const refused = await run();
      expect([refused.status, refused.out]).toEqual([3, ""]);
      expect(refused.err).toContain(problem);
    }
  });

  it("reads all that the partner's rules let it send, or says what has no place (#711)", async () => {
    const folder = join(work, "repeated");
    await cp(ORDERS, folder, { recursive: true });
    const flow = join(folder, "flow.yaml");
    await appendFile(flow, "\noverrides: [partner.json]\n");
    const order = await readFile(`${ORDERS}fixtures/po-0100.edi`, "utf8");
    const input = join(folder, "twice.edi");
    await writeFile(
      input,
      order
        .replace(/(BGM\+[^']*'\s*)/, "$1$1")
        .replace(/UNT\+(\d+)/, (_all, n) => `UNT+${Number(n) + 1}`),
    );
    const run = async (document: object) => {
      const directory = { agency: "UN", version: "D", release: "96A" };
      const text = JSON.stringify({ schemaVersion: 1, directory, ...document });
      await writeFile(join(folder, "partner.json"), text);
      return convert(input, "--flow", flow);
    };
    const hidden = await run({ severity: { TOO_MANY_REPETITIONS: "off" } });
    expect([hidden.status, hidden.out]).toEqual([1, ""]);
    expect(hidden.err).toContain("(BGM) comes again, and the document has room for one");
    // Read as a list, which goes as far as the mapping: no segment was without a place.
    const allowed = await run({ messages: { ORDERS: { nodes: { BGM: { maxOccurs: 2 } } } } });
    expect(allowed.err).not.toContain("comes again");
    expect(allowed.err).not.toContain("is not valid (");
  });

  it("prepares the interchange now when no time is given", async () => {
    const ran = await convert(
      `${ORDRSP}fixtures/ors-1000.csv`,
      "--flow",
      `${ORDRSP}flow.yaml`,
      "--reference",
      "R1",
    );
    expect(ran.status).toBe(0);
    const unb = Buffer.from(ran.bytes).toString("latin1").split("\n")[1] ?? "";
    expect(unb).toMatch(
      /^UNB\+UNOA:3\+9520000000035:14\+9520000000011:14\+[0-9]{6}:[0-9]{4}\+R1'$/,
    );
  });

  it("writes the files of a format with several into a folder, by their names", async () => {
    const flow = await write(
      "two-files.flow.yaml",
      [
        "formatVersion: 1",
        "name: Orders to two files",
        `mappings: [${ORDERS}orders.mapping.yaml]`,
        `format: ${root}contracts/erp-formats/v1/examples/order-two-files.csv.yaml`,
      ].join("\n"),
    );
    const folder = join(work, "out");
    await mkdir(folder);
    const ran = await convert(`${ORDERS}fixtures/po-0100.edi`, "--flow", flow, "--output", folder);
    expect([ran.status, ran.err]).toEqual([0, ""]);
    expect(await readFile(join(folder, "order-headers.csv"), "utf8")).toContain(
      "PO-0100,2030-10-15,",
    );
    expect(await readFile(join(folder, "order-lines.csv"), "utf8")).toContain(
      "PO-0100,3,9520000010034,SAMPLE COFFEE 250G,6,PCE,12.00",
    );
    const missing = await convert(`${ORDERS}fixtures/po-0100.edi`, "--flow", flow);
    expect(missing.status).toBe(2);
    expect(missing.err).toContain("this flow writes 2 files: give a folder with --output");
  });

  it("refuses a format whose file names are not plain names, before writing anything (3)", async () => {
    const format = (
      await readFile(`${root}contracts/erp-formats/v1/examples/order-two-files.csv.yaml`, "utf8")
    ).replace("- name: order-lines.csv", "- name: ../order-lines.csv");
    await write("escaping.csv.yaml", format);
    const flow = await write(
      "escaping.flow.yaml",
      `formatVersion: 1\nname: Escaping\nmappings: [${ORDERS}orders.mapping.yaml]\nformat: escaping.csv.yaml\n`,
    );
    const folder = join(work, "escaping");
    await mkdir(folder);
    const ran = await convert(`${ORDERS}fixtures/po-0100.edi`, "--flow", flow, "--output", folder);
    expect(ran.status).toBe(3);
    expect(ran.err).toBe(
      "libredi: the format names a file ../order-lines.csv, which is not a plain file name\n",
    );
    await expect(readFile(join(folder, "order-headers.csv"))).rejects.toThrow("ENOENT");
  });

  it("adds up a line spread over two pallets, and refuses pallets given to some rows only", async () => {
    const DESADV = `${flows}csv-to-desadv/`;
    const header = (await readFile(`${DESADV}fixtures/des-0001.csv`, "utf8")).split("\n")[0];
    const row = (sscc: string, quantity: string) =>
      `DES-0009,2030-10-20,,PO-0009,9520000000035,9520000000011,,${sscc},1,9520000010010,${quantity},PCE,`;
    const run = async (rows: string[]) => {
      const csv = await write("despatch.csv", `${[header, ...rows].join("\n")}\n`);
      return convert(
        csv,
        "--flow",
        `${DESADV}flow.yaml`,
        "--reference",
        "R",
        "--prepared-at",
        "2030-10-20T08:30",
      );
    };
    const split = await run([row("395200000000000012", "40"), row("395200000000000029", "8")]);
    expect([split.status, split.err]).toEqual([0, ""]);
    const text = Buffer.from(split.bytes).toString("latin1");
    expect(text).toContain(
      "CPS+1'PAC+1++PX'PCI+30'GIN+BJ+395200000000000012'LIN+1++9520000010010:EN'QTY+12:40:PCE'".replaceAll(
        "'",
        "'\n",
      ),
    );
    expect(text).toContain("CPS+2'");
    // One line of the despatch, and two LIN segments, which is what CNT counts (#692).
    expect(text).toContain("CNT+2:2'");
    const mixed = await run([row("395200000000000012", "40"), row("", "8")]);
    expect(mixed.status).toBe(1);
    expect(mixed.err).toContain("some rows have an SSCC and others none");
  });

  it("refuses an EDIFACT file with errors, or with another message (1)", async () => {
    const invalid = await convert(
      samplePath("invalid", "missing-mandatory-element"),
      "--flow",
      `${ORDERS}flow.yaml`,
    );
    expect([invalid.status, invalid.bytes.length]).toEqual([1, 0]);
    expect(invalid.err).toMatch(
      /^libredi: The EDIFACT file is not valid \(1 error\):\nerror MISSING_MANDATORY_ELEMENT at line 9/,
    );
    const other = await convert(
      samplePath("valid", "desadv-d96a-s3-unoa-sscc"),
      "--flow",
      `${ORDERS}flow.yaml`,
    );
    expect(other.status).toBe(1);
    expect(other.err).toBe(
      "libredi: Message 1 is DESADV D.96A (UN); this flow reads ORDERS D.96A (UN).\n",
    );
  });

  it("says which mapping failed, and on what (1)", async () => {
    const mapping = (await readFile(`${ORDRSP}ordrsp.mapping.yaml`, "utf8")).replace(
      "expression: documentNumber",
      'expression: $error("no number")',
    );
    await write("failing.mapping.yaml", mapping);
    const flow = (await readFile(`${ORDRSP}flow.yaml`, "utf8"))
      .replace("- order-confirmation.mapping.yaml", `- ${ORDRSP}order-confirmation.mapping.yaml`)
      .replace("- ordrsp.mapping.yaml", "- failing.mapping.yaml")
      .replace(
        "format: order-confirmation.csv.yaml",
        `format: ${ORDRSP}order-confirmation.csv.yaml`,
      );
    const path = await write("failing.flow.yaml", flow);
    const ran = await convert(`${ORDRSP}fixtures/ors-1000.csv`, "--flow", path, "--reference", "R");
    expect(ran.status).toBe(1);
    expect(ran.err).toBe(
      `libredi: The mapping "Canonical order response to the distributor's ORDRSP (EDIFACT D.96A)" failed: EXPRESSION_FAILED in BGM.e2: no number\n`,
    );
  });

  it("writes nothing when what it builds is not valid (1)", async () => {
    const mapping = (await readFile(`${ORDRSP}ordrsp.mapping.yaml`, "utf8")).replace(
      /\n {2}UNS:\n {4}fields:\n {6}e1: \{ expression: '"S"' \}/,
      "",
    );
    await write(
      "no-uns.mapping.yaml",
      mapping.replace(/fixtures:[\s\S]*$/, "fixtures:\n  - { name: x, input: {}, expected: {} }\n"),
    );
    const flow = (await readFile(`${ORDRSP}flow.yaml`, "utf8"))
      .replace("- order-confirmation.mapping.yaml", `- ${ORDRSP}order-confirmation.mapping.yaml`)
      .replace("- ordrsp.mapping.yaml", "- no-uns.mapping.yaml")
      .replace(
        "format: order-confirmation.csv.yaml",
        `format: ${ORDRSP}order-confirmation.csv.yaml`,
      );
    const path = await write("no-uns.flow.yaml", flow);
    const output = join(work, "never.edi");
    const ran = await convert(
      `${ORDRSP}fixtures/ors-1000.csv`,
      "--flow",
      path,
      "--reference",
      "R",
      "--output",
      output,
    );
    expect(ran.status).toBe(1);
    expect(ran.err).toContain(
      "libredi: The EDIFACT file built is not valid (1 error):\nerror MISSING_MANDATORY_SEGMENT",
    );
    await expect(readFile(output)).rejects.toThrow("ENOENT");
  });

  it.each([
    [
      "names a mapping that does not exist",
      "mappings: [none.mapping.yaml]\nformat: x.yaml",
      "cannot read mapping none.mapping.yaml",
    ],
    [
      "has two EDIFACT mappings",
      `mappings: [${ORDERS}orders.mapping.yaml, ${ORDERS}orders.mapping.yaml]\nformat: ${ORDERS}orders.csv.yaml`,
      "mappings must have exactly one mapping of an EDIFACT message, not 2",
    ],
    [
      "puts the EDIFACT mapping last in an inbound flow",
      `mappings: [${ORDRSP}order-confirmation.mapping.yaml, ${ORDERS}orders.mapping.yaml]\nformat: ${ORDERS}orders.csv.yaml`,
      "orders.mapping.yaml must come first: an inbound flow starts with the EDIFACT message",
    ],
    [
      "gives an envelope to an inbound flow",
      `mappings: [${ORDERS}orders.mapping.yaml]\nformat: ${ORDERS}orders.csv.yaml\nenvelope: { syntax: { identifier: UNOA, version: 3 }, sender: { id: A }, recipient: { id: B } }`,
      "envelope is for an outbound flow",
    ],
    [
      "has a setting it does not know",
      "mappings: [a]\nformat: b\npartner: c",
      "not a valid flow: the document must NOT have additional properties (partner)",
    ],
    [
      "has fixtures that are not a list",
      `mappings: [${ORDERS}orders.mapping.yaml]\nformat: ${ORDERS}orders.csv.yaml\nfixtures: 3`,
      "not a valid flow: fixtures must be array",
    ],
  ])("refuses a flow that %s (3)", async (_label, body, message) => {
    const path = await write("bad.flow.yaml", `formatVersion: 1\nname: Bad\n${body}\n`);
    const ran = await convert(`${ORDERS}fixtures/po-0100.edi`, "--flow", path);
    expect([ran.status, ran.bytes.length]).toEqual([3, 0]);
    expect(ran.err).toContain(message);
    expect(ran.err).toMatch(/^libredi: bad\.flow\.yaml: /);
  });

  it.each([
    [
      "an outbound flow without the ERP mapping its format needs",
      `mappings: [${ORDRSP}ordrsp.mapping.yaml]\nformat: ${ORDRSP}order-confirmation.csv.yaml`,
      "order-confirmation.csv.yaml reads rows, which a canonical orderResponse does not have: add an ERP mapping between them",
    ],
    [
      "an ERP mapping that does not give what the format writes",
      `mappings: [${ORDERS}orders.mapping.yaml, ${root}contracts/mapping/examples/order-to-csv.mapping.yaml]\nformat: ${ORDERS}orders.csv.yaml`,
      "orders.csv.yaml writes documentType, schemaVersion, documentNumber",
    ],
    [
      "an ERP mapping about another syntax than the format",
      `mappings: [${ORDERS}orders.mapping.yaml, ${root}contracts/mapping/examples/order-to-csv.mapping.yaml]\nformat: ${root}contracts/erp-formats/v1/examples/order.fixed-width.yaml`,
      "order-to-csv.mapping.yaml is about a csv file, and",
    ],
  ])("refuses when it is loaded %s (3)", async (_label, body, message) => {
    const path = await write("chain.flow.yaml", `formatVersion: 1\nname: Chain\n${body}\n`);
    const ran = await convert(`${ORDERS}fixtures/po-0100.edi`, "--flow", path);
    expect(ran.status).toBe(3);
    expect(ran.err).toContain(message);
  });

  it("chains an ERP mapping after the partner mapping, into the rows the format writes", async () => {
    const path = await write(
      "rows.flow.yaml",
      `formatVersion: 1\nname: Rows\nmappings: [${ORDERS}orders.mapping.yaml, ${root}contracts/mapping/examples/order-to-csv.mapping.yaml]\nformat: ${root}contracts/erp-formats/v1/examples/order-lines.csv.yaml\n`,
    );
    const ran = await convert(`${ORDERS}fixtures/po-0100.edi`, "--flow", path);
    expect([ran.status, ran.err]).toEqual([0, ""]);
    const text = Buffer.from(ran.bytes).toString("latin1");
    expect(text.split("\r\n")[0]).toBe(
      "ORDER_NO;ORDER_DATE;BUYER_GLN;SHIP_TO_GLN;LINE;GTIN;SUPPLIER_ITEM;QUANTITY;UNIT;UNIT_PRICE",
    );
    expect(text).toContain(
      "PO-0100;2030-10-15;9520000000011;9520000000028;3;9520000010034;SUP-003;6;ST;12,00",
    );
  });

  it("says when the input cannot be read (3)", async () => {
    const ran = await convert(join(work, "none.edi"), "--flow", `${ORDERS}flow.yaml`);
    expect(ran.status).toBe(3);
    expect(ran.err).toMatch(/^libredi: cannot read the input: ENOENT/);
  });

  it.each([
    [["--flow", `${ORDERS}flow.yaml`], "convert needs the file to convert"],
    [["a.edi"], "convert needs the flow file (--flow)"],
    [
      [`${ORDERS}fixtures/po-0100.edi`, "b.edi", "--flow", `${ORDERS}flow.yaml`],
      "an inbound flow converts one EDIFACT file, not 2",
    ],
    [
      [`${ORDERS}fixtures/po-0100.edi`, "--flow", `${ORDERS}flow.yaml`, "--reference", "R"],
      "--reference and --prepared-at are for an outbound flow",
    ],
    [
      [`${ORDRSP}fixtures/ors-1000.csv`, "--flow", `${ORDRSP}flow.yaml`],
      "an outbound flow needs the interchange reference (--reference)",
    ],
    [["a.edi", "--flow", "f.yaml", "--frobnicate"], "Unknown option '--frobnicate'"],
  ])("is a usage error (2) for %j", async (args, message) => {
    const ran = await convert(...args);
    expect([ran.status, ran.out]).toEqual([2, ""]);
    expect(ran.err).toContain(message);
    expect(ran.err).toContain("Usage: libredi convert <input>...");
  });

  it("needs a registry, and prints its help", async () => {
    const none = await cli(["convert", "a.edi", "--flow", "f.yaml"]);
    expect([none.status, none.err.split("\n")[0]]).toEqual([
      2,
      "libredi: convert needs the registry of the message (--registry)",
    ]);
    const help = await cli(["convert", "--help"]);
    expect(help.status).toBe(0);
    expect(help.out).toContain("--prepared-at <time>");
  });

  // Starts a Node.js process and a worker thread, which a shared CI runner can take a while over.
  it("runs as a process, writing bytes to standard output", { timeout: 15_000 }, () => {
    const main = fileURLToPath(new URL("./main.ts", import.meta.url));
    const ran = spawnSync(process.execPath, [
      main,
      "convert",
      `${ORDERS}fixtures/po-0100.edi`,
      "--flow",
      `${ORDERS}flow.yaml`,
      "--registry",
      registry.folder,
    ]);
    expect([ran.status, ran.stderr.toString()]).toEqual([0, ""]);
    expect(ran.stdout.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  });
});
