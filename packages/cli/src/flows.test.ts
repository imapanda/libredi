import { readdirSync, readFileSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalSchemas } from "@libredi/contracts/canonical-schemas";
import { fixtureProblems } from "@libredi/contracts/fixtures";
import { parseInterchanges, readMessage, validate } from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { type CsvFormat, readCsv } from "@libredi/erp-formats";
import { compileMapping, diffJson } from "@libredi/mapping";
import { createMappingPool } from "@libredi/mapping/pool";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { afterAll, describe, expect, it } from "vitest";
import { loadFlow } from "./flow.ts";
import { convertInbound, convertOutbound } from "./pipeline.ts";

/*
 * The reference flows of examples/flows: each mapping passes its own fixtures, and each fixture of
 * a flow, run through the whole chain, gives its expected files byte for byte. The registries are
 * the hand-written ones of the sample corpus (ADR 7).
 */

const flows = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));

/** The validators of the canonical documents (contracts/canonical/v1), by document type. */
const canonical = (() => {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  ajv.addSchema(canonicalSchemas.common);
  return Object.fromEntries(
    Object.entries(canonicalSchemas.documents).map(([type, schema]) => [type, ajv.compile(schema)]),
  );
})();
const names = readdirSync(flows, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

describe("the reference flows", () => {
  const pool = createMappingPool({ size: 2 });
  afterAll(() => pool.close());

  it("are those of the examples", () => {
    expect(names.sort()).toEqual([
      "csv-to-desadv",
      "csv-to-invoic",
      "csv-to-ordchg",
      "csv-to-ordrsp",
      "csv-to-recadv",
      "desadv-to-csv",
      "invoic-to-csv",
      "ordchg-to-csv",
      "orders-to-csv",
      "orders-to-json",
      "ordrsp-to-csv",
      "recadv-to-csv",
      "xml-to-desadv",
    ]);
  });

  // Each flow is complete in its folder, so some hold the mapping of the same partner: one copy
  // corrected alone would leave the other wrong.
  it.each([
    ["orders-to-json/orders.mapping.yaml", "orders-to-csv/orders.mapping.yaml"],
    ["xml-to-desadv/desadv.mapping.yaml", "csv-to-desadv/desadv.mapping.yaml"],
  ])("has the same mapping in %s and %s", (copy, original) => {
    expect(readFileSync(`${flows}${copy}`, "utf8")).toBe(
      readFileSync(`${flows}${original}`, "utf8"),
    );
  });

  it("reads XML only through a format that describes it", async () => {
    const folder = await mkdtemp(join(tmpdir(), "libredi-flow-"));
    try {
      await cp(`${flows}xml-to-desadv`, folder, { recursive: true });
      await writeFile(
        join(folder, "despatches.xml.yaml"),
        "formatVersion: 1\nformat: xml\nroot: Despatch\n",
      );
      await expect(loadFlow(join(folder, "flow.yaml"))).rejects.toThrow(
        "despatches.xml.yaml: an outbound flow reads ERP files, and it describes no fields or records, without which xml is written only",
      );
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  describe("says what nothing fills, and runs all the same", () => {
    /** The warnings of an example flow with a part of one of its files written otherwise. */
    const warnings = async (flow: string, file: string, from: string, to: string) => {
      const folder = await mkdtemp(join(tmpdir(), "libredi-flow-"));
      try {
        await cp(`${flows}${flow}`, folder, { recursive: true });
        const text = readFileSync(join(folder, file), "utf8");
        expect(text).toContain(from);
        await writeFile(join(folder, file), text.replace(from, to));
        return (await loadFlow(join(folder, "flow.yaml"))).warnings;
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    };

    it("has nothing to say of the example flows", async () => {
      for (const flow of readdirSync(flows)) {
        expect((await loadFlow(`${flows}${flow}/flow.yaml`)).warnings, flow).toEqual([]);
      }
    });

    it("names a column that a canonical document cannot fill", async () => {
      expect(
        await warnings(
          "orders-to-csv",
          "orders.csv.yaml",
          "field: parties.buyer.gln",
          "field: parties.buyer.glm",
        ),
      ).toEqual([
        "orders.csv.yaml: header.BUYER_GLN is empty in every file: a canonical order has no parties.buyer.glm; it has gln, name, address, identifiers",
      ]);
      expect(
        await warnings(
          "orders-to-csv",
          "orders.csv.yaml",
          "field: quantity.value, type: decimal, required: true",
          "field: quantity.amount, type: decimal, required: true",
        ),
      ).toEqual([
        "orders.csv.yaml: line.QUANTITY is required and never there, so that every document fails: a canonical order has no lines[].quantity.amount; it has value, unit",
      ]);
    });

    it("names a column that the ERP mapping does not give", async () => {
      const [warning, ...others] = await warnings(
        "desadv-to-csv",
        "goods-receipts.csv.yaml",
        "field: gtin",
        "field: ean",
      );
      expect(others).toEqual([]);
      expect(warning).toMatch(
        /^goods-receipts\.csv\.yaml: line\.GTIN is empty in every file: despatch-advice-to-erp\.mapping\.yaml has no lines\[\]\.ean; it has line, gtin, /,
      );
    });
  });

  // Numeric data elements (type n in the registry): a quantity is of type an in the sample
  // registries, as text, so it stays as written.
  it.each([
    ["PRI+AAA:2.50'", "PRI+AAA:02.50'"],
    ["MOA+203:12.00'", "MOA+203:012.00'"],
    ["LIN+1++", "LIN+0001++"],
    ["TAX+7+VAT+++:::20+S'", "TAX+7+VAT+++:::20.+S'"],
  ])(
    "reads %s written as %s as the same number, through to the ERP file (#534)",
    async (as, written) => {
      const flow = await loadFlow(`${flows}invoic-to-csv/flow.yaml`);
      const at = (file: string) => readFile(resolve(flow.folder, file));
      const original = (await at("fixtures/inv-2030-0001.edi")).toString("latin1");
      expect(original).toContain(as);
      // The segment count of UNT does not change: only the value does.
      const bytes = Buffer.from(original.replace(as, written), "latin1");
      expect(validate(bytes, { registries: [...corpusRegistries] }).issues).toEqual([]);
      const [file] = await convertInbound(flow, bytes, corpusRegistries, pool);
      expect(Buffer.from(file?.bytes ?? [])).toEqual(
        await at("fixtures/inv-2030-0001.supplier-invoices.csv"),
      );
    },
  );

  describe.each(names)("%s", (name) => {
    const path = `${flows}${name}/flow.yaml`;

    it("has mappings that pass their own fixtures", async () => {
      const flow = await loadFlow(path);
      for (const mapping of flow.mappings) {
        // Fixtures a real message can give, with a valid canonical side (#537).
        expect([...fixtureProblems(mapping)], mapping.name).toEqual([]);
        const compiled = compileMapping(mapping);
        for (const fixture of mapping.fixtures) {
          const output = await compiled.run(fixture.input);
          expect(diffJson(fixture.expected, output), `${mapping.name}: ${fixture.name}`).toEqual(
            [],
          );
        }
      }
    });

    it("gives a valid canonical document for each fixture", async () => {
      const flow = await loadFlow(path);
      // The first mapping of a flow gives the canonical document, whichever side the file is from.
      const partner = compileMapping(flow.mappings[0] as Parameters<typeof compileMapping>[0]);
      if (flow.direction === "outbound") {
        for (const fixture of flow.fixtures) {
          const files: Record<string, Uint8Array> = {};
          for (const [file, input] of Object.entries(fixture.input as Record<string, string>)) {
            files[file] = await readFile(resolve(flow.folder, input));
          }
          const documents = readCsv(flow.format as CsvFormat, files);
          expect(documents.length, fixture.name).toBeGreaterThan(0);
          for (const read of documents) {
            const document = await partner.run(read);
            const check = canonical[document["documentType"] as string];
            expect(check, fixture.name).toBeDefined();
            check?.(document);
            expect(check?.errors ?? [], fixture.name).toEqual([]);
          }
        }
        return;
      }
      for (const fixture of flow.fixtures) {
        const bytes = await readFile(resolve(flow.folder, fixture.input as string));
        for (const interchange of parseInterchanges(bytes).interchanges) {
          for (const item of interchange.items) {
            if (item.kind !== "message") continue;
            const document = await partner.run(readMessage(item, corpusRegistries));
            const check = canonical[document["documentType"] as string];
            expect(check, fixture.name).toBeDefined();
            check?.(document);
            expect(check?.errors ?? [], fixture.name).toEqual([]);
          }
        }
      }
    });

    it("gives the expected files for each fixture", async () => {
      const flow = await loadFlow(path);
      expect(flow.fixtures.length).toBeGreaterThan(0);
      const at = (file: string) => readFile(resolve(flow.folder, file));
      for (const fixture of flow.fixtures) {
        if (flow.direction === "inbound") {
          const outputs = await convertInbound(
            flow,
            await at(fixture.input as string),
            corpusRegistries,
            pool,
          );
          const expected = fixture.expected as Record<string, string>;
          expect(outputs.map((file) => file.name).sort()).toEqual(Object.keys(expected).sort());
          for (const file of outputs) {
            expect(Buffer.from(file.bytes), `${fixture.name}: ${file.name}`).toEqual(
              await at(expected[file.name] as string),
            );
          }
        } else {
          const inputs: Record<string, Uint8Array> = {};
          for (const [file, input] of Object.entries(fixture.input as Record<string, string>)) {
            inputs[file] = await at(input);
          }
          const bytes = await convertOutbound(flow, inputs, corpusRegistries, pool, {
            reference: fixture.reference as string,
            preparedAt: fixture.preparedAt as string,
          });
          const expected = await at(fixture.expected as string);
          expect(Buffer.from(bytes).toString("latin1"), fixture.name).toBe(
            expected.toString("latin1"),
          );
          // The expected file itself is a valid interchange, whoever edits it next.
          expect(validate(expected, { registries: [...corpusRegistries] }).issues).toEqual([]);
        }
      }
    });
  });
});

// What the ERP's invoice file must hold, refused in words rather than sent (review of #520).
describe("the invoice flow of the ERP (csv-to-invoic)", () => {
  const pool = createMappingPool({ size: 1 });
  afterAll(() => pool.close());
  const folder = `${flows}csv-to-invoic/`;
  const file = readFileSync(`${folder}fixtures/inv-2030-0101.csv`, "utf8");
  const convert = async (csv: string) =>
    convertOutbound(
      await loadFlow(`${folder}flow.yaml`),
      { "customer-invoices.csv": new TextEncoder().encode(csv) },
      corpusRegistries,
      pool,
      { reference: "IC000950", preparedAt: "2030-10-30T10:00" },
    );

  it("refuses an invoice without its VAT per rate", async () => {
    const changed = file.replace("T;20;24,00;4,80\r\n", "");
    expect(changed).not.toBe(file);
    await expect(convert(changed)).rejects.toThrow(/CN-2030-0101 has no T row/);
  });

  it("refuses a rate without an agreed category", async () => {
    const changed = file.replace("SUP-003;6;PCE;12,00;72,00;20", "SUP-003;6;PCE;12,00;72,00;0");
    expect(changed).not.toBe(file);
    await expect(convert(changed)).rejects.toThrow(/no VAT category for the rate 0/);
  });

  it("refuses a line without its unit price", async () => {
    const changed = file.replace("SUP-003;6;PCE;12,00;72,00;20", "SUP-003;6;PCE;;72,00;20");
    expect(changed).not.toBe(file);
    await expect(convert(changed)).rejects.toThrow(/UNIT_PRICE/);
  });
});
