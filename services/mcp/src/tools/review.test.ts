import { describe, expect, it } from "vitest";
import {
  doubtsCopied,
  doubtsLost,
  draftProblems,
  fieldsOf,
  type Step,
  tableChanges,
} from "./review.ts";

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

  it("asks of a changed table what it asks of a changed expression", () => {
    const withTables = (units: object, field: object = {}) => ({
      ...mapping({ unit: { expression: "$lookup($lookups.units, QTY.e1)", ...field } }),
      lookups: { units, countries: { FR: "FRA" } },
    });
    const person = withTables({ PCE: "EA", KGM: "KG" });
    // The same codes in another order are the same table.
    expect(draftProblems(withTables({ KGM: "KG", PCE: "EA" }), [person])).toEqual([]);
    const boxes = { PCE: "BX", KGM: "KG" };
    expect(draftProblems(withTables(boxes), [person])).toEqual([
      "unit: no confidence (high, medium or low)",
    ]);
    expect(draftProblems(withTables(boxes, sure), [person])).toEqual([]);
    expect(tableChanges(person, withTables({ ...boxes, LTR: "L" }))).toEqual([
      'units: "LTR" gave nothing, and gives "L"',
      'units: "PCE" gave "EA", and gives "BX"',
    ]);
    // Another table is no concern of this field; one it does not name is.
    const other = { ...person, lookups: { ...person.lookups, countries: { FR: "XX" } } };
    expect(draftProblems(other, [person])).toEqual([]);
    const any = { ...mapping({ unit: { expression: '$lookup($lookups, "units")' } }) };
    expect(
      draftProblems({ ...any, lookups: other.lookups }, [{ ...any, lookups: person.lookups }]),
    ).toHaveLength(1);
    const many = Object.fromEntries(Array.from({ length: 80 }, (_, n) => [`C${n}`, "x"]));
    expect(tableChanges(mapping({}), { lookups: { many } }).at(-1)).toBe("and 30 more");
  });

  it("lists the fields of groups by path, and survives a document that is not one", () => {
    const nested = mapping({ a: { fields: { b: { fields: { c: { expression: "x" } } } } } });
    expect([...fieldsOf(nested).keys()]).toEqual(["a", "a.b", "a.b.c"]);
    for (const odd of [{}, { fields: 3 }, { fields: { a: null, b: [] } }]) {
      expect(draftProblems(odd, [odd])).toEqual([]);
    }
  });
});

describe("the doubts of a flow", () => {
  const doubt = { expression: "PRI.e1", confidence: "low", specRef };
  const step = (mappingId: string, version: number, price: object, status = "draft"): Step => ({
    mappingId,
    version,
    status,
    document: mapping({ number: { expression: "BGM.e2", ...sure }, price }),
  });
  const low = step("1", 2, doubt);
  const raised = { ...doubt, confidence: "high" };

  it("stay when it runs another mapping, or goes back to a version that had none", () => {
    const other: Step = { ...low, mappingId: "2", document: mapping({}) };
    for (const wanted of [[step("2", 1, raised)], [step("1", 1, raised)], [other], []]) {
      expect(doubtsLost([low], wanted)).toEqual([
        expect.stringMatching(/^price: its confidence is low in version 2 of mapping 1, which the/),
      ]);
    }
    expect(doubtsLost([low], [step("2", 1, doubt)])).toEqual([]);
    expect(doubtsLost([low], [step("9", 1, raised), low])).toEqual([]);
    expect(doubtsLost([step("1", 2, raised)], [step("2", 1, raised)])).toEqual([]);
  });

  it("are a person's to remove: in a later version, or in one a person promoted", () => {
    expect(doubtsLost([low], [step("1", 3, raised)])).toEqual([]);
    expect(doubtsLost([low], [step("1", 1, raised, "promoted")])).toEqual([]);
    expect(doubtsLost([low], [step("2", 1, raised, "promoted")])).toEqual([]);
    // One of the two was reviewed: nobody says which of them writes the field.
    expect(
      doubtsLost([low], [step("2", 1, raised, "promoted"), step("3", 1, raised)]),
    ).toHaveLength(1);
  });

  it("are not left behind in a new flow for the same partner", () => {
    expect(doubtsCopied([low], [step("2", 1, raised)])).toEqual([
      expect.stringMatching(/^price: .* which another flow of this partner runs$/),
    ]);
    const read = { ...raised, expression: "PRI.e2" };
    for (const wanted of [
      step("2", 1, doubt),
      step("2", 1, read),
      step("1", 3, raised),
      step("2", 1, raised, "promoted"),
    ]) {
      expect(doubtsCopied([low], [wanted])).toEqual([]);
    }
  });
});
