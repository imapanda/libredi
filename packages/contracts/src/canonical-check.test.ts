import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { CANONICAL_DOCUMENTS, loadCanonicalExample } from "./canonical.ts";
import {
  CanonicalChecker,
  canonicalProblemText,
  canonicalSide,
  chainProblem,
  outputProblem,
  withCanonicalType,
} from "./canonical-check.ts";
import { canonicalSchemas } from "./generated/canonical-schemas.ts";
import * as generated from "./generated/canonical-validators.ts";

type Json = Record<string, unknown>;

const invoice = loadCanonicalExample("invoice");
const despatch = loadCanonicalExample("despatch-advice");
const lines = invoice["lines"] as Json[];
const withLine = (change: Json): Json => ({
  ...invoice,
  lines: [lines[0], { ...lines[1], ...change }],
});
const without = (document: Json, name: string): Json => {
  const { [name]: _, ...rest } = document;
  return rest;
};
const mapping = (direction: string, documentType = "invoice", schemaVersion = 1) => ({
  flow: { direction, canonical: { documentType, schemaVersion } },
});

describe("the check of a canonical document (#638)", () => {
  const checker = new CanonicalChecker();
  const check = (document: unknown) => checker.check("invoice", 1, document);

  it.each(CANONICAL_DOCUMENTS)("accepts the example of $type", ({ type, file }) => {
    expect(checker.check(type, 1, loadCanonicalExample(file))).toBeNull();
  });

  it.each<[string, Json, string, string, RegExp]>([
    [
      "no VAT per rate",
      without(invoice, "taxSubtotals"),
      "taxSubtotals",
      "required",
      /^it is missing, and a canonical invoice needs it$/,
    ],
    [
      "a line without its unit price",
      { ...invoice, lines: [lines[0], without(lines[1] as Json, "unitPrice")] },
      "lines[1].unitPrice",
      "required",
      /^it is missing/,
    ],
    [
      "a date in another layout",
      { ...invoice, issueDate: "25/10/2030" },
      "issueDate",
      "anyOf",
      /^it is "25\/10\/2030", and must be a date written YYYY-MM-DD, or a date and a time/,
    ],
    [
      "a day that does not exist",
      { ...invoice, deliveryDate: "2030-02-30" },
      "deliveryDate",
      "format",
      /^it is "2030-02-30", and must be a date written YYYY-MM-DD$/,
    ],
    [
      "a number where a decimal is text",
      withLine({ lineAmount: 12.5 }),
      "lines[1].lineAmount",
      "type",
      /^it is 12.5, and must be text/,
    ],
    [
      "a decimal comma",
      withLine({ lineAmount: "12,50" }),
      "lines[1].lineAmount",
      "pattern",
      /^it is "12,50", and must match .* \(decimal\)$/,
    ],
    [
      "a misspelled property",
      withLine({ unitprice: "1" }),
      "lines[1].unitprice",
      "additionalProperties",
      /^it is not a property/,
    ],
    [
      "another document",
      { ...invoice, documentType: "order" },
      "documentType",
      "const",
      /^it is "order", and must be "invoice"$/,
    ],
    [
      "an unknown kind",
      { ...invoice, invoiceKind: "proforma" },
      "invoiceKind",
      "enum",
      /^it is "proforma", and must be one of "invoice", "creditNote"$/,
    ],
    ["no line", { ...invoice, lines: [] }, "lines", "minItems", /^it is empty$/],
    [
      "a line number from 0",
      withLine({ lineNumber: 0 }),
      "lines[1].lineNumber",
      "minimum",
      /^it is 0, and must be >= 1$/,
    ],
    [
      "a number too long",
      { ...invoice, documentNumber: "9".repeat(71) },
      "documentNumber",
      "maxLength",
      /^it has 71 characters, and may have at most 70$/,
    ],
  ])("says where and why: %s", (_, document, path, rule, message) => {
    const problem = check(document);
    expect(problem).toMatchObject({
      schema: "contracts/canonical/v1/invoice.schema.json",
      path,
      rule,
    });
    expect(problem?.message).toMatch(message);
    expect(canonicalProblemText(problem as NonNullable<typeof problem>)).toBe(
      `${problem?.message} (contracts/canonical/v1/invoice.schema.json, rule ${rule})`,
    );
  });

  const change = loadCanonicalExample("order-change");
  const received = loadCanonicalExample("receiving-advice");
  const [changed] = change["lines"] as Json[];
  it.each<[string, string, Json, string, string, RegExp]>([
    [
      "a change that names no order",
      "orderChange",
      { ...change, references: [{ type: "contract", value: "C-1" }] },
      "references",
      "contains",
      /^it has no entry of the kind it needs$/,
    ],
    [
      "lines in a cancellation",
      "orderChange",
      { ...change, changeKind: "cancellation" },
      "lines",
      "false schema",
      /^it is not expected in this canonical orderChange$/,
    ],
    [
      "a changed line that does not say what happens to it",
      "orderChange",
      { ...change, changeKind: "change", lines: [without(changed as Json, "action")] },
      "lines[0].action",
      "required",
      /^it is missing/,
    ],
    [
      "damaged goods without what is kept of them",
      "receivingAdvice",
      {
        ...received,
        lines: [
          {
            lineNumber: 1,
            product: { gtin: "9520000010010" },
            receivedQuantity: { value: "4" },
            discrepancies: [{ reason: "damaged" }],
          },
        ],
      },
      "lines[0].acceptedQuantity",
      "required",
      /^it is missing, and a canonical receivingAdvice needs it$/,
    ],
  ])(
    "says what a condition of the schema refuses: %s (gate)",
    (_, type, document, path, rule, message) => {
      const problem = checker.check(type, 1, document);
      expect(problem).toMatchObject({ path, rule });
      expect(problem?.message).toMatch(message);
    },
  );

  it.each([
    [null, "null"],
    [undefined, "undefined"],
    ["text", '"text"'],
    [[], "a list"],
  ])("refuses what is no document: %s", (document, said) => {
    expect(check(document)).toMatchObject({
      path: "",
      rule: "type",
      message: `it is ${said}, and must be an object`,
    });
  });

  it("quotes at most 32 characters of a value, and cuts names and paths (ADR 14)", () => {
    expect(check({ ...invoice, issueDate: "x".repeat(10_000) })?.message).toContain(
      `"${"x".repeat(32)}..."`,
    );
    // A mapping can name a property after a value.
    expect(check({ ...invoice, ["y".repeat(10_000)]: 1 })?.path).toBe(`["${"y".repeat(32)}..."]`);
  });

  it("never cuts a character in two, which a database refuses to store (review)", () => {
    // 31 letters, then a character of two units: the cut falls in its middle.
    const text = `${"x".repeat(31)}${"😀".repeat(20)}`;
    const problems = [
      check({ ...invoice, issueDate: text }),
      check({ ...invoice, [text]: 1 }),
      check({ ...invoice, parties: { buyer: { gln: text }, supplier: {} } }),
      checker.check(text, 1, invoice),
    ];
    for (const problem of problems) {
      expect(problem).not.toBeNull();
      expect(JSON.stringify(problem)).not.toMatch(/\\ud83d/i);
    }
  });

  it("keeps nothing of a document it refused, at any depth (review)", () => {
    const name = "a name of the partner";
    check({ ...invoice, parties: { ...(invoice["parties"] as Json), buyer: { [name]: 1 } } });
    check({ ...invoice, lines: [{ ...lines[0], product: { [name]: 1 } }] });
    const held = (generated.parts as { errors?: unknown }[]).map(({ errors }) => errors ?? null);
    expect(held.length).toBeGreaterThan(5);
    expect(held.every((errors) => errors === null)).toBe(true);
  });

  it("refuses packages nested by the thousand in words, without overflowing", () => {
    let nested: Json = { type: "pallet" };
    for (let i = 0; i < 200_000; i++) nested = { packages: [nested] };
    expect(checker.check("despatchAdvice", 1, { ...despatch, packages: [nested] })).toMatchObject({
      rule: "depth",
      message: "it is nested too deeply to be checked",
    });
  });

  it.each([
    ["a later version", "invoice", 2],
    ["a type of a later release", "catalogue", 1],
    ["a name every object has", "constructor", 1],
  ])("refuses what it has no schema for: %s", (_, type, version) => {
    expect(checker.check(type, version, invoice)).toMatchObject({
      path: "",
      rule: "schemaVersion",
      message: `this release of Libredi has no version ${version} of a canonical ${type}, so it cannot be checked`,
    });
  });
});

// What the check costs each message, counted (#638): it runs for all of them.
describe("the cost of the check", () => {
  it("checks each document once, and compiles nothing for it", () => {
    const checker = new CanonicalChecker();
    for (let message = 0; message < 1000; message++) {
      // A mapping of its own for each message: nothing is kept by mapping.
      expect(outputProblem({ ...mapping("inbound"), name: message }, invoice, checker)).toBeNull();
    }
    expect(checker.checked).toBe(1000);
  });

  it("runs where no code may be made from text, as the process of the mappings", () => {
    const module = new URL("./canonical-check.ts", import.meta.url).href;
    const script = `
      const { canonicalChecker } = await import(${JSON.stringify(module)});
      const types = ${JSON.stringify(CANONICAL_DOCUMENTS.map(({ type }) => type))};
      console.info(types.map((type) => canonicalChecker.check(type, 1, {}).rule).join());
      try { new Function(""); } catch { console.info("no code from text"); }`;
    const ran = spawnSync(
      process.execPath,
      ["--disallow-code-generation-from-strings", "--input-type=module", "--eval", script],
      { encoding: "utf8" },
    );
    expect(ran.stdout.trim().split("\n")).toEqual([
      CANONICAL_DOCUMENTS.map(() => "required").join(),
      "no code from text",
    ]);
  });

  it("has a validator for each schema of the release, and no other", () => {
    for (const type of Object.keys(canonicalSchemas.documents)) {
      expect(new CanonicalChecker().check(type, 1, {})?.rule, type).toBe("required");
    }
    expect(Object.keys(generated.validators).sort()).toEqual(
      Object.keys(canonicalSchemas.documents).sort(),
    );
  });

  it("stops at the first problem, where the document is", () => {
    const line = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error("a line after the first problem was read");
        },
      },
    );
    const checker = new CanonicalChecker();
    expect(checker.check("invoice", 1, { ...invoice, lines: [{}, line] })).toMatchObject({
      rule: "required",
    });
  });

  it("reads the document without writing in it", () => {
    const freeze = (value: unknown): unknown => {
      if (typeof value === "object" && value !== null) {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
      }
      return value;
    };
    expect(new CanonicalChecker().check("invoice", 1, freeze(structuredClone(invoice)))).toBeNull();
  });
});

describe("the chain of a flow (#638)", () => {
  const gives = { name: "gives", ...mapping("inbound") };
  const reads = { name: "reads", ...mapping("outbound") };

  it.each([
    ["inbound", [gives]],
    ["inbound", [gives, reads, reads]],
    ["outbound", [reads]],
    ["outbound", [gives, gives, reads]],
  ] as const)("takes an %s flow whose mappings meet on one document", (direction, chain) => {
    expect(chainProblem(direction, chain)).toBeNull();
  });

  it.each([
    [
      "an inbound flow that starts with a mapping that reads it",
      "inbound",
      [reads],
      'mapping "reads" is outbound, and number 1 of an inbound flow gives the canonical document: its flow.direction must be inbound.',
    ],
    [
      "an inbound flow with two mappings that give one",
      "inbound",
      [gives, gives],
      'mapping "gives" is inbound, and number 2 of an inbound flow reads the canonical document: its flow.direction must be outbound.',
    ],
    [
      "an outbound flow that ends with a mapping that gives it",
      "outbound",
      [gives, gives],
      'mapping "gives" is inbound, and number 2 of an outbound flow reads the canonical document: its flow.direction must be outbound.',
    ],
    [
      "mappings about two documents",
      "outbound",
      [{ name: "orders", ...mapping("inbound", "order") }, reads],
      'mapping "orders" is about a canonical order (version 1), and mapping "reads" about invoice (version 1).',
    ],
    [
      "a mapping that names no document",
      "inbound",
      [gives, { name: "bare" }],
      'mapping "bare" names no canonical document (flow.canonical).',
    ],
  ] as const)("refuses %s", (_, direction, chain, problem) => {
    expect(chainProblem(direction, chain)).toBe(problem);
  });
});

describe("the canonical side of a mapping", () => {
  it("is what an inbound mapping gives and what an outbound one reads", () => {
    expect(canonicalSide(mapping("inbound"))).toEqual({
      side: "output",
      documentType: "invoice",
      schemaVersion: 1,
    });
    expect(canonicalSide(mapping("outbound"))?.side).toBe("input");
  });

  it.each([
    [{}],
    [{ flow: null }],
    [{ flow: "inbound" }],
    [{ flow: { direction: "inbound" } }],
    [{ flow: { direction: "sideways", canonical: { documentType: "invoice", schemaVersion: 1 } } }],
  ])("is none for a mapping that names none: %j", (bare) => {
    expect(canonicalSide(bare)).toBeNull();
    expect(outputProblem(bare, { rows: [] })).toBeNull();
  });

  it("leaves what an outbound mapping gives to the writer of its format", () => {
    expect(outputProblem(mapping("outbound"), { rows: [] })).toBeNull();
    expect(outputProblem(mapping("inbound"), { rows: [] })).toMatchObject({ rule: "required" });
  });

  it("names a document read from an ERP file as its mapping does, and nothing else", () => {
    const { documentType: _, schemaVersion: __, ...read } = invoice;
    expect(withCanonicalType(mapping("outbound"), read)).toEqual(invoice);
    // What the file says is kept, right or wrong: the check judges it.
    expect(withCanonicalType(mapping("outbound"), { documentType: "order" })).toEqual({
      documentType: "order",
      schemaVersion: 1,
    });
    // Rows that a mapping turns into the canonical document are left as they are.
    const rows = { rows: [] };
    expect(withCanonicalType(mapping("inbound"), rows)).toBe(rows);
    expect(withCanonicalType({}, rows)).toBe(rows);
  });
});
