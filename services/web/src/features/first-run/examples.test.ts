import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalJson, EXAMPLES, readMapping } from "./examples.ts";

// vitest runs from services/web.
const repository = join(process.cwd(), "../..");
const original = (...path: string[]) =>
  readFileSync(join(repository, "examples/flows", ...path), "utf8");

describe("the bundled examples", () => {
  it("are the files of examples/flows, byte for byte", () => {
    const [orders, desadv] = EXAMPLES;
    expect(orders?.mappings[0]?.text).toBe(original("orders-to-csv", "orders.mapping.yaml"));
    expect(orders?.fixture.text).toBe(original("orders-to-csv", "fixtures", "po-0100.edi"));
    expect(desadv?.mappings[0]?.text).toBe(original("csv-to-desadv", "despatch.mapping.yaml"));
    expect(desadv?.mappings[1]?.text).toBe(original("csv-to-desadv", "desadv.mapping.yaml"));
    expect(desadv?.fixture.text).toBe(original("csv-to-desadv", "fixtures", "des-0001.csv"));
    // Compared as bytes too: a text decoder would hide a different line ending.
    expect(Buffer.from(orders?.fixture.text ?? "")).toEqual(
      readFileSync(join(repository, "examples/flows/orders-to-csv/fixtures/po-0100.edi")),
    );
    // The flow files and the ERP formats the settings come from.
    const copy = (file: string) =>
      readFileSync(join(process.cwd(), "src/features/first-run/examples", file), "utf8");
    expect(copy("orders-to-csv.flow.yaml")).toBe(original("orders-to-csv", "flow.yaml"));
    expect(copy("csv-to-desadv.flow.yaml")).toBe(original("csv-to-desadv", "flow.yaml"));
    expect(copy("orders.csv.yaml")).toBe(original("orders-to-csv", "orders.csv.yaml"));
    expect(copy("despatch.csv.yaml")).toBe(original("csv-to-desadv", "despatch.csv.yaml"));
  });

  it("take what libredi flow import stores from each flow.yaml (#478)", () => {
    const [orders, desadv] = EXAMPLES;
    // The directory as the worker matches UNH, from the mapping of the EDIFACT side.
    expect(orders).toMatchObject({
      direction: "inbound",
      messageType: "ORDERS",
      messageVersion: "D.96A",
      associationCode: "",
      settings: { format: { format: "csv" } },
    });
    expect(orders?.settings).not.toHaveProperty("envelope");
    expect(desadv).toMatchObject({
      direction: "outbound",
      messageType: "DESADV",
      messageVersion: "D.96A",
      associationCode: "EAN007",
      settings: { format: { format: "csv" }, envelope: { lineBreak: "lf" } },
    });
    // The mappings in the order of the flow.yaml.
    expect(desadv?.mappings.map((mapping) => mapping.file)).toEqual([
      "despatch.mapping.yaml",
      "desadv.mapping.yaml",
    ]);
  });

  it("name their flow after the flow.yaml, and read as mappings with a name", () => {
    for (const example of EXAMPLES) {
      expect(original(example.id, "flow.yaml")).toContain(`name: ${example.flowName}`);
      for (const mapping of example.mappings) {
        const { name } = readMapping(mapping.text);
        expect(mapping.text).toContain(`name: ${name}`);
      }
    }
  });

  it("refuses a mapping without a name", () => {
    expect(() => readMapping("version: 1\n")).toThrow(/no name/);
    expect(() => readMapping("just a scalar")).toThrow(/not a YAML mapping/);
  });

  it("compares documents whatever the order of their keys", () => {
    expect(canonicalJson({ a: 1, b: [{ d: 1, c: 2 }] })).toBe(
      canonicalJson({ b: [{ c: 2, d: 1 }], a: 1 }),
    );
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: 2 }));
  });
});
