import { describe, expect, it } from "vitest";
import { deliveryNameRefusal } from "./jobs.ts";

// The rule itself is tested with the contract (packages/contracts, delivery-name.test.ts).
describe("the file name of a delivery (#472)", () => {
  it("is taken as the contract takes it", () => {
    expect(deliveryNameRefusal("orders-000123.edi")).toBeUndefined();
  });

  it("is refused with the rule and what to change, without the name (#654)", () => {
    const problem = deliveryNameRefusal("PO-4711: daily.csv") as string;
    expect(problem).toMatch(/^the file name of the delivery has a character Windows refuses /);
    expect(problem).toMatch(/change the file names of the flow's format, or its outputName$/);
    expect(problem).not.toContain("PO-4711");
    // With what comes before it, within what the message of a job given up keeps of a reason.
    expect(`PermanentError: ${problem}`.length).toBeLessThan(300);
  });
});
