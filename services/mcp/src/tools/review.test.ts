import { describe, expect, it } from "vitest";
import { draftProblems, fieldsOf } from "./review.ts";

const specRef = { source: "Retail guide v2", location: "page 3, BGM" };
const sure = { confidence: "high", specRef };
const mapping = (fields: object) => ({ formatVersion: 1, fields });

describe("a mapping an assistant drafts (ADR 8)", () => {
  it("says of each field that reads the input how sure it is, and where the specification says it", () => {
    const draft = mapping({
      documentType: { expression: '"order"' },
      schemaVersion: { expression: " 1 " },
      documentNumber: { expression: "BGM.e2" },
      issueDate: { expression: "DTM.e1", confidence: "high" },
      buyer: { expression: "NAD.e2", confidence: "medium", specRef: { source: "Retail guide v2" } },
      lines: {
        forEach: "SG25",
        ...sure,
        fields: { number: { expression: "LIN.e1", ...sure }, price: { expression: "PRI.e1" } },
      },
    });
    expect(draftProblems(draft, [])).toEqual([
      "documentNumber: no confidence (high, medium or low)",
      expect.stringMatching(/^issueDate: no specRef/),
      expect.stringMatching(/^buyer: no specRef/),
      "lines.price: no confidence (high, medium or low)",
    ]);
  });

  it("asks nothing of a field left as the newest version has it", () => {
    const person = mapping({ number: { expression: "BGM.e2" }, date: { expression: "DTM.e1" } });
    const draft = mapping({ number: { expression: "BGM.e2" }, date: { expression: "DTM.e2" } });
    expect(draftProblems(draft, [person])).toEqual(["date: no confidence (high, medium or low)"]);
  });

  it("leaves a field of low confidence to a person, even one left out of the version in between", () => {
    const low = mapping({ price: { expression: "PRI.e1", confidence: "low", specRef } });
    const raised = mapping({ price: { expression: "PRI.e2", ...sure } });
    const without = mapping({ number: { expression: '"1"' } });
    const removed = mapping({ price: { expression: "PRI.e1", specRef } });
    for (const [draft, versions] of [
      [raised, [low]],
      [raised, [without, low]],
      [removed, [low]],
    ] as const) {
      expect(draftProblems(draft, versions)).toEqual([expect.stringMatching(/only a person/)]);
    }
    // Nor left out, nor under another name: it would stop no promotion, and nobody would know.
    const renamed = mapping({ unitPrice: { expression: "PRI.e1", ...sure } });
    for (const draft of [without, renamed]) {
      expect(draftProblems(draft, [low])).toEqual([
        expect.stringMatching(/^price: its confidence is low, and the draft leaves it out/),
      ]);
    }
    // Still low: a better expression is welcome. Raised by a person since: it is theirs.
    const better = mapping({ price: { expression: "PRI.e2", confidence: "low", specRef } });
    expect(draftProblems(better, [low])).toEqual([]);
    expect(draftProblems(raised, [raised, low])).toEqual([]);
  });

  it("lists the fields of groups by path, and survives a document that is not one", () => {
    const nested = mapping({ a: { fields: { b: { fields: { c: { expression: "x" } } } } } });
    expect([...fieldsOf(nested).keys()]).toEqual(["a", "a.b", "a.b.c"]);
    for (const odd of [{}, { fields: 3 }, { fields: { a: null, b: [] } }]) {
      expect(draftProblems(odd, [odd])).toEqual([]);
    }
  });
});
