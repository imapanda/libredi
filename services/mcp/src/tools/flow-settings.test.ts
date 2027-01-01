import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { z } from "zod";
import { envelope, erpFormat, expectedParty, flowSettings } from "./flow-settings.ts";

const contract = (path: string) =>
  fileURLToPath(new URL(`../../../../contracts/${path}`, import.meta.url));
const schema = (path: string) => JSON.parse(readFileSync(contract(path), "utf8"));
const keys = (shape: object) => Object.keys(shape).sort();

/** The properties of a shape of zod, and those it requires, as a JSON schema says them. */
function described(object: z.ZodObject) {
  const required = Object.entries(object.shape)
    .filter(([, type]) => !(type as z.ZodType).safeParse(undefined).success)
    .map(([name]) => name);
  return { properties: keys(object.shape), required: required.sort() };
}

describe("the settings of a flow, as its contracts have them", () => {
  it.each(readdirSync(contract("erp-formats/v1/examples")))("takes the format of %s", (file) => {
    const document = parse(readFileSync(contract(`erp-formats/v1/examples/${file}`), "utf8"));
    expect(erpFormat.parse(document)).toEqual(document);
  });

  it.each(erpFormat.options)("has the properties of the ERP format of the contract", (option) => {
    const format = [...option.shape.format.values][0];
    const { properties, required } = schema(`erp-formats/v1/${format}.schema.json`);
    expect(described(option)).toEqual({
      properties: keys(properties),
      required: [...required].sort(),
    });
  });

  it("has the columns of the contract", () => {
    const common = schema("erp-formats/v1/common.schema.json").$defs.column.properties;
    const fixed = schema("erp-formats/v1/fixed-width.schema.json").$defs.column.properties;
    const columnOf = (name: string) => {
      const option = erpFormat.options.find((o) => o.shape.format.values.has(name as never));
      const files = (option as unknown as { shape: { files: z.ZodArray<z.ZodObject> } }).shape
        .files;
      const records = files.element.shape["records"] as z.ZodArray<z.ZodObject>;
      return (records.element.shape["columns"] as z.ZodArray<z.ZodObject>).element;
    };
    expect(keys(columnOf("csv").shape)).toEqual(keys(common));
    expect(keys(columnOf("fixed-width").shape)).toEqual(keys({ ...common, ...fixed }));
  });

  it("has the envelope and the parties of the contract", () => {
    const flow = schema("flow/flow.schema.json");
    expect(described(envelope)).toEqual({
      properties: keys(flow.properties.envelope.properties),
      required: [...flow.properties.envelope.required].sort(),
    });
    expect(described(expectedParty)).toEqual({
      properties: keys(flow.$defs.expectedParty.properties),
      required: [...flow.$defs.expectedParty.required].sort(),
    });
  });

  it("has the settings the worker reads, as contracts/flow says, and refuses another", () => {
    const readme = readFileSync(contract("flow/README.md"), "utf8");
    const from = readme.indexOf("What it needs that a column does not say is in `settings`");
    const table = readme.slice(from, readme.indexOf("The worker delivers", from));
    expect(from).toBeGreaterThan(0);
    const named = [...table.matchAll(/^\| `([a-zA-Z]+)` \|/gm)].map((m) => m[1]);
    expect(keys(flowSettings.shape)).toEqual(named.sort());
    expect(flowSettings.safeParse({ formats: {} }).success).toBe(false);
  });
});
