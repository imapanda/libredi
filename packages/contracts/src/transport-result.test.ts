import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { loadJson } from "./load.ts";

const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);

const envelope = ajv.compile(loadJson("jobs/job-envelope.schema.json") as Record<string, unknown>);
const payload = ajv.compile(
  loadJson("jobs/transport-result.schema.json") as Record<string, unknown>,
);
const example = loadJson("jobs/examples/transport-result.json") as {
  payload: Record<string, unknown>;
};
const delivered = { ...example.payload, outcome: "delivered" } as Record<string, unknown>;
delete delivered["error"];

describe("contracts/jobs/transport-result.schema.json", () => {
  it("accepts the documented failure, in a valid envelope", () => {
    expect(envelope(example), JSON.stringify(envelope.errors)).toBe(true);
    expect(payload(example.payload), JSON.stringify(payload.errors)).toBe(true);
  });

  it("accepts a delivery without an error", () => {
    expect(payload(delivered), JSON.stringify(payload.errors)).toBe(true);
  });

  it.each(["messageId", "deliveryId", "outcome", "at", "attempt"])(
    "rejects a payload without %s",
    (field) => {
      const { [field]: _removed, ...rest } = delivered;
      expect(payload(rest)).toBe(false);
    },
  );

  it.each([
    ["a failure without an error", { ...example.payload, error: undefined }],
    ["a delivery with an error", { ...example.payload, outcome: "delivered" }],
    ["an unknown outcome", { ...delivered, outcome: "sent" }],
    ["an unknown error code", { ...example.payload, error: { code: "boom", message: "x" } }],
    ["an attempt of 0", { ...delivered, attempt: 0 }],
    ["an extra property", { ...delivered, file: "UNH+1" }],
  ])("rejects %s", (_label, value) => {
    expect(payload(JSON.parse(JSON.stringify(value)))).toBe(false);
  });
});
