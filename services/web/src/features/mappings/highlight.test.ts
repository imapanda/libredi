import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { highlight } from "./highlight.ts";

describe("highlight", () => {
  it("tells each part of an expression apart", () => {
    expect(highlight('$lookup($lookups.units, unit) & " kg" /* why */ and 2.5')).toEqual([
      { kind: "function", text: "$lookup" },
      { kind: "operator", text: "(" },
      { kind: "variable", text: "$lookups" },
      { kind: "operator", text: "." },
      { kind: "name", text: "units" },
      { kind: "operator", text: "," },
      { kind: "text", text: " " },
      { kind: "name", text: "unit" },
      { kind: "operator", text: ")" },
      { kind: "text", text: " " },
      { kind: "operator", text: "&" },
      { kind: "text", text: " " },
      { kind: "string", text: '" kg"' },
      { kind: "text", text: " " },
      { kind: "comment", text: "/* why */" },
      { kind: "text", text: " " },
      { kind: "keyword", text: "and" },
      { kind: "text", text: " " },
      { kind: "number", text: "2.5" },
    ]);
  });

  it("keeps an escaped quote inside its string, and a string never closed to the end", () => {
    expect(highlight('"a\\"b" x')[0]).toEqual({ kind: "string", text: '"a\\"b"' });
    expect(highlight("'open")).toEqual([{ kind: "string", text: "'open" }]);
    expect(highlight("/* open")).toEqual([{ kind: "comment", text: "/* open" }]);
  });

  it("gives back every character, whatever is typed", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 200 }), (source) => {
        expect(
          highlight(source)
            .map((token) => token.text)
            .join(""),
        ).toBe(source);
      }),
    );
  });
});
