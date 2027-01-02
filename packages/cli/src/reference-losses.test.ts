import { fileURLToPath } from "node:url";
import { canonicalSchemas } from "@libredi/contracts/canonical-schemas";
import { compileMapping } from "@libredi/mapping";
import { describe, expect, it } from "vitest";
import { loadFlow } from "./flow.ts";

/*
 * What a canonical document says and the outbound mapping of a reference flow drops without a word
 * (#178). Everything its schema allows is added to the fixture of the mapping or changed in it, one
 * property at a time: the output changes, or the mapping refuses. What a mapping leaves out on
 * purpose is listed below, and its own description says so.
 */

type Json = Record<string, unknown>;
type Path = readonly (string | number)[];

/** Left out everywhere: the GLN says who a party is, and `original` is what no function means. */
const EVERYWHERE = [
  /^parties\.\w+\.(name|address|identifiers)/,
  /\.location\.(name|address|identifiers)/,
  /^documentFunction = original$/,
  // It says what an `other` reference is, and these mappings refuse that type.
  /^references\.0\.label/,
];
const ONLY_THE_PARTIES_OF_THE_REPORT = /^parties\.(supplier|buyer) /;
const THE_ORDER_OF_THE_LINES = /^lines\.0\.lineNumber/;
const THE_NUMBER_OF_THE_BUYER = /product\.buyerItemId/;

const MAPPINGS: readonly (readonly [folder: string, leftOut: readonly RegExp[]])[] = [
  ["csv-to-recadv", [/^references\.0\.date/, /product\.description/]],
  [
    "recadv-to-csv",
    [
      /^references\.0\.date/,
      /product\.description/,
      THE_NUMBER_OF_THE_BUYER,
      /^parties\.shipFrom /,
    ],
  ],
  ["csv-to-ordchg", []],
  ["ordchg-to-csv", [THE_NUMBER_OF_THE_BUYER]],
  ["csv-to-pricat", []],
  // The unit of the price is that of the line, which the file already has.
  ["pricat-to-csv", [/prices\.0\.unit = PCE/]],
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
  return ["vat", "siret"][which]; // the scheme of an identifier, and an IBAN no mapping checks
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
    yield* changes(items, value[0], [...path, 0]);
    yield { path: [...path, value.length], value: sample(items, 1) };
  } else {
    const first = sample({ schema, file, name }, 0);
    yield { path, value: first === value ? sample({ schema, file, name }, 1) : first };
  }
}

const flows = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));

describe.each(MAPPINGS)("the outbound mapping of %s", (folder, leftOut) => {
  const load = async () => {
    const mapping = (await loadFlow(`${flows}${folder}/flow.yaml`)).mappings[1];
    if (mapping === undefined) throw new Error(`${folder} has no second mapping`);
    const fixture = mapping.fixtures[0]?.input as Json;
    const type = fixture["documentType"] as string;
    const schema = canonicalSchemas.documents[type] as Json;
    return { run: compileMapping(mapping), fixture, at: resolve(schema, schema) };
  };
  const mapped = (run: { run(input: unknown): Promise<unknown> }, document: unknown) =>
    run.run(document).then(
      (output) => JSON.stringify(output),
      (error: Error) => `refused: ${error.message}`,
    );

  it("says or refuses everything that the canonical document may say", async () => {
    const { run, fixture, at } = await load();
    const before = await mapped(run, fixture);
    const dropped: string[] = [];
    let tried = 0;
    for (const { path, value } of changes(at, fixture, [])) {
      tried += 1;
      if ((await mapped(run, set(fixture, path, value))) !== before) continue;
      const text = typeof value === "string" ? value : JSON.stringify(value);
      dropped.push(`${path.join(".")}${typeof value === "object" ? " " : " = "}${text}`);
    }
    expect(tried).toBeGreaterThan(30);
    const expected = [...EVERYWHERE, ...leftOut];
    expect(dropped.filter((one) => !expected.some((left) => left.test(one)))).toEqual([]);
    // Nothing is listed above that the mapping does say.
    for (const left of leftOut)
      expect(
        dropped.some((one) => left.test(one)),
        `${left}`,
      ).toBe(true);
  });

  it("names every product and every party, or refuses", async () => {
    const { run, fixture } = await load();
    const lines = fixture["lines"] as Json[];
    if (lines[0]?.["product"] !== undefined) {
      for (const product of [{ buyerItemId: "ID-1" }, { description: "TEXT ONE" }]) {
        const output = await mapped(run, set(fixture, ["lines", 0, "product"], product));
        expect(output).toMatch(/^refused: |ID-1/);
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
