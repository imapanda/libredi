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
    expect([...TOPICS].sort()).toEqual(["mapping", ...kinds].sort());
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
