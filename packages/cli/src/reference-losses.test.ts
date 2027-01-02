import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalSchemas } from "@libredi/contracts/canonical-schemas";
import { compileMapping, MappingError } from "@libredi/mapping";
import { describe, expect, it } from "vitest";
import { loadFlow } from "./flow.ts";
import { canonicalValidators } from "./testing.ts";

/*
 * What a canonical document says and the second mapping of a reference flow, which reads it, drops
 * without a word (#178). Everything its schema allows is added to the fixtures of the mapping or
 * changed in them, one property at a time, as long as the document stays valid: the output changes,
 * or the mapping refuses with a message of its own. What a mapping leaves out on purpose is listed
 * below, and its own description says so. The time of day is not tried: every mapping here writes
 * dates alone, and says so.
 */

type Json = Record<string, unknown>;
type Path = readonly (string | number)[];

/** Left out everywhere: `original` is what no function means, and so on. */
const EVERYWHERE = [
  /\.location\.(name|address|identifiers)/,
  /^documentFunction = original$/,
  // It says what an `other` reference is, and these mappings refuse that type.
  /^references\.\d\.label/,
];
/** The GLN says who a party is, but for a carrier, who needs to find the place. */
const WHO_A_PARTY_IS = /^parties\.\w+\.(name|address|identifiers)/;
const ONLY_THE_PARTIES_OF_THE_REPORT = /^parties\.(supplier|buyer) /;
const THE_ORDER_OF_THE_LINES = /^lines\.\d\.lineNumber/;
const THE_NUMBER_OF_THE_BUYER = /product\.buyerItemId/;

const MAPPINGS: readonly (readonly [folder: string, leftOut: readonly RegExp[]])[] = [
  ["csv-to-recadv", [/^references\.\d\.date/, /product\.description/]],
  [
    "recadv-to-csv",
    [
      /^references\.\d\.date/,
      /product\.description/,
      THE_NUMBER_OF_THE_BUYER,
      /^parties\.shipFrom /,
    ],
  ],
  ["csv-to-ordchg", []],
  ["ordchg-to-csv", [THE_NUMBER_OF_THE_BUYER]],
  ["csv-to-pricat", []],
  // The unit of the price is that of the line, which the file already has.
  ["pricat-to-csv", [/prices\.\d\.unit = PCE/]],
  ["csv-to-invrpt", []],
  ["invrpt-to-csv", [ONLY_THE_PARTIES_OF_THE_REPORT, THE_NUMBER_OF_THE_BUYER]],
  ["csv-to-slsrpt", [THE_ORDER_OF_THE_LINES]],
  [
    "slsrpt-to-csv",
    [ONLY_THE_PARTIES_OF_THE_REPORT, THE_NUMBER_OF_THE_BUYER, THE_ORDER_OF_THE_LINES],
  ],
  ["csv-to-remadv", [THE_ORDER_OF_THE_LINES]],
  ["remadv-to-csv", []],
  ["csv-to-partin", [THE_ORDER_OF_THE_LINES]],
  ["partin-to-csv", [THE_ORDER_OF_THE_LINES]],
  ["csv-to-iftmin", []],
  ["iftmin-to-csv", [/^references\.\d\.date/]],
];

/** What a document is, which decides of the `action` of its lines: the fixtures have two of each. */
const KINDS = ["changeKind", "catalogueKind", "listKind"];
/**
 * What a valid document cannot change alone: its kind, the one reference that a change must have to
 * its order, a line added with the least that every line has, where an action is asked for too, and
 * the payer of a transport, who is named when a third party pays (a fixture has one).
 */
const NEVER_ALONE = [...KINDS, "references.type", "lines", "parties.freightPayer"];

/** The flows of the types that were there before, whose losses are those of #692. */
const OLDER = [
  "csv-to-desadv",
  "csv-to-invoic",
  "csv-to-ordrsp",
  "desadv-to-csv",
  "invoic-to-csv",
  "invoic-to-einvoice",
  "orders-to-csv",
  "orders-to-json",
  "ordrsp-to-csv",
  "xml-to-desadv",
];

/** Two values of each definition that is a text, so that one of them is not that of the fixture. */
const SAMPLES: Readonly<Record<string, readonly [string, string]>> = {
  gln: ["9520000000011", "9520000000035"],
  gtin: ["9520000010010", "9520000010034"],
  sscc: ["395200000000000012", "395200000000000029"],
  date: ["2030-10-15", "2030-10-16"],
  moment: ["2030-10-15", "2030-10-16"],
  currency: ["EUR", "USD"],
  country: ["FR", "DE"],
  unit: ["PCE", "KGM"],
  identifier: ["ID-1", "ID-2"],
  text: ["TEXT ONE", "TEXT TWO"],
  decimal: ["100", "2.5"],
  unsignedDecimal: ["100", "2.5"],
};

/** A schema, the file it is in, and the name of its definition. */
interface Place {
  readonly schema: Json;
  readonly file: Json;
  readonly name: string;
}

function resolve(schema: Json, file: Json, name = ""): Place {
  const ref = schema["$ref"];
  if (typeof ref !== "string") return { schema, file, name };
  const [from, definition] = ref.split("#/$defs/") as [string, string];
  const next = from === "" ? file : (canonicalSchemas.common as Json);
  return resolve((next["$defs"] as Json)[definition] as Json, next, definition);
}

/** The least that a schema accepts, with the first or the second sample of each text. */
function sample(at: Place, which: 0 | 1): unknown {
  const { schema, file, name } = at;
  const text = SAMPLES[name];
  if (text !== undefined) return text[which];
  if (schema["enum"] !== undefined) return (schema["enum"] as unknown[])[which];
  if (schema["properties"] !== undefined) {
    const properties = schema["properties"] as Record<string, Json>;
    const required = (schema["required"] as string[]) ?? Object.keys(properties).slice(0, 1);
    return Object.fromEntries(
      required.map((key) => [key, sample(resolve(properties[key] as Json, file), which)]),
    );
  }
  if (schema["type"] === "array") {
    return [sample(resolve(schema["items"] as Json, file), which)];
  }
  if (schema["type"] === "integer") return 7 + which;
  // The two texts that have a pattern and no definition of their own: an IBAN and a scheme.
  return String(schema["pattern"]).startsWith("^[A-Z]{2}")
    ? ["FR0000000000000000000000000", "FR0000000000000000000000001"][which]
    : ["vat", "siret"][which];
}

function set(document: unknown, [key, ...rest]: Path, value: unknown): unknown {
  if (key === undefined) return value;
  const copy = (Array.isArray(document) ? [...document] : { ...(document as Json) }) as Json;
  copy[key] = set(copy[key], rest, value);
  return copy;
}

interface Change {
  readonly path: Path;
  readonly value: unknown;
}

/** Everything a document may say that the given one does not: one property or value at a time. */
function* changes(at: Place, value: unknown, path: Path): Generator<Change> {
  const { schema, file, name } = at;
  if (schema["const"] !== undefined) return;
  if (schema["enum"] !== undefined) {
    for (const other of schema["enum"] as unknown[]) {
      if (other !== value) yield { path, value: other };
    }
  } else if (schema["properties"] !== undefined) {
    for (const [key, child] of Object.entries(schema["properties"] as Record<string, Json>)) {
      const place = resolve(child, file);
      const known = (value as Json)[key];
      if (known !== undefined) {
        yield* changes(place, known, [...path, key]);
        continue;
      }
      const least = sample(place, 0);
      yield { path: [...path, key], value: least };
      if (SAMPLES[place.name] !== undefined) continue;
      for (const inner of changes(place, least, [])) {
        yield { path: [...path, key], value: set(least, inner.path, inner.value) };
      }
    }
  } else if (Array.isArray(value)) {
    const items = resolve(schema["items"] as Json, file);
    for (const [i, item] of value.entries()) yield* changes(items, item, [...path, i]);
    yield { path: [...path, value.length], value: sample(items, 1) };
  } else {
    const first = sample({ schema, file, name }, 0);
    yield { path, value: first === value ? sample({ schema, file, name }, 1) : first };
  }
}

const flows = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));
const validators = canonicalValidators();

it("covers every reference flow but the older ones", () => {
  const folders = readdirSync(flows, { withFileTypes: true }).filter((one) => one.isDirectory());
  const covered = [...OLDER, ...MAPPINGS.map(([folder]) => folder)];
  expect(folders.map((one) => one.name).sort()).toEqual(covered.sort());
});

describe.each(MAPPINGS)("the canonical document in %s", (folder, leftOut) => {
  const load = async () => {
    const mapping = (await loadFlow(`${flows}${folder}/flow.yaml`)).mappings[1];
    if (mapping === undefined) throw new Error(`${folder} has no second mapping`);
    const fixtures = mapping.fixtures.map(({ input }) => input as Json);
    const type = String(fixtures[0]?.["documentType"]);
    const schema = canonicalSchemas.documents[type] as Json;
    const valid = validators[type];
    if (valid === undefined) throw new Error(`no schema for ${type}`);
    return { run: compileMapping(mapping), fixtures, at: resolve(schema, schema), valid };
  };
  /** The output as text, or the refusal by $error: any other failure fails the test. */
  const mapped = (run: { run(input: unknown): Promise<unknown> }, document: unknown) =>
    run.run(document).then(
      (output) => JSON.stringify(output),
      (error: unknown) => {
        if (error instanceof MappingError && error.reason === "RAISED") {
          return `refused: ${error.message}`;
        }
        throw error;
      },
    );

  it("is said or refused, whatever it may say", async () => {
    const { run, fixtures, at, valid } = await load();
    const dropped = new Set<string>();
    const reached = new Set<string>();
    const notReached = new Set<string>();
    for (const fixture of fixtures) {
      const before = await mapped(run, fixture);
      for (const { path, value } of changes(at, fixture, [])) {
        const document = set(fixture, path, value);
        const property = path.filter((key) => typeof key === "string").join(".");
        if (!valid(document)) {
          notReached.add(property);
          continue;
        }
        reached.add(property);
        if ((await mapped(run, document)) !== before) continue;
        const text = typeof value === "string" ? value : JSON.stringify(value);
        dropped.add(`${path.join(".")}${typeof value === "object" ? " " : " = "}${text}`);
      }
    }
    // A property that no fixture can have needs a fixture that can: a list of changes, say.
    const missed = [...notReached].filter((property) => !reached.has(property));
    expect(missed.filter((property) => !NEVER_ALONE.includes(property))).toEqual([]);
    for (const kind of KINDS.filter((property) => missed.includes(property))) {
      expect(new Set(fixtures.map((fixture) => fixture[kind])).size, kind).toBeGreaterThan(1);
    }
    expect(reached.size).toBeGreaterThan(20);
    const expected = [...EVERYWHERE, ...leftOut];
    if (!folder.includes("iftmin")) expected.push(WHO_A_PARTY_IS);
    expect([...dropped].filter((one) => !expected.some((left) => left.test(one)))).toEqual([]);
    // Nothing is listed above that the mapping does say.
    for (const left of leftOut) {
      expect(
        [...dropped].some((one) => left.test(one)),
        `${left}`,
      ).toBe(true);
    }
  });

  it("names every product and every party, or is refused", async () => {
    const { run, fixtures } = await load();
    const [fixture = {}] = fixtures;
    const lines = fixture["lines"] as Json[];
    if (lines[0]?.["product"] !== undefined) {
      for (const [product, said] of [
        [{ buyerItemId: "ID-1" }, "ID-1"],
        [{ description: "TEXT ONE" }, "TEXT ONE"],
      ] as const) {
        const output = await mapped(run, set(fixture, ["lines", 0, "product"], product));
        expect(output.startsWith("refused: ") || output.includes(said), output).toBe(true);
      }
    }
    // The file of the ERP refuses by itself a party without the GLN that its column requires.
    if (!folder.startsWith("csv-to-")) return;
    for (const role of Object.keys(fixture["parties"] as Json)) {
      const output = await mapped(run, set(fixture, ["parties", role], { name: "TEXT ONE" }));
      expect(output).toMatch(/^refused: .*has no GLN/);
    }
  });
});
