import type { Components } from "@libredi/contracts/api";
import { describe, expect, it } from "vitest";
import { compareFlows, sameMessage } from "./promotion.ts";

type Flow = Components["schemas"]["Flow"];
const stamp = { createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z" };
const flow = (fields: Partial<Flow>): Flow => ({
  id: "1",
  environment: "test",
  partnerId: "p",
  name: "Orders",
  direction: "inbound",
  syntax: "edifact",
  messageType: "ORDERS",
  messageVersion: "D96A",
  associationCode: "",
  sourceEndpointId: null,
  destinationEndpointId: null,
  validation: "strict",
  acknowledgement: "none",
  settings: {},
  enabled: true,
  mappings: [{ mappingId: "m", version: 2 }],
  ...stamp,
  ...fields,
});
const endpoint = (id: string, environment: string, name: string) =>
  ({
    id,
    environment,
    name,
    partnerId: null,
    kind: "sftp-remote",
    settings: {},
    enabled: true,
    ...stamp,
  }) as const;
const context = {
  testEndpoints: [endpoint("e1", "test", "retailer sftp")],
  productionEndpoints: [endpoint("e9", "production", "retailer sftp")],
  mappings: [{ id: "m", name: "orders in", latestVersion: 3, createdAt: stamp.createdAt }],
  none: "none",
  yes: "yes",
  no: "no",
};

describe("compareFlows", () => {
  it("marks every field as new when production has no such flow", () => {
    const rows = compareFlows(flow({}), undefined, context);
    expect(rows.every((row) => row.changed && row.production === undefined)).toBe(true);
    expect(rows.find((row) => row.field === "mappings")?.test).toBe("orders in v2");
  });

  it("compares endpoints by name, as the promotion does, and shows what changes", () => {
    const test = flow({
      sourceEndpointId: "e1",
      mappings: [{ mappingId: "m", version: 3 }],
      validation: "lenient",
    });
    const production = flow({ id: "9", environment: "production", sourceEndpointId: "e9" });
    const changed = compareFlows(test, production, context)
      .filter((row) => row.changed)
      .map((row) => [row.field, row.production, row.test]);
    expect(changed).toEqual([
      ["validation", "strict", "lenient"],
      ["mappings", "orders in v2", "orders in v3"],
    ]);
  });

  it("does not see a change in settings written in another key order", () => {
    const rows = compareFlows(
      flow({ settings: { a: 1, b: { c: 2, d: 3 } } }),
      flow({ settings: { b: { d: 3, c: 2 }, a: 1 } }),
      context,
    );
    expect(rows.find((row) => row.field === "settings")?.changed).toBe(false);
  });
});

describe("sameMessage", () => {
  it("matches flows of the same partner, direction and message, as the api does", () => {
    expect(sameMessage(flow({}), flow({ id: "9", name: "renamed" }))).toBe(true);
    expect(sameMessage(flow({}), flow({ messageVersion: "D01B" }))).toBe(false);
    expect(sameMessage(flow({}), flow({ direction: "outbound" }))).toBe(false);
  });
});
