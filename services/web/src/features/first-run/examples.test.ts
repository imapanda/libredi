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
  });

  it("name their flow after the flow.yaml, and read as mappings with a name", () => {
    for (const example of EXAMPLES) {
      expect(original(example.id, "flow.yaml")).toContain(`name: ${example.flowName}`);
      for (const mapping of example.mappings) {
        expect(readMapping(mapping.text).name.length).toBeGreaterThan(0);
      }
    }
  });

  it("compares documents whatever the order of their keys", () => {
    expect(canonicalJson({ a: 1, b: [{ d: 1, c: 2 }] })).toBe(
      canonicalJson({ b: [{ c: 2, d: 1 }], a: 1 }),
    );
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: 2 }));
  });
});
