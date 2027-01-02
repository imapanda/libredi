import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { Contract } from "./contract-shape.ts";
import {
  envelope,
  erpFormat,
  expectedParty,
  FORMAT_EXAMPLE,
  flowSettings,
  sameSettings,
} from "./flow-settings.ts";

const contract = (path: string) =>
  fileURLToPath(new URL(`../../../../contracts/${path}`, import.meta.url));
/** The lines that say what is wrong with a value. */
const wrong = (shape: z.ZodType, value: unknown) =>
  (shape.safeParse(value).error?.issues ?? []).map(
    (issue) => `${issue.path.join(".")}: ${issue.code}`,
  );

describe("the settings of a flow, as its contracts have them", () => {
  it.each(readdirSync(contract("erp-formats/v1/examples")))("takes the format of %s", (file) => {
    const document = parse(readFileSync(contract(`erp-formats/v1/examples/${file}`), "utf8"));
    expect(erpFormat.parse(document)).toEqual(document);
  });

  it("takes every format of the contract, and that of each reference flow", () => {
    const schemas = readdirSync(contract("erp-formats/v1")).filter((file) =>
      file.endsWith(".schema.json"),
    );
    const names = schemas.flatMap((file) => {
      const { properties } = JSON.parse(readFileSync(contract(`erp-formats/v1/${file}`), "utf8"));
      return properties?.format?.const ?? [];
    });
    expect(names).toContain("einvoice");
    for (const format of names) {
      // Known: what is wrong is what it lacks, not its name.
      expect(wrong(erpFormat, { format }), format).not.toContain("format: invalid_union");
    }
    const einvoice = {
      formatVersion: 1,
      format: "einvoice",
      syntax: "ubl",
      requirements: "france",
      data: {
        operationCategory: "goods",
        units: { CLS: "XPK" },
        parties: [
          {
            gln: "9520000000035",
            name: "SAMPLE SUPPLIER SARL",
            address: { street: "1 RUE FICTIVE", city: "EXEMPLEVILLE", country: "FR" },
            identifiers: [{ scheme: "siren", value: "000000001" }],
          },
        ],
      },
    };
    expect(wrong(erpFormat, einvoice)).toEqual([]);
    // Listed by its name alone, and checked whole.
    expect(wrong(erpFormat, { ...einvoice, syntax: "pdf" })).toEqual(["syntax: custom"]);
    expect(wrong(erpFormat, { ...einvoice, toCome: 1 })).toEqual([": custom"]);
    const [party] = einvoice.data.parties;
    const parties = [{ ...party, gln: "952" }];
    expect(wrong(erpFormat, { ...einvoice, data: { parties } })).toEqual([
      "data.parties.0.gln: custom",
    ]);
    expect(wrong(flowSettings, { format: { ...einvoice, data: { parties } } })).toEqual([
      "format.data.parties.0.gln: custom",
    ]);
    expect(JSON.stringify(z.toJSONSchema(erpFormat))).not.toContain("parties");
  });

  it("refuses, by name, what a format does not have and what it lacks", () => {
    expect(wrong(erpFormat, FORMAT_EXAMPLE)).toEqual([]);
    const [file] = FORMAT_EXAMPLE.files;
    const column = { name: "GTIN", fields: "product.gtin" };
    const records = [{ name: "line", columns: [column, { field: "quantity" }] }];
    expect(wrong(erpFormat, { ...FORMAT_EXAMPLE, files: [{ ...file, records }] })).toEqual([
      "files.0.records.0.columns.0: unrecognized_keys",
      "files.0.records.0.columns.1.name: invalid_type",
    ]);
    // A column of fixed width has the properties of both contracts, and needs its width.
    const fixed = { formatVersion: 1, format: "fixed-width" };
    const line = (columns: object[]) => [{ name: "f", records: [{ name: "line", columns }] }];
    const width = { name: "A", field: "a", width: 3, align: "left", required: true };
    expect(wrong(erpFormat, { ...fixed, files: line([width]) })).toEqual([]);
    expect(wrong(erpFormat, { ...fixed, files: line([{ name: "A", field: "a" }]) })).toEqual([
      "files.0.records.0.columns.0.width: invalid_type",
    ]);
    expect(wrong(erpFormat, { formatVersion: 1, format: "xls" })).toEqual([
      "format: invalid_union",
    ]);
  });

  it("has the envelope and the parties of the contract", () => {
    const party = { id: "9520000000011", qualifier: "14" };
    const unb = { syntax: { identifier: "UNOC", version: 3 }, sender: party, recipient: party };
    expect(wrong(envelope, unb)).toEqual([]);
    expect(wrong(envelope, { ...unb, sender: undefined, receiver: party })).toEqual([
      "sender: invalid_type",
      ": unrecognized_keys",
    ]);
    expect(wrong(envelope, { ...unb, syntax: { identifier: "UNOZ", version: 3 } })).toEqual([
      "syntax.identifier: invalid_value",
    ]);
    expect(wrong(expectedParty, { function: "BY", identifiers: ["9520000000011"] })).toEqual([]);
    expect(wrong(expectedParty, { function: "buyer", identifiers: [] })).toHaveLength(2);
  });

  it.each(readdirSync(contract("overrides/examples")))(
    "takes the partner's rules of %s",
    (file) => {
      const text = readFileSync(contract(`overrides/examples/${file}`), "utf8");
      expect(wrong(flowSettings, { overrides: [parse(text)] })).toEqual([]);
      expect(wrong(flowSettings, { overrides: [{ ...parse(text), partner: "x" }] })).toEqual([
        "overrides.0: unrecognized_keys",
      ]);
    },
  );

  it("names settings the contract has, and lets through one it does not know", () => {
    const readme = readFileSync(contract("flow/README.md"), "utf8");
    const from = readme.indexOf("What it needs that a column does not say is in `settings`");
    expect(from).toBeGreaterThan(0);
    const named = [...readme.slice(from).matchAll(/^\| `([a-zA-Z]+)` \|/gm)].map((m) => m[1]);
    for (const known of Object.keys(flowSettings.shape)) expect(named).toContain(known);
    expect(wrong(flowSettings, { format: FORMAT_EXAMPLE, toCome: {} })).toEqual([]);
    expect(wrong(flowSettings, { format: {} })).toEqual(["format.format: invalid_union"]);
    // Said once to an assistant, and checked by both tools.
    expect(wrong(sameSettings, { format: {} })).toEqual(["format.format: custom"]);
    expect(wrong(sameSettings, { format: FORMAT_EXAMPLE })).toEqual([]);
  });
});

describe("a shape made from a contract", () => {
  const shape = (schema: object, others: object = {}) =>
    new Contract({ "a.json": schema, ...others }).shape("a.json");

  it("follows a definition that holds itself, and one of another file", () => {
    const node = {
      type: "object",
      properties: { name: { $ref: "b.json#/$defs/name" }, in: { $ref: "#/$defs/node" } },
      required: ["name"],
      additionalProperties: false,
    };
    const nested = shape(
      { $ref: "#/$defs/node", $defs: { node } },
      { "b.json": { $defs: { name: { type: "string", pattern: "^[a-z]+$" } } } },
    );
    expect(wrong(nested, { name: "a", in: { name: "b", in: { name: "c" } } })).toEqual([]);
    expect(wrong(nested, { name: "a", in: { name: "B", inner: 1 } })).toEqual([
      "in.name: invalid_format",
      "in: unrecognized_keys",
    ]);
    // An assistant gets it as JSON Schema.
    expect(JSON.stringify(z.toJSONSchema(nested))).toContain('"additionalProperties":false');
  });

  it("is never stricter than the contract for a keyword it does not read", () => {
    const loose = shape({
      type: "object",
      properties: { a: { type: "string", not: { enum: ["x"] } }, b: { toCome: true } },
      dependentRequired: { a: ["b"] },
    });
    expect(wrong(loose, { a: "x", c: 1 })).toEqual([]);
    expect(() => shape({ $ref: "#/$defs/none" })).toThrow(/no contract at #\/\$defs\/none/);
  });

  it("has the kinds and the bounds of a schema", () => {
    for (const [schema, good, bad] of [
      [{ type: "integer", minimum: 1, maximum: 3 }, 2, 4],
      [{ type: "number", maximum: 1.5 }, 1.25, 2],
      [{ type: ["string", "null"], minLength: 1 }, null, ""],
      [{ enum: ["a", 1] }, 1, 2],
      [{ const: 1 }, 1, 2],
      [{ type: "array", items: { type: "boolean" }, minItems: 1 }, [true], []],
      [{ oneOf: [{ type: "string" }, { type: "null" }] }, null, 3],
      [{ type: "object", additionalProperties: { type: "integer" } }, { a: 1 }, { a: "1" }],
      [
        { type: "object", propertyNames: { pattern: "^a" }, additionalProperties: {} },
        { ab: 1 },
        { b: 1 },
      ],
      [
        { type: "object", propertyNames: { enum: ["a", "b"] }, additionalProperties: {} },
        { a: 1 },
        { c: 1 },
      ],
    ] as const) {
      expect(wrong(shape(schema), good), JSON.stringify(schema)).toEqual([]);
      expect(wrong(shape(schema), bad), JSON.stringify(schema)).not.toEqual([]);
    }
  });
});
