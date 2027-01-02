import { canonicalChecker } from "@libredi/contracts/canonical-check";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, type Mapping } from "./index.ts";
import { createMappingPool, mappingSource } from "./pool.ts";
import { createHandler } from "./serve.ts";

/*
 * The output of a file is held to the canonical document its mapping says it gives (#638), in the
 * worker, where it is an object and the limits of the document hold.
 */

const fields = { documentType: { expression: '"order"' }, number: { expression: "n" } };
const canonical = { documentType: "order", schemaVersion: 1 };
const giving = (direction: string) =>
  ({ flow: { direction, canonical }, fields }) as unknown as Mapping;
const bytes = new TextEncoder().encode('{"n":"PO-1"}');

describe("a worker, for a mapping that gives a canonical document", () => {
  const handler = createHandler(DEFAULT_LIMITS);
  const send = (mapping: Mapping, id = 1) =>
    handler.run({ id, ...mappingSource(mapping), json: bytes });

  it("refuses an output that breaks the schema, with its place and its rule", async () => {
    expect(await send(giving("inbound"))).toEqual({
      id: 1,
      ok: false,
      error: {
        code: "CANONICAL_INVALID",
        message:
          "it is missing, and a canonical order needs it (contracts/canonical/v1/order.schema.json, rule required)",
        field: "schemaVersion",
        position: null,
      },
    });
  });

  it("checks each document once, and only what is to be canonical", async () => {
    const before = canonicalChecker.checked;
    for (let id = 0; id < 5; id++) await send(giving("inbound"), id);
    expect(canonicalChecker.checked).toBe(before + 5);
    for (const mapping of [giving("outbound"), { fields } as unknown as Mapping]) {
      expect(await send(mapping)).toMatchObject({ ok: true });
    }
    expect(canonicalChecker.checked).toBe(before + 5);
  });

  it("holds each of two mappings that share every expression to what it says it gives", async () => {
    const two = createHandler(DEFAULT_LIMITS);
    const file = (mapping: Mapping) => two.run({ id: 1, ...mappingSource(mapping), json: bytes });
    for (let round = 0; round < 3; round++) {
      expect(await file(giving("inbound"))).toMatchObject({ ok: false });
      expect(await file(giving("outbound"))).toMatchObject({ ok: true });
    }
    expect(two.stats().stats).toEqual({ mappings: 2, expressions: Object.keys(fields).length });
  });

  it("gives a value as it is: a fixture shows what its mapping gives, right or wrong", async () => {
    const source = mappingSource(giving("inbound"));
    expect(await handler.run({ id: 1, ...source, input: { n: "PO-1" } })).toEqual({
      id: 1,
      ok: true,
      output: { documentType: "order", number: "PO-1" },
    });
  });
});

describe("a worker process, which may make no code from text", () => {
  const pool = createMappingPool({ size: 1, isolation: "process" });
  afterAll(() => pool.close());

  it("checks the output as a thread does", async () => {
    await expect(pool.runJson(mappingSource(giving("inbound")), bytes)).rejects.toMatchObject({
      code: "CANONICAL_INVALID",
      field: "schemaVersion",
    });
  });
});
