import { readdirSync, readFileSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Party } from "@libredi/contracts/canonical/v1";
import { canonicalSchemas } from "@libredi/contracts/canonical-schemas";
import { fixtureProblems } from "@libredi/contracts/fixtures";
import { parseInterchanges, readMessage, validate } from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import type { EInvoiceData, EInvoiceFormat } from "@libredi/einvoice";
import { readFiles } from "@libredi/erp-formats";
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
      "invoic-to-einvoice",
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
        "orders.csv.yaml: line.QUANTITY is required and never there, so that every document that has one fails: a canonical order has no lines[].quantity.amount; it has value, unit",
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
          const documents = readFiles(flow.format as Parameters<typeof readFiles>[0], files);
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

// The invoices a company already sends in EDIFACT, as electronic invoices (#173).
describe("the electronic invoices of an INVOIC (invoic-to-einvoice)", () => {
  const pool = createMappingPool({ size: 1 });
  afterAll(() => pool.close());
  const folder = `${flows}invoic-to-einvoice/`;
  const source = readFileSync(`${folder}fixtures/inv-2030-0201.edi`, "latin1");
  const convert = async (edifact: string, data?: EInvoiceData) => {
    const flow = await loadFlow(`${folder}flow.yaml`);
    const format = flow.format as EInvoiceFormat;
    return convertInbound(
      data === undefined ? flow : { ...flow, format: { ...format, data } },
      Buffer.from(edifact, "latin1"),
      corpusRegistries,
      pool,
    );
  };

  it("has company numbers that no company can have", async () => {
    const { data } = (await loadFlow(`${folder}flow.yaml`)).format as EInvoiceFormat;
    const sirens = (data.parties ?? []).flatMap(({ identifiers }) =>
      (identifiers ?? []).filter(({ scheme }) => scheme === "siren").map(({ value }) => value),
    );
    expect(sirens).toHaveLength(2);
    for (const siren of sirens) {
      // The checksum of a SIREN (Luhn): every second digit doubled, a multiple of ten in all.
      const sum = [...siren]
        .reverse()
        .map((digit, i) => Number(digit) * (i % 2 === 0 ? 1 : 2))
        .reduce((total, n) => total + (n > 9 ? n - 9 : n), 0);
      expect(sum % 10, siren).not.toBe(0);
    }
  });

  it("lists what neither the message nor the format says, and writes no file", async () => {
    await expect(convert(source, {})).rejects.toThrow(
      /^The electronic invoice is not written \(9 problems\):\nMISSING_NAME at parties\.supplier\.name: /,
    );
    await expect(convert(source, {})).rejects.toThrow(
      /\nMISSING_OPERATION_CATEGORY at operationCategory: .*\nMISSING_DELIVERY_ADDRESS at parties\.shipTo\.address: /,
    );
  });

  /** The invoice with one more party after its buyer. */
  const withParty = (nad: string) => {
    const changed = source
      .replace("NAD+DP+", `${nad}\nNAD+DP+`)
      .replace(/UNT\+(\d+)\+/, (_, count) => `UNT+${Number(count) + 1}+`);
    expect(validate(Buffer.from(changed), { registries: [...corpusRegistries] }).issues).toEqual(
      [],
    );
    return changed;
  };

  it("does not drop an invoicee that is not the buyer: the format says whom the invoice is for", async () => {
    const edifact = withParty(
      "NAD+IV+9520000000042::9++SAMPLE PAYER SA+4 RUE FICTIVE+EXEMPLEVILLE++00000+FR'",
    );
    await expect(convert(edifact)).rejects.toThrow(
      /\(1 problem\):\nCUSTOMER_AMBIGUOUS at parties\.invoicee: /,
    );
    const { data } = (await loadFlow(`${folder}flow.yaml`)).format as EInvoiceFormat;
    const payer: Party = {
      gln: "9520000000042",
      identifiers: [{ scheme: "siren", value: "000000003" }],
    };
    const parties = [...(data.parties ?? []), payer];
    const customerOf = async (customer: "buyer" | "invoicee") => {
      const [file] = await convert(edifact, { ...data, parties, customer });
      const xml = Buffer.from(file?.bytes ?? []).toString();
      const [, party] = xml.split("<cac:AccountingCustomerParty>");
      return /<cbc:RegistrationName>([^<]*)</.exec(party ?? "")?.[1];
    };
    expect(await customerOf("buyer")).toBe("SAMPLE RETAIL SA");
    expect(await customerOf("invoicee")).toBe("SAMPLE PAYER SA");
  });

  it("refuses a message that names a party the mapping does not read", async () => {
    const registries = corpusRegistries.map((registry) => ({
      ...registry,
      codeLists: {
        ...registry.codeLists,
        "3035": { closed: false, codes: registry.codeLists["3035"]?.codes ?? {} },
      },
    }));
    const changed = source
      .replace("NAD+DP+", "NAD+PE+9520000000042::9'\nNAD+DP+")
      .replace(/UNT\+(\d+)\+/, (_, count) => `UNT+${Number(count) + 1}+`);
    const flow = await loadFlow(`${folder}flow.yaml`);
    await expect(convertInbound(flow, Buffer.from(changed), registries, pool)).rejects.toThrow(
      /the invoice names parties this mapping does not read: PE/,
    );
  });

  it("refuses totals that do not add up rather than writing them", async () => {
    const changed = source.replace("MOA+176:18.36'", "MOA+176:18.30'");
    expect(changed).not.toBe(source);
    await expect(convert(changed)).rejects.toThrow(
      /TOTALS_MISMATCH at totals\.taxTotal: the sum of the tax subtotals is 18\.36, not the 18\.30 given \(BR-CO-14\)/,
    );
  });

  it("refuses a flow whose mappings do not end in a canonical invoice", async () => {
    const work = await mkdtemp(join(tmpdir(), "libredi-einvoice-"));
    try {
      await cp(folder, work, { recursive: true });
      const text = await readFile(join(work, "flow.yaml"), "utf8");
      await cp(
        `${flows}invoic-to-csv/invoice-to-erp.mapping.yaml`,
        join(work, "invoice-to-erp.mapping.yaml"),
      );
      await writeFile(
        join(work, "flow.yaml"),
        text.replace(
          "  - customer-invoic.mapping.yaml\n",
          "  - customer-invoic.mapping.yaml\n  - invoice-to-erp.mapping.yaml\n",
        ),
      );
      await expect(loadFlow(join(work, "flow.yaml"))).rejects.toThrow(
        "einvoice.yaml writes the canonical invoice itself: a flow with an e-invoice format has no ERP mapping",
      );
      await writeFile(join(work, "flow.yaml"), text);
      const format = await readFile(join(work, "einvoice.yaml"), "utf8");
      await writeFile(join(work, "einvoice.yaml"), format.replace("syntax: ubl", "syntax: pdf"));
      await expect(loadFlow(join(work, "flow.yaml"))).rejects.toThrow(
        "einvoice.yaml is not a valid e-invoice format: /syntax",
      );
      await cp(`${flows}orders-to-csv/orders.mapping.yaml`, join(work, "orders.mapping.yaml"));
      await writeFile(join(work, "einvoice.yaml"), format);
      await writeFile(
        join(work, "flow.yaml"),
        text.replace("  - customer-invoic.mapping.yaml\n", "  - orders.mapping.yaml\n"),
      );
      await expect(loadFlow(join(work, "flow.yaml"))).rejects.toThrow(
        "einvoice.yaml writes invoices, and orders.mapping.yaml is about order",
      );
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});
