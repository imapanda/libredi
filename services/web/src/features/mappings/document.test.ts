import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  changeField,
  changeFixture,
  checkExpression,
  fieldOfOutputPath,
  fieldRows,
  fixtures,
  lineAndColumn,
  mappingData,
  parseMapping,
  serializeMapping,
  validateMapping,
  webAddress,
} from "./document.ts";
import { validatorSource } from "./generate-validator.ts";

// Under jsdom, import.meta.url is not a file URL: vitest runs from the package directory.
const examples = join(process.cwd(), "../../contracts/mapping/examples/");
const example = readFileSync(`${examples}order-to-csv.mapping.yaml`, "utf8");
const SCHEMA_PATH = join(process.cwd(), "../../contracts/mapping/mapping.schema.json");
const OUTPUT_PATH = join(process.cwd(), "src/features/mappings/generated/mapping-validator.js");

const open = (text = example) => {
  const parsed = parseMapping(text);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.document;
};

describe("the validator", () => {
  it("is what generate-validator.ts writes from the schema of today", () => {
    expect(readFileSync(OUTPUT_PATH, "utf8")).toBe(
      validatorSource(readFileSync(SCHEMA_PATH, "utf8")),
    );
  });

  it("compiles no code in the browser", () => {
    expect(readFileSync(OUTPUT_PATH, "utf8")).not.toMatch(/new Function|\beval\(|require\(/);
  });
});

describe("the example of the page", () => {
  it("is the example of the contract, but for the path of its schema", () => {
    const copy = readFileSync(
      join(process.cwd(), "src/features/mappings/example.mapping.yaml"),
      "utf8",
    );
    const strip = (text: string) => text.split("\n").slice(1).join("\n");
    expect(strip(copy)).toBe(strip(example));
  });
});

describe("a mapping file", () => {
  it("is read, and the examples of the contract follow it", () => {
    for (const name of ["order-to-csv.mapping.yaml", "csv-to-order-response.mapping.yaml"]) {
      const data = mappingData(open(readFileSync(`${examples}${name}`, "utf8")));
      expect(validateMapping(data), name).toEqual([]);
    }
  });

  it("that is not YAML says where", () => {
    const parsed = parseMapping("fields:\n  a: [1, 2\n");
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.message).toMatch(/at line \d+, column \d+$/);
  });

  it("that breaks the contract says where and why", () => {
    const data = mappingData(open(example.replace("confidence: high", "confidence: certain")));
    expect(validateMapping(data)).toEqual([
      {
        where: "fields.rows.fields.order_number.confidence",
        message: "must be equal to one of the allowed values",
      },
    ]);
    const typo = mappingData(
      open(example.replace("expression: product.gtin", "value: product.gtin")),
    );
    expect(validateMapping(typo)).toContainEqual({
      where: "fields.rows.fields.gtin",
      message: "must NOT have additional properties (value)",
    });
  });
});

describe("the fields", () => {
  it("are listed in the order of the file, a group before its fields", () => {
    const rows = fieldRows(mappingData(open()));
    expect(rows.slice(0, 3).map((row) => [row.key, row.kind])).toEqual([
      ["rows", "repeat"],
      ["rows.order_number", "leaf"],
      ["rows.order_date", "leaf"],
    ]);
    expect(rows[0]?.forEach).toBe("lines");
    expect(rows.find((row) => row.key === "rows.unit")).toEqual({
      path: ["rows", "unit"],
      key: "rows.unit",
      kind: "leaf",
      expression: "$lookup($lookups.erpUnits, quantity.unit)",
      confidence: "high",
      specRef: {
        source: "Sample ERP import guide, version 4",
        location: "Column UNIT, table of unit codes",
      },
    });
    expect(rows.find((row) => row.key === "rows.order_date")?.note).toMatch(/^The issue date/);
  });

  it("are changed one at a time, keeping the comments and the rest of the file", () => {
    const document = open(`# A comment that stays\n${example}`);
    const changed = changeField(document, ["rows", "unit"], {
      expression: "quantity.unit",
      confidence: "low",
      note: "The ERP takes the code as it is.",
    });
    const text = serializeMapping(changed);
    expect(text.startsWith("# A comment that stays\n")).toBe(true);
    const unit = fieldRows(mappingData(changed)).find((row) => row.key === "rows.unit");
    expect(unit).toMatchObject({
      expression: "quantity.unit",
      confidence: "low",
      note: "The ERP takes the code as it is.",
    });
    // The document it came from is not changed.
    expect(serializeMapping(document)).toContain("$lookup($lookups.erpUnits, quantity.unit)");
    // Every other line is as it was.
    const before = serializeMapping(document).split("\n");
    const after = text.split("\n");
    expect(after.filter((line) => !before.includes(line))).toHaveLength(3);
  });

  it("lose a confidence, a note or a specification set to nothing, never their expression", () => {
    const document = changeField(open(), ["rows", "unit"], {
      confidence: null,
      specRef: { source: "", location: "", url: "" },
      note: "",
      expression: "",
    });
    const unit = fieldRows(mappingData(document)).find((row) => row.key === "rows.unit");
    expect(unit).toEqual({
      path: ["rows", "unit"],
      key: "rows.unit",
      kind: "leaf",
      expression: "",
    });
    expect(validateMapping(mappingData(document))).toContainEqual({
      where: "fields.rows.fields.unit.expression",
      message: "must NOT have fewer than 1 characters",
    });
  });

  it("keep a specification without its document, for the contract to say it is missing", () => {
    const document = changeField(open(), ["rows", "gtin"], {
      specRef: { source: "", location: "Column GTIN" },
    });
    expect(validateMapping(mappingData(document))).toContainEqual({
      where: "fields.rows.fields.gtin.specRef",
      message: "must have required property 'source' (source)",
    });
  });

  it("refuse a field that is not there", () => {
    expect(() => changeField(open(), ["nope"], { expression: "1" })).toThrow("no field nope");
  });
});

describe("the fixtures", () => {
  it("are listed, and their input or expected output replaced", () => {
    const document = open();
    const list = fixtures(mappingData(document));
    expect(list.map((fixture) => fixture.name)).toEqual(["two lines delivered to a depot"]);
    const changed = changeFixture(document, 0, "expected", { rows: [] });
    expect(fixtures(mappingData(changed))[0]?.expected).toEqual({ rows: [] });
    expect(fixtures(mappingData(document))[0]?.expected).not.toEqual({ rows: [] });
  });
});

describe("an expression", () => {
  it("that is valid has no problem", () => {
    expect(checkExpression("$lookup($lookups.erpUnits, quantity.unit)")).toBeNull();
  });

  it("that does not parse says where, as JSONata does", () => {
    expect(checkExpression("x = = 1")).toMatchObject({ code: "INVALID_EXPRESSION", position: 5 });
    expect(checkExpression("$substring(a, 0")).toMatchObject({ code: "INVALID_EXPRESSION" });
  });

  it("that calls a function a mapping may not call is refused, as the translator does", () => {
    expect(checkExpression("$now()")).toMatchObject({ code: "UNAVAILABLE_FUNCTION" });
  });

  it("gives a line and a column from a position", () => {
    expect(lineAndColumn("a\nbc", 3)).toEqual({ line: 2, column: 2 });
    expect(lineAndColumn("abc", 0)).toEqual({ line: 1, column: 1 });
  });
});

describe("an output path", () => {
  it.each([
    ["rows[2].unit", "rows.unit"],
    ["documentNumber", "documentNumber"],
    ['header["odd key"].value', "header.odd key.value"],
    ["", ""],
  ])("%j is given by the field %j", (path, field) => {
    expect(fieldOfOutputPath(path)).toBe(field);
  });
});

describe("the link of a field's specification", () => {
  it("is a web address or nothing: a mapping cannot make the console follow another kind", () => {
    expect(webAddress("https://example.com/spec#ORDERS")).toBe("https://example.com/spec#ORDERS");
    expect(webAddress("http://example.com/spec")).toBe("http://example.com/spec");
    for (const unsafe of [
      "javascript:alert(1)",
      " JavaScript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox",
      "file:///etc/passwd",
      "/relative/spec",
      "not a url",
      "",
    ]) {
      expect(webAddress(unsafe), unsafe).toBeUndefined();
    }
    expect(webAddress(undefined)).toBeUndefined();
  });

  it("is left out of the rows of a field whose specification names another kind", () => {
    const rows = fieldRows({
      fields: {
        gtin: {
          expression: "gtin",
          specRef: { source: "Guide", url: "javascript:alert(document.domain)" },
        },
      },
    });
    expect(rows[0]?.specRef).toEqual({ source: "Guide" });
  });
});
