import { readFile } from "node:fs/promises";
import { type FormatValue, loadFormat, valuesOf } from "@libredi/erp-formats";
import { describe, expect, it } from "vitest";
import { missingIn, shapeOfMapping, shapeOfSchema } from "./shape.ts";

const schema = async (name: string) =>
  JSON.parse(
    await readFile(
      new URL(`../../../contracts/canonical/v1/${name}.schema.json`, import.meta.url),
      "utf8",
    ),
  );
const value = (sources: string[], field: string): FormatValue => ({
  sources,
  field,
  required: false,
  place: "",
  type: "string",
});

describe("the shape of a canonical document", () => {
  it("knows its properties, through lists and references, and no other", async () => {
    const order = shapeOfSchema(await schema("order"), await schema("common"));
    for (const there of [
      value([], "documentNumber"),
      value([], "parties.buyer.gln"),
      value([], "parties.buyer.address.postalCode"),
      value(["lines"], "product.gtin"),
      value(["lines"], "unitPrice.basisQuantity"),
      value(["references"], "type"),
    ]) {
      expect(missingIn(order, there)).toBeUndefined();
    }
    expect(missingIn(order, value([], "parties.buyer.glm"))).toMatchObject({
      path: "parties.buyer.glm",
      names: expect.arrayContaining(["gln", "name"]),
    });
    expect(missingIn(order, value(["lines"], "product.ean"))?.path).toBe("lines[].product.ean");
    expect(missingIn(order, value(["rows"], "qty"))?.path).toBe("rows");
    // Nothing is inside a text.
    expect(missingIn(order, value([], "documentNumber.text"))).toEqual({
      path: "documentNumber.text",
      names: [],
    });
  });
});

describe("the shape of what a mapping gives", () => {
  const shape = shapeOfMapping({
    number: { expression: "n" },
    header: { fields: { date: { expression: "d" }, rest: { expression: "$" } } },
    rows: { forEach: "lines", fields: { item: { expression: "i" } } },
    others: { expression: "lines.{}" },
  });

  it("knows the names it writes, and nothing of what an expression gives", () => {
    for (const there of [
      value([], "number"),
      value([], "header.date"),
      value([], "header.rest.anything"),
      value(["rows"], "item"),
      value(["others"], "anything"),
    ]) {
      expect(missingIn(shape, there)).toBeUndefined();
    }
    expect(missingIn(shape, value([], "header.day"))).toEqual({
      path: "header.day",
      names: ["date", "rest"],
    });
    expect(missingIn(shape, value(["rows"], "itm"))).toEqual({
      path: "rows[].itm",
      names: ["item"],
    });
  });
});

describe("the values of a format", () => {
  it("are found in the lists of an XML format, one inside the other", () => {
    const format = loadFormat({
      formatVersion: 1,
      format: "xml",
      root: "D",
      fields: [{ path: "@n", field: "n", required: true }],
      records: [
        {
          path: "P",
          source: "pallets",
          fields: [{ path: "@code", field: "code" }],
          records: [{ path: "C", source: "contents", fields: [{ path: "@q", field: "q" }] }],
        },
      ],
    });
    expect(valuesOf(format)).toEqual([
      { sources: [], field: "n", required: true, place: "/@n", type: "string" },
      { sources: ["pallets"], field: "code", required: false, place: "/P/@code", type: "string" },
      {
        sources: ["pallets", "contents"],
        field: "q",
        required: false,
        place: "/P/C/@q",
        type: "string",
      },
    ]);
  });
});
