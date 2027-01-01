import { describe, expect, it } from "vitest";
import { FormatError } from "./errors.ts";
import { loadFormat, readFiles } from "./formats.ts";

const LONG = 100_000;
const name = "N".repeat(LONG);
const message = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FormatError);
    return (error as FormatError).message;
  }
  throw new Error("nothing was refused");
};

describe("the message of a FormatError", () => {
  it.each([
    ["an attribute", "xml", `<D a="1" ${name}="1"/>`],
    ["an element", "xml", `<D><${name}/></D>`],
    ["a namespace", "xml", `<D a="1"><b xmlns="urn:${name}"/></D>`],
    ["an element that is not closed", "xml", `<D a="1"><${name}>`],
    ["an encoding", "xml", `<?xml version="1.0" encoding="${name}"?><D a="1"/>`],
    ["a version", "xml", `<?xml version="${name}"?><D a="1"/>`],
    ["a hundred levels of long names", "xml", `<D>${`<${name.slice(0, 500)}>`.repeat(200)}`],
    ["a property", "json", `{"a":"1","${name}":1}`],
    ["a property that comes twice", "json", `{"${name}":1,"${name}":1}`],
    ["a number", "json", `{"n":${"1".repeat(LONG)}e999999}`],
  ])("stays short, whatever the length of %s in the file", (_what, format, content) => {
    const described = loadFormat({
      formatVersion: 1,
      format,
      ...(format === "xml" ? { root: "D" } : {}),
      fields: [
        { path: format === "xml" ? "@a" : "a", field: "a" },
        { path: "n", field: "n", type: "decimal" },
      ],
    });
    const said = message(() =>
      readFiles(described, { "orders.dat": new TextEncoder().encode(content) }),
    );
    expect(said).toMatch(/^file orders\.dat, line 1, character \d+, byte \d+/);
    expect(said.length).toBeLessThan(1700);
  });

  it("cuts no character in two, which a database would refuse", () => {
    for (let before = 50; before < 62; before++) {
      const error = new FormatError(`${"r".repeat(before + 940)}${"📦".repeat(30)}`, {
        file: `${"f".repeat(before + 140)}${"📦".repeat(30)}`,
        node: `${"n".repeat(before + 340)}${"📦".repeat(30)}`,
      });
      expect(error.message.isWellFormed()).toBe(true);
      expect(error.reason.isWellFormed()).toBe(true);
    }
  });

  it("is as written when it is short", () => {
    const error = new FormatError("is not a date", { file: "orders.csv", line: 2, column: "DATE" });
    expect(error.message).toBe("file orders.csv, line 2, column DATE: is not a date");
    expect(error.reason).toBe("is not a date");
  });
});
