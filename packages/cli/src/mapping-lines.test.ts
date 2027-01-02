import { describe, expect, it } from "vitest";
import { linesOf, pointer } from "./mapping-lines.ts";

const FILE = `formatVersion: 1
fields:
  documentNumber:
    expression: BGM.e2
  parties:
    fields:
      buyer: { fields: { gln: { expression: "SG2.NAD.e2.c1" } } }
  lines:
    forEach: SG25
    fields:
      date:
        expression: >-
          ($d := DTM.e1.c2;
          $d)
      references:
        forEach: RFF
        confidence: low
        fields: { value: { expression: e1.c2 } }
      totals:
        expression: '{"net": 1, "list": [1]}'
`;

describe("linesOf", () => {
  const line = linesOf(FILE);

  it("gives the line of the expression of a field, at every depth, whatever its item", () => {
    expect(line("documentNumber")).toBe(4);
    expect(line("parties.buyer.gln")).toBe(7);
    expect(line("lines[12].date")).toBe(12);
    expect(line("lines[0].references[3].value")).toBe(18);
  });

  it("gives the line of the forEach of a list", () => {
    expect(line("lines")).toBe(9);
    expect(line("lines[2].references")).toBe(16);
  });

  it("gives the line of the expression for a value inside what it gives", () => {
    expect(line("lines[0].totals.list[0]")).toBe(20);
  });

  it("gives nothing for a field that the file has not, nor for a text that is not a mapping", () => {
    expect(line("other")).toBeUndefined();
    expect(line("")).toBeUndefined();
    for (const text of ["", "- a", "fields: 3", "fields: { a: 1 }", "[", "a: 1\n---\nb: 2"]) {
      expect(linesOf(text)("a"), text).toBeUndefined();
    }
  });
});

describe("pointer", () => {
  const at = (expression: string, position: number | null) =>
    pointer({ code: "EXPRESSION_FAILED", message: "", field: "a", expression, position });

  it("puts a caret under the last character of the token at fault", () => {
    expect(at("$number(LIN.e1)", 8)).toEqual(["$number(LIN.e1)", "       ^"]);
    expect(at("$number(LIN.e1)", null)).toEqual(["$number(LIN.e1)"]);
    expect(pointer({ code: "TIMEOUT", message: "", field: null, position: null })).toEqual([]);
  });

  it("writes an expression of several lines on one, the caret where it was", () => {
    const [text, caret] = at("($d := x;\n $number($d))", 19);
    expect(text).toBe("($d := x;  $number($d))");
    expect(text?.[(caret ?? "").length - 1]).toBe("(");
  });

  it("shows the part of a long expression around the place", () => {
    const long = `${"a & ".repeat(100)}$number(x)${" & b".repeat(100)}`;
    const [text = "", caret = ""] = at(long, 408);
    expect(text.length).toBeLessThanOrEqual(96);
    expect(text).toMatch(/^\.\.\..*\$number\(x\).*\.\.\.$/);
    expect(text.slice(0, caret.length)).toMatch(/\$number\($/);
  });
});
