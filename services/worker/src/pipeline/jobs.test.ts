import { describe, expect, it } from "vitest";
import { deliveryNameRefusal } from "./jobs.ts";

// The rule itself is tested with the contract (packages/contracts, delivery-name.test.ts).
describe("the file name of a delivery (#472)", () => {
  it("is taken as the contract takes it", () => {
    expect(deliveryNameRefusal("orders-000123.edi")).toBeUndefined();
  });

  it("is refused with the rule and what to change, without the name", () => {
    const problem = deliveryNameRefusal("PO-4711: daily.csv");
    expect(problem).toMatch(/^the file name of the delivery has a character .*outputName$/);
    expect(problem).not.toContain("PO-4711");
  });
});
