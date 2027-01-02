import { globSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cli } from "./testing.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));

/** A mapping of its own, with its mistakes to make: the examples change with what their flows refuse. */
const ORDERS = `formatVersion: 1
name: Orders of a fictitious distributor (EDIFACT ORDERS D.96A) to the canonical order
version: 1
flow:
  direction: inbound
  message: { syntax: edifact, type: ORDERS, version: D.96A }
  canonical: { documentType: order, schemaVersion: 1 }
lookups:
  referenceTypes:
    CT: contract
    ON: order
fields:
  documentType: { expression: '"order"' }
  schemaVersion: { expression: "1" }
  documentNumber:
    expression: BGM.e2
  issueDate:
    expression: $fromEdiDate(DTM[e1.c1 = "137"].e1)
  parties:
    fields:
      buyer: { fields: { gln: { expression: 'SG2.NAD[e1 = "BY"].e2.c1' } } }
      supplier: { fields: { gln: { expression: 'SG2.NAD[e1 = "SU"].e2.c1' } } }
  references:
    forEach: SG1.RFF
    fields:
      type: { expression: "$lookup($lookups.referenceTypes, e1.c1)" }
      value: { expression: e1.c2 }
  lines:
    forEach: SG25
    fields:
      lineNumber: { expression: $number(LIN.e1) }
      product: { fields: { gtin: { expression: LIN.e3.c1 } } }
      quantity: { fields: { value: { expression: 'QTY.e1[c1 = "21"].c2' } } }
fixtures:
  - name: an order of one line
    input:
      interchange: { reference: IC1 }
      message: { reference: "1", type: ORDERS, version: D, release: 96A, agency: UN }
      BGM: { e1: { c1: "220" }, e2: PO-0100, e3: "9" }
      DTM: [{ e1: { c1: "137", c2: "20301015", c3: "102" } }]
      SG1: [{ RFF: { e1: { c1: CT, c2: CONTRACT-X1 } } }]
      SG2:
        - NAD: { e1: BY, e2: { c1: "9520000000011" } }
        - NAD: { e1: SU, e2: { c1: "9520000000035" } }
      SG25:
        - LIN: { e1: "1", e3: { c1: "9520000010010" } }
          QTY: [{ e1: { c1: "21", c2: "12" } }]
    expected:
      documentType: order
      schemaVersion: 1
      documentNumber: PO-0100
      issueDate: "2030-10-15"
      parties: { buyer: { gln: "9520000000011" }, supplier: { gln: "9520000000035" } }
      references: [{ type: contract, value: CONTRACT-X1 }]
      lines:
        - { lineNumber: 1, product: { gtin: "9520000010010" }, quantity: { value: "12" } }
`;

describe("libredi lint", () => {
  let folder: string;
  const write = async (name: string, text: string): Promise<string> => {
    const path = join(folder, name);
    await writeFile(path, text);
    return path;
  };
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "libredi-lint-"));
  });
  afterAll(() => rm(folder, { recursive: true, force: true }));

  /** The mapping with one text replaced by another. */
  const broken = async (from: string, to: string): Promise<string> => {
    expect(ORDERS).toContain(from);
    return write("orders.mapping.yaml", ORDERS.replace(from, to));
  };

  it("finds nothing in any mapping of the repository", async () => {
    const files = globSync("examples/flows/**/*.mapping.yaml", { cwd: root });
    const { status, out, err } = await cli(["lint", ...files.map((file) => `${root}${file}`)]);
    expect([status, err]).toEqual([0, ""]);
    expect(out.trim().split("\n")).toHaveLength(files.length);
    expect(out).toContain("orders.mapping.yaml: nothing to say.\n");
  });

  it("says the rule, the field, what to change, and points at the place (1)", async () => {
    const path = await broken("expression: BGM.e2", "expression: BGM.E2");
    const { status, out } = await cli(["lint", path]);
    expect(status).toBe(1);
    expect(out).toBe(
      [
        "orders.mapping.yaml:",
        "  unknown-path in documentNumber: There is no E2 in the segment BGM. Did you mean e2?",
        "    line 16: BGM.E2",
        "                  ^",
        "",
      ].join("\n"),
    );
  });

  it("gives the line of a field that the output cannot have", async () => {
    const path = await broken("  documentNumber:\n", "  documentNo:\n");
    const { out } = await cli(["lint", path]);
    expect(out).toContain(
      "  unknown-field in documentNo: There is no documentNo in a canonical order. (line 16)\n",
    );
  });

  it("lists with --unread what the mapping leaves of each fixture, without changing the status", async () => {
    const orders = await write("orders.mapping.yaml", ORDERS);
    const { status, out } = await cli(["lint", orders, "--unread"]);
    expect(status).toBe(0);
    expect(out).toContain("Not read of an order of one line:\n");
    // The function of the message: a cancellation would be booked as an order (#692).
    expect(out).toContain('  BGM.e3: "9"\n');
    expect(out).not.toContain("interchange");
    expect(out).not.toContain("BGM.e2");
    // The type and the version of a canonical document are for the flow that reads it.
    const outbound = new URL(
      "../../../examples/flows/csv-to-invoic/invoic.mapping.yaml",
      import.meta.url,
    );
    expect((await cli(["lint", fileURLToPath(outbound), "--unread"])).out).toContain(
      "Not read of a credit note of one line: nothing, every value is.\n",
    );
  });

  it("says when the command line, a file or an expression is wrong, and reads the others", async () => {
    expect((await cli(["lint"])).status).toBe(2);
    expect((await cli(["lint", "--what"])).status).toBe(2);
    expect((await cli(["lint", "--help"])).out).toContain("Usage: libredi lint");
    const missing = await cli([
      "lint",
      join(folder, "none.yaml"),
      await write("orders.mapping.yaml", ORDERS),
    ]);
    expect(missing.status).toBe(3);
    expect(missing.out).toContain("nothing to say");
    const invalid = await cli(["lint", await broken("expression: BGM.e2", "expression: BGM.")]);
    expect(invalid.status).toBe(3);
    expect(invalid.err).toMatch(/INVALID_EXPRESSION in documentNumber: The expression ends/);
  });

  it("is run by libredi test too, which passes all the same", async () => {
    const path = await broken(
      "    CT: contract\n",
      '    CT: contract\n  unused: { "1": one }\nx-lookups:\n',
    );
    const text = (await readFile(path, "utf8")).replace("x-lookups:\n    ON: order\n", "");
    const { status, out } = await cli(["test", await write("orders.mapping.yaml", text)]);
    expect(status).toBe(0);
    expect(out).toContain(
      "Lint, which does not change the result:\n  unused-lookup: No expression reads the lookup table unused",
    );
    const clean = await cli(["test", await write("orders.mapping.yaml", ORDERS)]);
    expect(clean.out).not.toContain("Lint");
  });
});
