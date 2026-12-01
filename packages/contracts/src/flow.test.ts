import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { edit } from "./edit.ts";
import { loadJson } from "./load.ts";

/** contracts/flow: the reference flows of examples/flows are its examples. */

const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);
const validate = ajv.compile(loadJson("flow/flow.schema.json") as Record<string, unknown>);

const flows = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));
const names = readdirSync(flows, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);
const flow = (name: string) =>
  parse(readFileSync(`${flows}${name}/flow.yaml`, "utf8")) as Record<string, unknown>;

describe("contracts/flow/flow.schema.json", () => {
  it("has the reference flows as examples", () => {
    expect(names.length).toBeGreaterThanOrEqual(3);
  });

  it.each(names)("accepts %s", (name) => {
    expect(validate(flow(name)), JSON.stringify(validate.errors)).toBe(true);
  });

  it.each([
    ["no mapping", "mappings", []],
    ["a mapping that is not a path", "mappings", [3]],
    ["another format version", "formatVersion", 2],
    ["a syntax identifier that is not one", "envelope.syntax.identifier", "UNOZ"],
    ["syntax version 2", "envelope.syntax.version", 2],
    ["a sender without id", "envelope.sender", { qualifier: "14" }],
    ["a line break that is not one", "envelope.lineBreak", "cr"],
    ["a fixture without what it expects", "fixtures", [{ name: "x", input: "a.edi" }]],
    [
      "a date of preparation with seconds",
      "fixtures",
      [{ name: "x", input: { "a.csv": "a" }, expected: "b", preparedAt: "2030-10-15T08:30:00" }],
    ],
    ["a setting it does not know", "partner", "x"],
  ])("refuses %s", (_label, path, value) => {
    expect(validate(edit(flow("csv-to-ordrsp"), path, value))).toBe(false);
  });
});
