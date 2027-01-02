import { describe, expect, it } from "vitest";
import transportDeliver from "../../../../contracts/jobs/transport-deliver.schema.json" with {
  type: "json",
};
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
    ["PO-4711: daily.csv", "has a character Windows refuses"],
    ["a/PO-4711.csv", "has a character Windows refuses"],
    ["PO-4711\u0000.csv", "has a control character"],
    ["PO-4711\u202evsc.exe", "has an invisible character"],
    [".csv", "starts or ends with a space or a dot"],
    ["PO-4711.", "starts or ends with a space or a dot"],
    ["PO-4711.csv ", "starts or ends with a space or a dot"],
    ["CON.txt", "is a name Windows reserves"],
    ["lpt\u00b9", "is a name Windows reserves"],
    ["", "is empty"],
  ])("refuses %j, and says the one rule it breaks without the name (#654)", (name, rule) => {
    const problem = deliveryNameProblem(name) as string;
    expect(problem).toContain(`the file name of the delivery ${rule}`);
    expect(problem).not.toContain("PO-4711");
    // With what comes before it, within what the message of a job given up keeps of a reason.
    expect(`PermanentError: ${problem}`.length).toBeLessThan(300);
    expect(problem).toMatch(/change the file names of the flow's format, or its outputName$/);
  });

  it("refuses what the contract refuses, and nothing else", () => {
    const { pattern, not } = transportDeliver.properties.fileName;
    const reserved = new RegExp(not.anyOf[1]?.pattern as string, "u");
    const characters = Array.from({ length: 0x2100 }, (_, code) => String.fromCodePoint(code));
    const names = [
      ...characters.flatMap((c) => [`a${c}b.csv`, `${c}b.csv`, `a.csv${c}`]),
      ...["con", "NUL .txt", "com0", "com1", "COM\u00b2.x", "conin$", "console", "aux.", "..", "."],
      "\ufeffa",
      "a\ufeffb",
    ];
    const differ = names.filter((name) => {
      const allowed = new RegExp(pattern, "u").test(name) && !reserved.test(name);
      return allowed !== (deliveryNameProblem(name) === undefined);
    });
    expect(differ).toEqual([]);
  });
});
