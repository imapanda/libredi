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

describe("contracts/jobs/transport-result.schema.json", () => {
  it("accepts the documented example, in a valid envelope", () => {
    expect(envelope(example), JSON.stringify(envelope.errors)).toBe(true);
    expect(payload(example.payload), JSON.stringify(payload.errors)).toBe(true);
  });

  it("accepts a delivery that succeeded, without an error", () => {
    const { error: _error, ...rest } = example.payload;
    expect(payload({ ...rest, outcome: "delivered", attempt: 1 })).toBe(true);
  });

  it("accepts a delivery to the shadow folder, which is no failure (#806)", () => {
    const { error: _error, ...rest } = example.payload;
    expect(payload({ ...rest, outcome: "delivered", attempt: 1, shadow: true })).toBe(true);
    expect(payload({ ...rest, outcome: "delivered", attempt: 1, shadow: false })).toBe(false);
  });

  it.each(["deliveryId", "archiveSha256", "outcome", "at", "attempt"])(
    "rejects a payload without %s",
    (field) => {
      const { [field]: _removed, ...rest } = example.payload;
      expect(payload(rest)).toBe(false);
    },
  );

  it.each([
    ["a failure without its error", { error: undefined }],
    ["a success with an error", { outcome: "delivered" }],
    ["a failure in the shadow folder", { shadow: true }],
    ["an outcome that is not one", { outcome: "sent" }],
    ["an attempt of 0", { attempt: 0 }],
    ["a time that is not a date-time", { at: "yesterday" }],
    ["an error code in lower case", { error: { code: "auth", message: "refused" } }],
    ["an upper-case file reference", { archiveSha256: "A".repeat(64) }],
  ])("rejects %s", (_label, override) => {
    const changed = { ...example.payload, ...override } as Record<string, unknown>;
    for (const [key, value] of Object.entries(changed))
      if (value === undefined) delete changed[key];
    expect(payload(changed)).toBe(false);
  });
});
