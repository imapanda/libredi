import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";

/*
 * What a JSON Schema (2020-12) says, read for a comparison (json-schema.ts): its references
 * resolved, its `allOf` put together, its types, values, limits and properties.
 */

export type Schema = boolean | { readonly [keyword: string]: unknown };
export type Keywords = { readonly [keyword: string]: unknown };

/** A schema and the file it is in, which its references are relative to. */
export interface Located {
  readonly schema: Schema;
  readonly file: string;
}

/** One version of a set of schema files that may refer to each other. */
export class SchemaSet {
  readonly #documents: ReadonlyMap<string, unknown>;
  /** The file of each `$id`: a reference may name a schema by it, in full. */
  readonly #files = new Map<string, string>();

  /** The documents by path; a `$ref` to another file is relative to the path of its own. */
  constructor(documents: ReadonlyMap<string, unknown>) {
    this.#documents = documents;
    for (const [file, document] of documents) {
      const id = (document as { $id?: unknown } | null)?.$id;
      if (typeof id === "string") this.#files.set(id, file);
    }
  }

  root(file: string): Located {
    return { schema: this.#document(file) as Schema, file };
  }

  #document(file: string): unknown {
    const document = this.#documents.get(file);
    if (document === undefined) throw new Error(`there is no schema file ${file}`);
    return document;
  }

  resolve(ref: string, from: string): Located & { readonly name: string } {
    const [path = "", pointer = ""] = ref.split("#");
    if (pointer !== "" && !pointer.startsWith("/")) {
      throw new Error(`${from} refers to ${ref}: only a path into the document is read, no anchor`);
    }
    const file =
      path === "" ? from : (this.#files.get(path) ?? posix.join(posix.dirname(from), path));
    let schema = this.#document(file);
    const keys = pointer
      .split("/")
      .slice(1)
      .map((key) => decodeURIComponent(key).replaceAll("~1", "/").replaceAll("~0", "~"));
    for (const key of keys) {
      schema = (schema as Record<string, unknown> | undefined)?.[key];
    }
    if (schema === undefined) throw new Error(`${from} refers to ${ref}, which does not exist`);
    return { schema: schema as Schema, file, name: keys.at(-1) ?? "" };
  }
}

/** Keywords that say nothing of what is valid. `default` is compared on its own. */
const ANNOTATIONS = new Set([
  "$schema",
  "$id",
  "$comment",
  "$defs",
  "$anchor",
  "title",
  "description",
  "examples",
  "example",
  "default",
  "deprecated",
  "readOnly",
  "writeOnly",
  // They describe a value to a program that shows or stores it.
  "contentEncoding",
  "contentMediaType",
  "discriminator",
  "externalDocs",
  "xml",
]);
export const isAnnotation = (keyword: string) =>
  ANNOTATIONS.has(keyword) || keyword.startsWith("x-");

/** Keywords compared only as a whole: unchanged, or listed. */
export const AS_A_WHOLE = [
  "prefixItems",
  "contains",
  "minContains",
  "maxContains",
  "dependentSchemas",
  "unevaluatedItems",
] as const;

export const KNOWN = new Set<string>([
  ...AS_A_WHOLE,
  ..."$ref allOf anyOf oneOf not if then else type enum const minLength maxLength pattern format".split(
    " ",
  ),
  ..."minimum maximum exclusiveMinimum exclusiveMaximum multipleOf minItems maxItems uniqueItems".split(
    " ",
  ),
  ..."items required properties patternProperties additionalProperties".split(" "),
  ..."unevaluatedProperties propertyNames minProperties maxProperties dependentRequired".split(" "),
]);

/** The JSON types, `number` cut in two so that `integer` is a part of it. */
export const ATOMS = [
  "null",
  "boolean",
  "integer",
  "fraction",
  "string",
  "array",
  "object",
] as const;
export type Atom = (typeof ATOMS)[number];

const atomsOf = (type: string): readonly Atom[] =>
  type === "number" ? ["integer", "fraction"] : [type as Atom];

export function atomOf(value: unknown): Atom {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "fraction";
  return typeof value as Atom;
}

export function typeNames(atoms: ReadonlySet<Atom>): string {
  if (atoms.size === ATOMS.length) return "any";
  const names = ATOMS.filter((atom) => atoms.has(atom) && atom !== "fraction").map((atom) =>
    atom === "integer" && atoms.has("fraction") ? "number" : atom,
  );
  return names.join(" or ");
}

/** What the schemas that hold together (a list of them) say, without `$ref` and `allOf`. */
export interface Facts {
  readonly parts: readonly { readonly schema: Keywords; readonly file: string }[];
  /** No document follows them all. */
  readonly never: boolean;
  readonly types: ReadonlySet<Atom>;
  /** The values of `enum` and `const`, when there are. */
  readonly values: readonly unknown[] | undefined;
  readonly required: ReadonlySet<string>;
}

/** What a list of schemas says of one property. */
export interface PropertyFacts {
  /** Named by `properties` or `patternProperties`, not only let through. */
  readonly declared: boolean;
  /** What its value must follow; empty: anything. */
  readonly schemas: readonly Located[];
}

export interface Branches {
  readonly keyword: "anyOf" | "oneOf";
  readonly list: readonly Located[];
  /** The schemas without that keyword. */
  readonly rest: readonly Located[];
}

export function factsOf(list: readonly Located[], set: SchemaSet): Facts {
  const parts: { schema: Keywords; file: string }[] = [];
  let never = false;
  const todo = [...list].reverse();
  const entered = new Set<object>();
  while (todo.length > 0) {
    const { schema, file } = todo.pop() as Located;
    if (schema === false) never = true;
    if (typeof schema === "boolean") continue;
    if (entered.has(schema)) continue; // a schema that refers to itself adds nothing
    entered.add(schema);
    const { $ref, allOf, ...own } = schema;
    if (Object.keys(own).some((keyword) => keyword === "default" || !isAnnotation(keyword))) {
      parts.push({ schema: own, file });
    }
    for (const inner of ((allOf ?? []) as Schema[]).toReversed()) {
      todo.push({ schema: inner, file });
    }
    if (typeof $ref === "string") todo.push(set.resolve($ref, file));
  }

  const types = new Set<Atom>(ATOMS);
  let values: readonly unknown[] | undefined;
  const required = new Set<string>();
  for (const { schema } of parts) {
    const type = schema["type"];
    if (type !== undefined) {
      const allowed = new Set([type].flat().flatMap((name) => atomsOf(name as string)));
      for (const atom of ATOMS) if (!allowed.has(atom)) types.delete(atom);
    }
    const own = "const" in schema ? [schema["const"]] : (schema["enum"] as unknown[] | undefined);
    if (own !== undefined) {
      values =
        values === undefined
          ? own
          : values.filter((v) => own.some((other) => isDeepStrictEqual(v, other)));
    }
    for (const name of (schema["required"] ?? []) as string[]) required.add(name);
  }
  if (values !== undefined) {
    values = values.filter((value) => types.has(atomOf(value)));
    const given = new Set(values.map(atomOf));
    for (const atom of ATOMS) if (!given.has(atom)) types.delete(atom);
  }
  return { parts, never: never || types.size === 0, types, values, required };
}

/** The strongest value of a keyword among schemas that hold together. */
export function limitOf(facts: Facts, keyword: string, strongest: (...values: number[]) => number) {
  const values = facts.parts.flatMap(({ schema }) =>
    typeof schema[keyword] === "number" ? [schema[keyword] as number] : [],
  );
  return values.length === 0 ? undefined : strongest(...values);
}

export function textsOf(facts: Facts, keyword: string): string[] {
  return facts.parts.flatMap(({ schema }) =>
    typeof schema[keyword] === "string" ? [schema[keyword] as string] : [],
  );
}

export function schemasOf(facts: Facts, keyword: string): Located[] {
  return facts.parts.flatMap(({ schema, file }) =>
    schema[keyword] === undefined ? [] : [{ schema: schema[keyword] as Schema, file }],
  );
}

/** The names that `properties` lists, those of the alternatives included when asked. */
export function namesOf(facts: Facts, set: SchemaSet, alternatives = false): Set<string> {
  const names = new Set<string>();
  for (const { schema, file } of facts.parts) {
    for (const name of Object.keys((schema["properties"] ?? {}) as object)) names.add(name);
    if (!alternatives) continue;
    for (const branch of [schema["anyOf"] ?? [], schema["oneOf"] ?? []].flat() as Schema[]) {
      const inner = factsOf([{ schema: branch, file }], set);
      for (const name of namesOf(inner, set, true)) names.add(name);
    }
  }
  return names;
}

/** What schemas that hold together say of the property `name`; `null`: of a name none lists. */
export function propertyOf(facts: Facts, set: SchemaSet, name: string | null): PropertyFacts {
  let declared = false;
  const schemas: Located[] = [];
  for (const { schema, file } of facts.parts) {
    const properties = (schema["properties"] ?? {}) as Record<string, Schema>;
    const patterns = Object.entries((schema["patternProperties"] ?? {}) as Record<string, Schema>);
    let found = false;
    if (name !== null && Object.hasOwn(properties, name)) {
      schemas.push({ schema: properties[name] as Schema, file });
      found = true;
    }
    for (const [pattern, value] of patterns) {
      // A name that no one lists may follow a pattern or not: the patterns are compared apart.
      if (name !== null && new RegExp(pattern, "u").test(name)) {
        schemas.push({ schema: value, file });
        found = true;
      }
    }
    declared ||= found;
    if (!found && schema["additionalProperties"] !== undefined) {
      schemas.push({ schema: schema["additionalProperties"] as Schema, file });
    }
  }
  if (!declared && (name === null || !namesOf(facts, set, true).has(name))) {
    schemas.push(...schemasOf(facts, "unevaluatedProperties"));
  }
  return { declared, schemas: schemas.filter((one) => one.schema !== true) };
}

export function branchesOf(facts: Facts): Branches | undefined {
  for (const [i, { schema, file }] of facts.parts.entries()) {
    for (const keyword of ["oneOf", "anyOf"] as const) {
      const list = schema[keyword] as Schema[] | undefined;
      if (list === undefined) continue;
      const { [keyword]: _, ...others } = schema;
      return {
        keyword,
        list: list.map((branch) => ({ schema: branch, file })),
        rest: facts.parts.map((part, j) => (j === i ? { schema: others, file } : part)),
      };
    }
  }
  return undefined;
}

/** The values of an enumeration, or the types, one by one. */
export function casesOf(facts: Facts): Schema[] {
  if (facts.values !== undefined) return facts.values.map((value) => ({ const: value }));
  const number = facts.types.has("integer") && facts.types.has("fraction");
  return [...facts.types]
    .filter((atom) => atom !== "fraction")
    .map((atom) => ({ type: atom === "integer" && number ? "number" : atom }));
}

/** Whether a value follows the limits that a schema sets itself, without the schemas inside it. */
export function followsLimits(value: unknown, schema: Keywords): boolean {
  const number = (keyword: string) => schema[keyword] as number | undefined;
  const within = (size: number, least: string, most: string) =>
    size >= (number(least) ?? -Infinity) && size <= (number(most) ?? Infinity);
  if (typeof value === "string") {
    const pattern = schema["pattern"] as string | undefined;
    return (
      within([...value].length, "minLength", "maxLength") &&
      (pattern === undefined || new RegExp(pattern, "u").test(value))
    );
  }
  if (typeof value === "number") {
    const step = number("multipleOf");
    return (
      within(value, "minimum", "maximum") &&
      value > (number("exclusiveMinimum") ?? -Infinity) &&
      value < (number("exclusiveMaximum") ?? Infinity) &&
      (step === undefined || Number.isInteger(value / step))
    );
  }
  return true;
}
