import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadCanonicalExample } from "./canonical.ts";
import { fixtureProblems, type MappingFixtures } from "./fixtures.ts";
import { loadYaml } from "./load.ts";

const order = loadCanonicalExample("order");

/** A mapping of the given flow with the given fixtures. */
const mapping = (
  direction: "inbound" | "outbound",
  syntax: string,
  fixtures: NonNullable<MappingFixtures["fixtures"]>,
): MappingFixtures => ({
  flow: {
    direction,
    message: { syntax },
    canonical: { documentType: "order", schemaVersion: 1 },
  },
  fixtures,
});

describe("fixtureProblems (#537)", () => {
  const examples = fileURLToPath(new URL("../../../contracts/mapping/examples/", import.meta.url));
  it.each(readdirSync(examples).filter((name) => name.endsWith(".mapping.yaml")))(
    "finds nothing in the example %s",
    (name) => {
      const example = loadYaml(`mapping/examples/${name}`) as MappingFixtures;
      expect([...fixtureProblems(example)]).toEqual([]);
    },
  );

  it("finds nothing in a fixture of text read from EDIFACT that gives a valid document", () => {
    const fixtures = [
      { name: "one", input: { BGM: { e2: "PO-0100" }, SG25: [{ QTY: [{ e1: { c1: "21" } }] }] } },
    ].map((fixture) => ({ ...fixture, expected: order }));
    expect([...fixtureProblems(mapping("inbound", "edifact", fixtures))]).toEqual([]);
  });

  it("refuses an input of an inbound EDIFACT mapping that the reader never gives", () => {
    const problems = fixtureProblems(
      mapping("inbound", "edifact", [
        {
          name: "one line",
          input: {
            BGM: { e2: "PO-0100" },
            SG25: [{ QTY: [{ e1: { c1: 21, c2: "12", c3: "PCE" } }] }],
          },
          expected: order,
        },
        { name: "a flag", input: { BGM: { e2: true } }, expected: order },
        { name: "nothing", input: { BGM: { e2: null } }, expected: order },
      ]),
    );
    expect(problems.get("one line")).toBe(
      'input/SG25/0/QTY/0/e1/c1 is 21, not text: a message read from EDIFACT gives every value as a string, so write it in quotes ("21").',
    );
    expect(problems.get("a flag")).toMatch(/^input\/BGM\/e2 is true, not text/);
    expect(problems.get("nothing")).toMatch(/^input\/BGM\/e2 is null, not text/);
  });

  it("lets the input of a mapping that reads another syntax hold numbers", () => {
    const fixtures = [{ name: "rows", input: { rows: [{ quantity: 12 }] }, expected: order }];
    expect([...fixtureProblems(mapping("inbound", "json", fixtures))]).toEqual([]);
  });

  it("refuses an expected document of an inbound mapping that is not a valid canonical one", () => {
    const lines = order["lines"] as Record<string, unknown>[];
    const wrong = {
      ...order,
      lines: [{ ...lines[0], unitPrice: { amount: 12.5 } }, ...lines.slice(1)],
    };
    const problems = fixtureProblems(
      mapping("inbound", "edifact", [
        { name: "a number", input: {}, expected: wrong },
        { name: "a part", input: {}, expected: { documentNumber: "PO-0100" } },
      ]),
    );
    expect(problems.get("a number")).toBe(
      'expected.lines[0].unitPrice.amount: it is 12.5, and must be text, in quotes ("2.50") (contracts/canonical/v1/order.schema.json, rule type). The expected of the fixture is not a valid canonical order.',
    );
    expect(problems.get("a part")).toMatch(/^expected\.[a-zA-Z]+: it is missing/);
  });

  it("stops at the first error of a large document, and cuts what it echoes", () => {
    const started = Date.now();
    const problems = fixtureProblems(
      mapping("outbound", "csv", [
        {
          name: "many wrong lines",
          input: { ...order, lines: Array.from({ length: 200_000 }, () => ({})) },
          expected: {},
        },
        { name: "a long name", input: { ...order, ["x".repeat(10_000)]: 1 }, expected: {} },
      ]),
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(problems.get("many wrong lines")).toMatch(
      /^input\.lines\[0\]\.[a-zA-Z]+: it is missing/,
    );
    expect(problems.get("a long name")?.length).toBeLessThan(500);
  });

  it("reports a second fixture of a name, whose results would be mixed with the first (review)", () => {
    const problems = fixtureProblems(
      mapping("inbound", "json", [
        { name: "twice", input: {}, expected: order },
        { name: "twice", input: {}, expected: order },
      ]),
    );
    expect(problems.get("twice")).toMatch(/^another fixture is named "twice"/);
  });

  it("checks the input of an outbound mapping, which is the canonical side", () => {
    const { documentNumber: _, ...withoutNumber } = order;
    const problems = fixtureProblems(
      mapping("outbound", "csv", [
        { name: "valid", input: order, expected: { rows: [] } },
        { name: "no number", input: withoutNumber, expected: { rows: [] } },
        { name: "unknown", input: { ...order, colour: "red" }, expected: { rows: [] } },
      ]),
    );
    expect([...problems.keys()]).toEqual(["no number", "unknown"]);
    expect(problems.get("no number")).toMatch(
      /^input\.documentNumber: it is missing.* The input of the fixture is not a valid canonical order\.$/,
    );
    expect(problems.get("unknown")).toMatch(
      /^input\.colour: it is not a property a canonical order has there /,
    );
  });
});
