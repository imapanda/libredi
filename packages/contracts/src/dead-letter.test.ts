import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { loadJson } from "./load.ts";

const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);

const letter = ajv.compile(loadJson("jobs/dead-letter.schema.json") as Record<string, unknown>);
// A letter of connectors_deliver_dlq written by the Go connectors, read on the Compose stack of #325.
const example = loadJson("jobs/examples/dead-letter.json") as Record<string, unknown>;

describe("contracts/jobs/dead-letter.schema.json", () => {
  it("accepts the documented example, written by the Go connectors", () => {
    expect(letter(example), JSON.stringify(letter.errors)).toBe(true);
  });

  it("accepts a job that was not valid, kept as it was", () => {
    expect(letter({ ...example, message: { type: "message.parse", version: 1 } })).toBe(true);
    expect(letter({ ...example, message: "not even an object" })).toBe(true);
  });

  it.each([
    ["an id as a number, which loses digits past 2^53", { id: 3 }],
    ["an id that is not a msg_id", { id: "03" }],
    ["an empty reason", { reason: "" }],
    ["attempts that are not a count", { attempts: -1 }],
    ["a field more", { queue: "connectors_deliver" }],
  ])("rejects %s", (_name, change) => {
    expect(letter({ ...example, ...change })).toBe(false);
  });

  it.each(["id", "message", "reason", "attempts"])("rejects a letter without %s", (field) => {
    const { [field]: _removed, ...rest } = example;
    expect(letter(rest)).toBe(false);
  });
});
