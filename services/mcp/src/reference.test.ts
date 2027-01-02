import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { referenceText, TOPICS } from "./reference.ts";

/* The texts of read_reference, from the pages of the repository. */
describe("the texts of read_reference", () => {
  it("have every canonical document, by the name a mapping gives it", () => {
    const contract = JSON.parse(
      readFileSync(
        new URL("../../../contracts/mapping/mapping.schema.json", import.meta.url),
        "utf8",
      ),
    );
    const { canonical } = contract.properties.flow.properties;
    const kinds: string[] = canonical.properties.documentType.enum;
    expect([...TOPICS].sort()).toEqual(["mapping", "einvoice", ...kinds].sort());
  });

  it("have the format of an electronic invoice, with all it refers to", () => {
    const documents = JSON.parse(referenceText("einvoice"));
    const contract = new URL(
      "../../../contracts/erp-formats/v1/einvoice.schema.json",
      import.meta.url,
    );
    const { $schema: _, $id: __, ...format } = JSON.parse(readFileSync(contract, "utf8"));
    expect(documents["einvoice.schema.json"]).toEqual(format);
    const references = Object.entries(documents).flatMap(([file, document]) =>
      [...JSON.stringify(document).matchAll(/"\$ref":"([^"#]*)#\/\$defs\/([^"]+)"/g)].map(
        ([, to, name]) => [to || file, name] as const,
      ),
    );
    expect(references.map(([, name]) => name)).toEqual(expect.arrayContaining(["party", "name"]));
    for (const [file, name] of references) {
      expect(documents[file as string]?.$defs, `${file} ${name}`).toHaveProperty(name as string);
    }
  });

  it("say what they are for, and come in a few parts of an answer", () => {
    expect(referenceText("mapping")).toMatch(/^# Mapping reference/);
    expect(referenceText("mapping")).toContain("SG25");
    // No link an assistant cannot open; those of the web stay.
    expect(referenceText("mapping")).not.toMatch(/\]\((?!https?:)/);
    const order = JSON.parse(referenceText("order"));
    expect(order.order.properties).toHaveProperty("documentNumber");
    expect(order.common).toHaveProperty("$defs");
    for (const topic of TOPICS) {
      expect(referenceText(topic).length, topic).toBeGreaterThan(5_000);
      expect(referenceText(topic).length, topic).toBeLessThan(200_000);
    }
  });
});
