import { describe, expect, it } from "vitest";
import { canonicalJson, documentSha256 } from "./digest.ts";

describe("the SHA-256 of a mapping document", () => {
  it("does not depend on the order of the fields, and depends on everything else", () => {
    const document = { name: "orders", fields: { b: [1, { d: null, c: "x" }], a: true } };
    const moved = { fields: { a: true, b: [1, { c: "x", d: null }] }, name: "orders" };
    expect(canonicalJson(document)).toBe(
      '{"fields":{"a":true,"b":[1,{"c":"x","d":null}]},"name":"orders"}',
    );
    expect(documentSha256(moved)).toBe(documentSha256(document));
    expect(documentSha256({ ...document, name: "Orders" })).not.toBe(documentSha256(document));
    // An undefined field is no field, as in the JSON that is sent.
    expect(documentSha256({ ...document, note: undefined })).toBe(documentSha256(document));
  });
});
