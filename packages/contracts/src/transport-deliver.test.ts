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

  it.each(["endpoint", "fileName", "archiveSha256"])("rejects a payload without %s", (field) => {
    const { [field]: _removed, ...rest } = example.payload;
    expect(payload(rest)).toBe(false);
  });

  it.each([
    ["a file name with a directory", { fileName: "../orders.edi" }],
    ["a file name with a backslash", { fileName: "a\\b.edi" }],
    ["a file name with a control character", { fileName: "a\nb.edi" }],
    ["the file name ..", { fileName: ".." }],
    ["an upper-case reference", { archiveSha256: "A".repeat(64) }],
    ["a short reference", { archiveSha256: "0".repeat(63) }],
    ["an endpoint with a space", { endpoint: "acme sftp" }],
  ])("rejects %s", (_label, override) => {
    expect(payload({ ...example.payload, ...override })).toBe(false);
  });

  // #472: names partners' systems keep as they are; the same cases as the connectors' Go checks
  // (services/connectors/internal/service/names_test.go), but the length in bytes, which a schema
  // cannot count.
  it.each([
    ["orders-000123.edi", true],
    ["ORDERS 2026-12-12.csv", true],
    ["[Libredi] Production - certificate expiring.txt", true],
    ["commande-été.csv", true],
    ["console.txt", true],
    ["COM10.txt", true],
    ["a".repeat(200), true],
    ["con.d.txt", false],
    ["orders.edi:stream", false],
    ["what?.edi", false],
    ["a*b.edi", false],
    ['a"b.edi', false],
    ["a<b>.edi", false],
    ["a|b.edi", false],
    ["a\u0085b.edi", false],
    ["a\u202egnp.exe", false],
    ["a\u200bb.edi", false],
    ["a\u2066b.edi", false],
    ["a\ufeffb.edi", false],
    [" orders.edi", false],
    ["orders.edi ", false],
    ["orders.", false],
    [".hidden", false],
    ["CON", false],
    ["nul.txt", false],
    ["Lpt1.csv", false],
    ["com9", false],
    ["COM\u00b9.txt", false],
    ["lpt\u00b3", false],
    ["CONIN$", false],
    ["conout$.log", false],
    ["CON .txt", false],
    ["COM\u00b9a.txt", true],
    ["a".repeat(201), false], // the producers and the connectors also count 200 bytes
  ])("takes the file name %j: %s", (fileName, ok) => {
    expect(payload({ ...example.payload, fileName })).toBe(ok);
  });

  it.each([
    ["application/edifact", true],
    ["text/csv; charset=utf-8", true],
    ['text/plain;charset="utf-8"', true],
    ["application/vnd.libredi+json", true],
    ["csv", false],
    ["text/csv; charset", false],
    ["text/csv\r\nX-Injected: 1", false],
    [`text/${"a".repeat(260)}`, false],
    ["text /csv", false],
    ['text/plain; name="r\u00e9sum\u00e9"', false],
    ['text/plain; name="a\u2028b"', false],
  ])("takes the content type %j: %s", (contentType, ok) => {
    expect(payload({ ...example.payload, contentType })).toBe(ok);
  });

  it.each([
    ["[Libredi] Production: certificate expiring", true],
    ["a".repeat(255), true],
    ["a".repeat(256), false],
    ["two\nlines", false],
    ["a\u2028b", false],
    ["", false],
  ])("takes the subject %j: %s", (subject, ok) => {
    expect(payload({ ...example.payload, subject })).toBe(ok);
  });

  it("refuses a field the contract does not name, such as a misspelt one", () => {
    expect(payload({ ...example.payload, filename: "orders.edi" })).toBe(false);
  });
});
