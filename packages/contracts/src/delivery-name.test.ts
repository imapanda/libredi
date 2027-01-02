import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  deliveryNameProblem,
  flowFileNamesProblem,
  MAX_DELIVERY_NAME_BYTES,
  perMessageName,
} from "./delivery-name.ts";
import { loadJson } from "./load.ts";

const ajv = new Ajv2020({ strict: true });
addFormats(ajv);
const payload = ajv.compile(
  loadJson("jobs/transport-deliver.schema.json") as Record<string, unknown>,
);
const inContract = (fileName: string) =>
  payload({ endpoint: "erp", fileName, archiveSha256: "0".repeat(64) });
const bytes = (name: string) => Buffer.byteLength(name, "utf8");

describe("the file name of a delivery (#472, #637)", () => {
  it.each([
    "orders-000123.edi",
    "ORDERS 2026-12-12.csv",
    "con-1.txt",
    "COM10.txt",
    `${"é".repeat(98)}.edi`, // 200 bytes of UTF-8
  ])("takes %j", (name) => {
    expect(deliveryNameProblem(name)).toBeUndefined();
  });

  it.each([
    ["é".repeat(101), `202 bytes of UTF-8, more than ${MAX_DELIVERY_NAME_BYTES}`],
    ["", "empty"],
    ["PO-4711: daily.csv", "a character Windows refuses"],
    ["../PO-4711.csv", "a character Windows refuses"],
    [".csv", "starts or ends with a space or a dot"],
    ["in/PO-4711.csv", "a character Windows refuses"],
    ["PO-4711.", "starts or ends with a space or a dot"],
    ["PO-4711.csv ", "starts or ends with a space or a dot"],
    ["CON.txt", "a name Windows reserves"],
    ["lpt¹ .csv", "a name Windows reserves"],
    ["PO-4711\u202evsc.exe", "an invisible character"],
    ["PO-4711\n.csv", "a control character"],
    ["PO-4711\ud800.csv", "a character that not every system keeps"],
  ])("refuses %j, and says which rule without the name", (name, rule) => {
    const problem = deliveryNameProblem(name);
    expect(problem).toContain(rule);
    expect(problem).not.toContain("PO-4711");
  });

  it("says more than a general reason of every character the contract refuses", () => {
    for (let code = 0; code < 0x2100; code += 1) {
      const c = String.fromCodePoint(code);
      for (const name of [`a${c}b.csv`, `${c}b.csv`, `a.csv${c}`]) {
        const problem = deliveryNameProblem(name);
        expect(problem === undefined, JSON.stringify(name)).toBe(inContract(name));
        expect(problem ?? "", JSON.stringify(name)).not.toContain("not every system keeps");
      }
    }
  });

  it("refuses what the contract of the job refuses, and the names over its length in bytes", () => {
    // The characters and the words the rule is about, more often than chance would give them.
    const piece = fc.oneof(
      fc.constantFrom(...'/\\:*?"<>|. \u0000\u0085\u061c\u200b\u202e\u2066\ufeff¹é$'),
      fc.constantFrom("CON", "nul", "Com", "LPT", "CONIN$", "1", "a", ".csv", "📦"),
      fc.string({ unit: "grapheme", maxLength: 3 }),
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 8 }), (pieces) => {
        const name = pieces.join("");
        expect(deliveryNameProblem(name) === undefined).toBe(
          inContract(name) && bytes(name) <= MAX_DELIVERY_NAME_BYTES,
        );
      }),
      { numRuns: 5000 },
    );
  });
});

describe("the files of an inbound flow (#637)", () => {
  const csv = (...names: string[]) => ({
    format: { format: "csv", files: names.map((name) => ({ name })) },
  });

  it.each([
    ["a CSV format", csv("orders.csv", "lines.csv")],
    ["a JSON format and its name", { format: { format: "json" }, outputName: "orders.json" }],
    ["a JSON format without a name", { format: { format: "json" } }],
    ["a name that is only reserved without the id", csv("CON.csv")],
    ["an outputName that is not a text, which the worker leaves out", { outputName: null }],
    ["an outputName the format does not use", { ...csv("orders.csv"), outputName: "a:b" }],
    ["settings of another shape, for other checks", { format: "csv" }],
    [
      "an outputName that an e-invoice does not read",
      { format: { format: "einvoice" }, outputName: "a:b" },
    ],
    ["files of another shape", { format: { format: "csv", files: [null, { name: 4 }] } }],
  ])("are taken: %s", (_label, settings) => {
    expect(flowFileNamesProblem(settings)).toBeUndefined();
  });

  it.each([
    [
      "an outputName with a colon",
      { format: { format: "json" }, outputName: "orders: daily.json" },
      /^settings\.outputName cannot .*a character Windows refuses/,
    ],
    [
      "the second file of a format",
      csv("orders.csv", "lines/x.csv"),
      /^settings\.format\.files\[1\]\.name cannot /,
    ],
    [
      "a name that ends with a dot",
      csv("orders."),
      /with the id of its message .*starts or ends with a space or a dot/,
    ],
    [
      "a name too long once it has the id",
      csv(`${"a".repeat(170)}.csv`),
      /with the id of its message .*211 bytes of UTF-8, more than 200/,
    ],
    [
      "a reserved name used as it is",
      { ...csv("CON.csv"), fileNames: "as-configured" },
      /: it is a name Windows reserves/,
    ],
  ])("are refused, naming the setting and the rule: %s", (_label, settings, problem) => {
    expect(flowFileNamesProblem(settings)).toMatch(problem);
  });

  it("have the id of the message before their extension", () => {
    expect(perMessageName("orders.csv", "m1")).toBe("orders-m1.csv");
    expect(perMessageName("ORDERS", "m1")).toBe("ORDERS-m1");
    expect(perMessageName(".hidden", "m1")).toBe(".hidden-m1");
    expect(perMessageName("a.b.xml", "m1")).toBe("a.b-m1.xml");
  });
});
