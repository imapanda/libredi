import type { Components } from "@libredi/contracts/api";
import { describe, expect, it } from "vitest";
import {
  compareFlows,
  compareMappingFields,
  compareMappingParts,
  sameMessage,
} from "./promotion.ts";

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

  it("names each setting that changes, rather than the whole format twice", () => {
    const settings = (name: string, more = {}) => ({
      format: { format: "csv", files: [{ name, columns: ["a", "b"] }], ...more },
    });
    const rows = compareFlows(
      flow({ settings: settings("new.csv", { separator: ";" }) }),
      flow({ settings: { ...settings("old.csv"), fileNames: "as-configured" } }),
      context,
    );
    expect(
      rows.flatMap(({ field, path, production, test }) =>
        field === "settings" ? [[path, production, test]] : [],
      ),
    ).toEqual([
      ["format.files[0].name", "old.csv", "new.csv"],
      ["format.separator", undefined, ";"],
      ["fileNames", "as-configured", undefined],
    ]);
  });
});

describe("sameMessage", () => {
  it("matches flows of the same partner, direction and message, as the api does", () => {
    expect(sameMessage(flow({}), flow({ id: "9", name: "renamed" }))).toBe(true);
    expect(sameMessage(flow({}), flow({ messageVersion: "D01B" }))).toBe(false);
    expect(sameMessage(flow({}), flow({ direction: "outbound" }))).toBe(false);
  });
});

describe("compareMappingFields", () => {
  const doc = (fields: object) => ({ fields });
  it("lists added, removed and changed fields, nested ones included, with their confidence", () => {
    const production = doc({
      number: { expression: "documentNumber", confidence: "high" },
      date: { expression: "issueDate" },
      lines: { forEach: "lines", fields: { qty: { expression: "quantity" } } },
    });
    const test = doc({
      number: { expression: "documentNumber", confidence: "low" },
      lines: {
        forEach: "lines",
        fields: { qty: { expression: "quantity.value" }, unit: { expression: "unit" } },
      },
      buyer: { expression: "parties.buyer.gln", confidence: "medium" },
    });
    expect(compareMappingFields(production, test)).toEqual([
      {
        path: "number",
        change: "changed",
        before: "documentNumber",
        after: "documentNumber",
        confidenceBefore: "high",
        confidenceAfter: "low",
      },
      {
        path: "lines.qty",
        change: "changed",
        before: "quantity",
        after: "quantity.value",
        confidenceBefore: undefined,
        confidenceAfter: undefined,
      },
      { path: "lines.unit", change: "added", after: "unit", confidenceAfter: undefined },
      { path: "buyer", change: "added", after: "parties.buyer.gln", confidenceAfter: "medium" },
      { path: "date", change: "removed", before: "issueDate", confidenceBefore: undefined },
    ]);
  });

  it("sees every field as added when production has no version of the mapping", () => {
    expect(
      compareMappingFields(undefined, doc({ a: { expression: "x" } })).map((c) => c.change),
    ).toEqual(["added"]);
  });
});

describe("compareMappingParts (#688)", () => {
  const before = {
    name: "orders in",
    version: 1,
    description: "Orders",
    lookups: { units: { PCE: "EA", KGM: "KG" }, customers: { A: 1 } },
    fields: {
      unit: { expression: "x", note: "checked by the ERP team" },
      qty: { expression: "y" },
    },
    fixtures: [
      { name: "one line", input: { a: 1 }, expected: { b: 1 } },
      { name: "the one that failed", input: {}, expected: {} },
    ],
  };

  it("lists each entry of a table, each fixture, the notes and the rest that differ", () => {
    const after = {
      ...before,
      version: 2,
      description: "Orders, revised",
      lookups: { units: { PCE: "BOX", KGM: "KG", LTR: "L" } },
      fields: { ...before.fields, unit: { expression: "x", note: "to check" } },
      fixtures: [{ ...before.fixtures[0], expected: { b: 2 } }, { name: "two lines" }],
    };
    expect(compareMappingParts(before, after)).toEqual([
      {
        part: "other",
        name: "description",
        change: "changed",
        before: "Orders",
        after: "Orders, revised",
      },
      { part: "fixture", name: "one line", change: "changed" },
      { part: "fixture", name: "two lines", change: "added" },
      { part: "fixture", name: "the one that failed", change: "removed" },
      { part: "lookup", name: "units.PCE", change: "changed", before: "EA", after: "BOX" },
      { part: "lookup", name: "units.LTR", change: "added", after: "L" },
      { part: "lookup", name: "customers.A", change: "removed", before: "1" },
      {
        part: "annotation",
        name: "unit",
        change: "changed",
        before: '{"note":"checked by the ERP team"}',
        after: '{"note":"to check"}',
      },
    ]);
  });

  it("finds nothing in the same mapping under another version, in another order of its keys", () => {
    const { lookups, ...others } = before;
    const same = { lookups: { customers: { A: 1 }, units: { KGM: "KG", PCE: "EA" } }, ...others };
    expect(compareMappingParts(before, { ...same, version: 9 })).toEqual([]);
  });

  it("says that the fields are in another order, which is the order of the output", () => {
    const field = { expression: "x" };
    const line = (...names: string[]) => Object.fromEntries(names.map((name) => [name, field]));
    const one = { fields: { a: field, b: field, c: field, rows: { fields: line("x", "y", "z") } } };
    const two = {
      fields: { a: field, c: field, new: field, b: field, rows: { fields: line("z", "y", "x") } },
    };
    expect(compareMappingParts(one, two)).toEqual([
      { part: "order", name: "fields", change: "changed", before: "b, c", after: "c, b" },
      {
        part: "order",
        name: "rows.fields",
        change: "changed",
        before: "x, y, z",
        after: "z, y, x",
      },
    ]);
    // A field added or removed moves none of the others.
    expect(compareMappingParts(one, { fields: { b: field, rows: one.fields.rows } })).toEqual([]);
  });

  it("shows the tables of a mapping that is new", () => {
    expect(compareMappingParts({}, { lookups: { units: { PCE: "BOX" } } })).toEqual([
      { part: "lookup", name: "units.PCE", change: "added", after: "BOX" },
    ]);
  });

  it("keeps apart two fixtures of one name, and two entries that dots would make one", () => {
    const one = { lookups: { "a.b": { c: 1 } }, fixtures: [{ name: "x" }, { name: "x", a: 1 }] };
    const two = { lookups: { a: { "b.c": 1 }, empty: {} }, fixtures: [{ name: "x" }] };
    expect(compareMappingParts(one, two).map(({ name, change }) => [name, change])).toEqual([
      ["x (2)", "removed"],
      ['a["b.c"]', "added"],
      ["empty", "added"],
      ['a.b["c"]', "removed"],
    ]);
  });

  it("does not stop at a document that is not what the contract says", () => {
    expect(compareMappingParts({ lookups: [1], fixtures: "none" }, { lookups: null })).toEqual([]);
  });
});
