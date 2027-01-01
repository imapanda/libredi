import { describe, expect, it } from "vitest";
import { deliveryNameProblem, MAX_DELIVERY_NAME_BYTES } from "./jobs.ts";

describe("the file name of a delivery (#472)", () => {
  it.each([
    ["orders-000123.edi"],
    ["ORDERS 2026-12-12.csv"],
    [`${"\u00e9".repeat(98)}.edi`], // 200 bytes of UTF-8
  ])("takes %j", (name) => {
    expect(deliveryNameProblem(name)).toBeUndefined();
  });

  it("refuses a name over the bytes a file system keeps, with its length", () => {
    const name = "\u00e9".repeat(101); // 101 characters, 202 bytes
    expect(deliveryNameProblem(name)).toContain(
      `202 bytes of UTF-8, more than ${MAX_DELIVERY_NAME_BYTES}`,
    );
  });

  it.each([
    ["a colon", "PO-4711: daily.csv"],
    ["a leading dot", ".csv"],
    ["a trailing dot", "PO-4711."],
    ["a trailing space", "PO-4711.csv "],
    ["a reserved name", "CON.txt"],
    ["a right-to-left override", "PO-4711\u202evsc.exe"],
  ])("refuses %s, and says which rule without the name", (_, name) => {
    const problem = deliveryNameProblem(name);
    expect(problem).toContain("not one partners' systems keep as it is");
    expect(problem).not.toContain("PO-4711");
  });
});
