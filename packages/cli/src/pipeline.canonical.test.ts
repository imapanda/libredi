import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { canonicalChecker } from "@libredi/contracts/canonical-check";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { loadCsvFormat } from "@libredi/erp-formats";
import { createMappingPool } from "@libredi/mapping/pool";
import { afterAll, describe, expect, it } from "vitest";
import { type Flow, loadFlow } from "./flow.ts";
import { ConvertError, convertInbound, convertOutbound } from "./pipeline.ts";

/*
 * The canonical document between the two sides of a flow is checked against its schema on every
 * document, in both directions (#638): the cases of the issue, on the reference flows, each with
 * the one change that used to leave without a word.
 */

const flows = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));
const pool = createMappingPool({ size: 1 });
afterAll(() => pool.close());

type Field = { expression?: string; forEach?: string; fields?: Record<string, Field> };

/** A reference flow, with the fields of one of its mappings changed in place. */
async function flowWith(
  name: string,
  index = 0,
  change: (fields: Record<string, Field>) => void = () => undefined,
): Promise<Flow> {
  const flow = await loadFlow(`${flows}${name}/flow.yaml`);
  const mappings = structuredClone(flow.mappings) as unknown as { fields: Record<string, Field> }[];
  change(mappings[index]?.fields as Record<string, Field>);
  return { ...flow, mappings: mappings as unknown as Flow["mappings"] };
}

const outbound = (flow: Flow, file: string, text: string) =>
  convertOutbound(flow, { [file]: new TextEncoder().encode(text) }, corpusRegistries, pool, {
    reference: "IC000950",
    preparedAt: "2030-10-30T10:00",
  });

/** What a conversion refused, as the command shows it. */
async function refusal(conversion: Promise<unknown>): Promise<ConvertError> {
  const error = await conversion.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ConvertError);
  return error as ConvertError;
}

describe("an ERP file to EDIFACT", () => {
  const invoices = "customer-invoices.csv";
  const file = readFile(`${flows}csv-to-invoic/fixtures/inv-2030-0101.csv`, "utf8");
  const changed = async (from: string, to: string) => {
    const text = (await file).replace(from, to);
    expect(text).not.toBe(await file);
    return text;
  };

  it("refuses an invoice without its VAT per rate, which its mapping does not notice", async () => {
    const flow = await flowWith("csv-to-invoic", 0, (fields) => {
      const totals = fields["totals"]?.fields as Record<string, Field>;
      totals["taxTotal"] = { expression: "header.taxTotal" };
    });
    const error = await refusal(outbound(flow, invoices, await changed("T;20;24,00;4,80\r\n", "")));
    expect(error.stage).toBe("mapping");
    expect(error.message).toBe(
      'The mapping "ERP customer invoices (CSV) to canonical invoice" failed (document 2): CANONICAL_INVALID in taxSubtotals: it is missing, and a canonical invoice needs it (contracts/canonical/v1/invoice.schema.json, rule required)',
    );
  });

  it("refuses a date in another layout, in the mapping and the format as they are", async () => {
    const error = await refusal(
      outbound(
        await flowWith("csv-to-invoic"),
        invoices,
        await changed("INV-2030-0101;2030-10-25;", "INV-2030-0101;25/10/2030;"),
      ),
    );
    expect(error.message).toMatch(
      /failed \(document 1\): CANONICAL_INVALID in issueDate: it is "25\/10\/2030", and must be a date written YYYY-MM-DD/,
    );
  });

  it("checks each document once, where it is produced", async () => {
    const flow = await flowWith("csv-to-invoic");
    await outbound(flow, invoices, await file);
    const before = canonicalChecker.counts;
    await outbound(flow, invoices, await file);
    // The file holds two invoices, and the flow two mappings.
    expect(canonicalChecker.counts).toEqual({
      compiled: before.compiled,
      checked: before.checked + 2,
    });
  });
});

describe("an ERP file that holds the canonical document itself", () => {
  const confirmations = "confirmations.csv";
  const columns = [
    { name: "NUMBER", documentField: "documentNumber" },
    { name: "DATE", documentField: "issueDate" },
    { name: "STATUS", documentField: "responseStatus" },
    { name: "BUYER", documentField: "parties.buyer.gln" },
    { name: "SUPPLIER", documentField: "parties.supplier.gln" },
    { name: "LINE", field: "lineNumber", type: "integer" },
    { name: "GTIN", field: "product.gtin" },
    { name: "LINE_STATUS", field: "status" },
  ];
  const flow = async (): Promise<Flow> => {
    const ordrsp = await flowWith("csv-to-ordrsp");
    return {
      ...ordrsp,
      mappings: ordrsp.mappings.slice(-1),
      format: loadCsvFormat({
        formatVersion: 1,
        format: "csv",
        separator: ";",
        lineEnding: "lf",
        files: [
          {
            name: confirmations,
            header: true,
            records: [{ name: "line", source: "lines", columns }],
          },
        ],
      }),
    };
  };
  const text = `NUMBER;DATE;STATUS;BUYER;SUPPLIER;LINE;GTIN;LINE_STATUS
ORS-1;2030-10-16;accepted;9520000000011;9520000000035;1;9520000010010;accepted
ORS-2;2030-10-16;changed;9520000000011;9520000000035;1;9520000010010;rejected
`;

  it("is read without columns for its type and its version, which the mapping names", async () => {
    const bytes = await outbound(await flow(), confirmations, text);
    expect(Buffer.from(bytes).toString("latin1")).toContain("BGM+231+ORS-2+4'");
  });

  it("is refused where the file breaks the schema", async () => {
    const error = await refusal(
      outbound(await flow(), confirmations, text.replace("10010;rejected", "10010;refused")),
    );
    expect(error.stage).toBe("input");
    expect(error.message).toBe(
      'The ERP file does not give a valid canonical document (document 2): CANONICAL_INVALID in lines[0].status: it is "refused", and must be one of "accepted", "changed", "rejected" (contracts/canonical/v1/order-response.schema.json, rule enum)',
    );
  });
});

describe("EDIFACT to an ERP file", () => {
  const at = (file: string) => readFile(`${flows}${file}`);

  it("refuses a canonical document that the ERP mapping would take as it is", async () => {
    // The ERP mapping reads no currency: the file it gives is the same without it.
    const without = await flowWith("invoic-to-csv", 0, (fields) => {
      delete fields["currency"];
    });
    const bytes = await at("invoic-to-csv/fixtures/inv-2030-0001.edi");
    const error = await refusal(convertInbound(without, bytes, corpusRegistries, pool));
    expect(error.stage).toBe("mapping");
    expect(error.message).toMatch(
      /failed: CANONICAL_INVALID in currency: it is missing, and a canonical invoice needs it/,
    );
  });

  it.each([
    ["orders-to-csv", "po-0100", "RFF+CT:CONTRACT-X1'", "RFF+CT'"],
    ["invoic-to-csv", "inv-2030-0001", "RFF+AAK:DES-0100'", "RFF+AAK'"],
    ["desadv-to-csv", "des-0002", "RFF+ON:PO-0002'", "RFF+ON:PO-0002'\nRFF+ON'"],
    ["ordrsp-to-csv", "ors-0100", "RFF+ON:PO-0100'", "RFF+ON:PO-0100'\nRFF+ON'"],
  ])(
    "%s: takes a reference without its number, which refers to nothing (audit)",
    async (name, file, from, to) => {
      const edi = (await at(`${name}/fixtures/${file}.edi`)).toString("latin1");
      expect(edi).toContain(from);
      const segments = edi.replace(from, to);
      const count = segments
        .slice(segments.indexOf("UNH+"), segments.indexOf("UNT+"))
        .split("'").length;
      const bytes = Buffer.from(segments.replace(/UNT\+[0-9]+\+/, `UNT+${count}+`), "latin1");
      const [written] = await convertInbound(await flowWith(name), bytes, corpusRegistries, pool);
      expect(written?.bytes.length).toBeGreaterThan(100);
    },
  );

  it("refuses it too when the ERP format reads the canonical document itself", async () => {
    const flow = await flowWith("orders-to-csv", 0, (fields) => {
      const line = fields["lines"]?.fields as Record<string, Field>;
      line["colour"] = { expression: '"red"' };
    });
    const bytes = await at("orders-to-csv/fixtures/po-0100.edi");
    const error = await refusal(convertInbound(flow, bytes, corpusRegistries, pool));
    expect(error.message).toMatch(
      /failed: CANONICAL_INVALID in lines\[0\]\.colour: it is not a property a canonical order has there/,
    );
  });
});
