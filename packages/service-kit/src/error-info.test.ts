import { describe, expect, it } from "vitest";
import { describeError, errorSummary, isLoggableToken } from "./error-info.ts";

describe("describeError", () => {
  it("names the class of an error, with its code and its position when it has them", () => {
    expect(describeError(new RangeError("x"))).toEqual({ name: "RangeError" });
    expect(describeError(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toEqual({
      name: "Error",
      code: "ECONNREFUSED",
    });
    expect(describeError(Object.assign(new Error("x"), { code: "TIMEOUT", position: 7 }))).toEqual({
      name: "Error",
      code: "TIMEOUT",
      position: 7,
    });
  });

  it("takes a code only if it is a short token, a position only if it is a whole number", () => {
    const long = Object.assign(new Error("x"), { code: "a".repeat(65) });
    const spaced = Object.assign(new Error("x"), { code: "price 12.50" });
    const numeric = Object.assign(new Error("x"), { code: 404, position: 1.5 });
    expect(describeError(long)).toEqual({ name: "Error" });
    expect(describeError(spaced)).toEqual({ name: "Error" });
    expect(describeError(numeric)).toEqual({ name: "Error" });
  });

  it("takes no code or name that looks like a value of a document: a GLN, a price (#400)", () => {
    for (const code of ["5412345000013", "GLN5412345000013", "12.50", "PRICE_12,50", "1.5"]) {
      const quoting = Object.assign(new Error("x"), { code });
      expect(describeError(quoting), code).toEqual({ name: "Error" });
      expect(isLoggableToken(code), code).toBe(false);
    }
    const named = Object.assign(new Error("x"), { name: "Order4012345678901" });
    expect(describeError(named)).toEqual({ name: "Error" });
    // What codes are: a SQLSTATE, an errno, a code of the engine.
    for (const code of ["23505", "22P02", "ECONNREFUSED", "MAPPING_FAILED", "D1011", "ERR_HTTP2"]) {
      expect(isLoggableToken(code), code).toBe(true);
    }
  });

  it("does not repeat a name that is not a token, which a subclass can set to anything", () => {
    const named = Object.assign(new Error("x"), { name: "failed on 'ACME GmbH'" });
    expect(describeError(named)).toEqual({ name: "Error" });
  });

  it("says nothing of a value that is not an error, and nothing of an object that only looks like one", () => {
    expect(describeError("a string")).toEqual({ name: "non-error" });
    expect(describeError(undefined)).toEqual({ name: "non-error" });
    // What JSONata throws: a plain object with a code and a position, whose text is of the document.
    expect(describeError({ code: "D3110", position: 14, message: "Given 'ACME'" })).toEqual({
      name: "non-error",
      code: "D3110",
      position: 14,
    });
  });
});

describe("errorSummary", () => {
  it("is the name, and the code when there is one", () => {
    expect(errorSummary(new TypeError("secret"))).toBe("TypeError");
    expect(errorSummary(Object.assign(new Error("secret"), { code: "TIMEOUT" }))).toBe(
      "Error TIMEOUT",
    );
    expect(errorSummary("secret")).toBe("non-error");
  });
});
