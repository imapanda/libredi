import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { loadJson } from "./load.ts";

const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);

const envelope = ajv.compile(loadJson("jobs/job-envelope.schema.json") as Record<string, unknown>);
const payload = ajv.compile(
  loadJson("jobs/transport-deliver.schema.json") as Record<string, unknown>,
);
const example = loadJson("jobs/examples/transport-deliver.json") as {
  payload: Record<string, unknown>;
};

describe("contracts/jobs/transport-deliver.schema.json", () => {
  it("accepts the documented example, in a valid envelope", () => {
    expect(envelope(example), JSON.stringify(envelope.errors)).toBe(true);
    expect(payload(example.payload), JSON.stringify(payload.errors)).toBe(true);
  });

  it.each(["deliveryId", "endpoint", "fileName", "archiveSha256"])(
    "rejects a payload without %s",
    (field) => {
      const { [field]: _removed, ...rest } = example.payload;
      expect(payload(rest)).toBe(false);
    },
  );

  it.each([
    ["a file name with a directory", { fileName: "../orders.edi" }],
    ["a file name with a backslash", { fileName: "a\\b.edi" }],
    ["a file name with a control character", { fileName: "a\nb.edi" }],
    ["the file name ..", { fileName: ".." }],
    ["an upper-case reference", { archiveSha256: "A".repeat(64) }],
    ["a short reference", { archiveSha256: "0".repeat(63) }],
    ["an endpoint with a space", { endpoint: "acme sftp" }],
    ["a delivery id that is not a UUID", { deliveryId: "d1" }],
  ])("rejects %s", (_label, override) => {
    expect(payload({ ...example.payload, ...override })).toBe(false);
  });
});
