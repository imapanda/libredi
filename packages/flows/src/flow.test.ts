import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { buildFlow, FlowError } from "./flow.ts";

/*
 * buildFlow, from documents, as the translator gets them in a request. The command line reads the
 * same documents from files; packages/cli tests that path and the reference flows end to end.
 */

const flows = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));
const yaml = (path: string) => parse(readFileSync(`${flows}${path}`, "utf8")) as unknown;
const named = (path: string) => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  document: yaml(path),
});

const ENVELOPE = {
  syntax: { identifier: "UNOA" as const, version: 3 as const },
  sender: { id: "9520000000035", qualifier: "14" },
  recipient: { id: "9520000000011", qualifier: "14" },
  lineBreak: "lf" as const,
};

describe("buildFlow", () => {
  it("builds an inbound flow from its documents", () => {
    const flow = buildFlow(
      { name: "Orders" },
      [named("orders-to-csv/orders.mapping.yaml")],
      named("orders-to-csv/orders.csv.yaml"),
    );
    expect(flow).toMatchObject({
      name: "Orders",
      direction: "inbound",
      message: { type: "ORDERS", version: "D", release: "96A", agency: "UN" },
      outputName: "orders.csv",
    });
  });

  it("builds an outbound flow with its envelope, line breaks written out", () => {
    const flow = buildFlow(
      { name: "Responses", message: { associationCode: "EAN008" }, envelope: ENVELOPE },
      [
        named("csv-to-ordrsp/order-confirmation.mapping.yaml"),
        named("csv-to-ordrsp/ordrsp.mapping.yaml"),
      ],
      named("csv-to-ordrsp/order-confirmation.csv.yaml"),
    );
    expect(flow.direction).toBe("outbound");
    expect(flow.envelope).toMatchObject({ lineBreak: "\n", sender: { id: "9520000000035" } });
    expect(flow.message.associationCode).toBe("EAN008");
  });

  it.each([
    ["no mapping", [], "orders-to-csv/orders.csv.yaml", "a flow has at least one mapping"],
    [
      "a document that is not a mapping",
      [{ name: "x.yaml", document: { name: "x" } }],
      "orders-to-csv/orders.csv.yaml",
      "x.yaml: not a valid mapping",
    ],
    [
      "a format that is not one",
      ["orders-to-csv/orders.mapping.yaml"],
      "orders-to-csv/orders.mapping.yaml",
      "is not an ERP format",
    ],
  ])("refuses %s", (_label, mappings, format, message) => {
    const documents = mappings.map((m) => (typeof m === "string" ? named(m) : m));
    expect(() => buildFlow({ name: "Bad" }, documents, named(format))).toThrow(FlowError);
    expect(() => buildFlow({ name: "Bad" }, documents, named(format))).toThrow(message);
  });
});
