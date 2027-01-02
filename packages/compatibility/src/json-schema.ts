import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  AS_A_WHOLE,
  atomOf,
  type Branches,
  branchesOf,
  casesOf,
  type Facts,
  factsOf,
  followsLimits,
  isAnnotation,
  type Keywords,
  KNOWN,
  type Located,
  limitOf,
  namesOf,
  propertyOf,
  type Schema,
  type SchemaSet,
  schemasOf,
  textsOf,
  typeNames,
} from "./schema.ts";

/*
 * Compares two versions of a JSON Schema (2020-12) and lists what breaks for whoever relies on the
 * earlier one. Which changes break depends on who writes the documents:
 *
 * - `accepts`: a user writes them (a flow file, the body of a request) and Libredi reads them.
 *   Everything the earlier schema accepted must still be accepted, and mean the same: so a default
 *   must not move either;
 * - `gives`: Libredi writes them (a response, an alert) and a user reads them. Everything the
 *   earlier schema promised must still be there, of the same type. A reader ignores the properties
 *   it does not know and expects an enumeration to grow (contracts/README.md), so those pass.
 *
 * The comparison proves, it does not guess: what it cannot prove compatible (a pattern that
 * changed, an `if` that changed) is listed, for a person to accept or not. One thing it lets through
 * on purpose: a new optional property of an object that was open (`additionalProperties` absent).
 * Such an object accepted any value under that name, and ignored it: names a contract does not
 * define are not promised.
 */

export interface CompareOptions {
  readonly side: "accepts" | "gives";
  /**
   * A new value of an enumeration breaks too: the readers of the document list its values, as the
   * mappings that read a canonical document do (contracts/canonical, "Versioning").
   */
  readonly closedEnums?: boolean;
  /** How a named schema (`$defs`, a component) is called in what is listed. */
  readonly label?: (file: string, name: string) => string;
}

/** A value in what is listed: whole when short, otherwise cut, with a hash that tells it apart. */
function shown(value: unknown): string {
  if (value === undefined) return "none";
  const text = JSON.stringify(value);
  if (text.length <= 70) return text;
  // In digits: the spell checker reads words in a hexadecimal hash.
  const hash = createHash("sha256").update(text).digest().readUInt32BE() % 10 ** 8;
  return `${text.slice(0, 40)}... (hash ${String(hash).padStart(8, "0")})`;
}

/** Where a difference is: a name that stays, and the path from there. */
interface Place {
  readonly label: string;
  readonly path: string;
}
const under = (place: Place, name: string): Place => ({
  label: place.label,
  path: place.path === "" ? name : `${place.path}.${name}`,
});
const beside = (place: Place, text: string): Place => ({
  label: place.label,
  path: `${place.path}${text}`.trimStart(),
});
const at = (place: Place): string => {
  if (place.path === "") return place.label.replace(/:$/, "");
  const joint = place.label.endsWith(":") || place.path.startsWith("[") ? " " : ".";
  return `${place.label}${joint}${place.path}`;
};

class Comparison {
  readonly #sub: SchemaSet;
  readonly #sup: SchemaSet;
  readonly #accepts: boolean;
  readonly #options: CompareOptions;
  readonly #ids = new WeakMap<object, number>();
  #nextId = 1;
  readonly #running = new Set<string>();
  readonly #known = new Map<string, readonly string[]>();

  /*
   * Both sides ask the same question, whether the documents of one schema (sub) are all documents of
   * another (sup): the earlier in the later for what is accepted, the later in the earlier for what
   * is given. Only the words differ, and what a reader tolerates.
   */
  constructor(before: SchemaSet, after: SchemaSet, options: CompareOptions) {
    this.#accepts = options.side === "accepts";
    this.#sub = this.#accepts ? before : after;
    this.#sup = this.#accepts ? after : before;
    this.#options = options;
  }

  /** `keyword X becomes Y`, in the order of time. */
  #becomes(place: Place, what: string, sub: string, sup: string): string {
    const [before, after] = this.#accepts ? [sub, sup] : [sup, sub];
    return `${at(place)}: ${what} ${before} becomes ${after}`;
  }

  /** Whether two schemas say the same thing, whatever the order of what has none. */
  #same(a: Located, b: Located, aSet: SchemaSet, bSet: SchemaSet, open = new Set<string>()) {
    const compare = (x: unknown, y: unknown, xFile: string, yFile: string): boolean => {
      if (typeof x !== "object" || typeof y !== "object" || x === null || y === null) {
        return x === y;
      }
      const key = `${this.#id(x)}|${this.#id(y)}`;
      if (open.has(key)) return true;
      open.add(key);
      const xs = x as Record<string, unknown>;
      const ys = y as Record<string, unknown>;
      const keywords = (schema: Record<string, unknown>) =>
        Object.keys(schema).filter((k) => k === "default" || !isAnnotation(k));
      if (!isDeepStrictEqual(keywords(xs).sort(), keywords(ys).sort())) return false;
      return keywords(xs).every((keyword) => {
        const [left, right] = [xs[keyword], ys[keyword]];
        if (keyword === "$ref") {
          const [l, r] = [
            aSet.resolve(left as string, xFile),
            bSet.resolve(right as string, yFile),
          ];
          return compare(l.schema, r.schema, l.file, r.file);
        }
        if (["enum", "required", "type"].includes(keyword)) {
          const sorted = (list: unknown) => [list].flat().map((v) => JSON.stringify(v));
          return isDeepStrictEqual(sorted(left).sort(), sorted(right).sort());
        }
        if (["const", "default", "dependentRequired"].includes(keyword)) {
          return isDeepStrictEqual(left, right);
        }
        if (["properties", "patternProperties", "dependentSchemas"].includes(keyword)) {
          const [l, r] = [left as Record<string, unknown>, right as Record<string, unknown>];
          return (
            isDeepStrictEqual(Object.keys(l).sort(), Object.keys(r).sort()) &&
            Object.keys(l).every((name) => compare(l[name], r[name], xFile, yFile))
          );
        }
        if (Array.isArray(left) && Array.isArray(right)) {
          return (
            left.length === right.length &&
            left.every((item, i) => compare(item, right[i], xFile, yFile))
          );
        }
        return compare(left, right, xFile, yFile);
      });
    };
    return compare(a.schema, b.schema, a.file, b.file);
  }

  #id(object: object): number {
    let id = this.#ids.get(object);
    if (id === undefined) {
      id = this.#nextId++;
      this.#ids.set(object, id);
    }
    return id;
  }

  /** The name of a schema that is only a `$ref`, to list its differences once, under that name. */
  #named(list: readonly Located[], set: SchemaSet): string | undefined {
    const [only, ...others] = list;
    if (only === undefined || others.length > 0 || typeof only.schema === "boolean") return;
    const { $ref, ...rest } = only.schema;
    if (typeof $ref !== "string" || Object.keys(rest).some((k) => !isAnnotation(k))) return;
    const { file, name } = set.resolve($ref, only.file);
    return this.#options.label?.(file, name) ?? `${file}: ${name}`;
  }

  /**
   * What keeps the documents of `sub` from being documents of `sup`. `whole` is false for a part of
   * a schema (an alternative), which does not name every property of the document.
   */
  compare(sub: readonly Located[], sup: readonly Located[], place: Place, whole = true): string[] {
    const ids = (list: readonly Located[]) =>
      list.map(({ schema }) =>
        typeof schema === "boolean" ? String(schema) : String(this.#id(schema)),
      );
    const key = `${ids(sub)}|${ids(sup)}|${whole}`;
    const known = this.#known.get(key);
    if (known !== undefined) return [...known];
    if (this.#running.has(key)) return []; // a recursive schema: what is being compared is assumed
    this.#running.add(key);
    try {
      const names = [this.#named(sub, this.#sub), this.#named(sup, this.#sup)];
      const named = names[0] !== undefined && names[1] !== undefined;
      const label = this.#accepts ? names[0] : names[1];
      const here = named && label !== undefined ? { label, path: "" } : place;
      const found = this.#compare(sub, sup, here, whole);
      if (named) this.#known.set(key, found);
      return found;
    } finally {
      this.#running.delete(key);
    }
  }

  #compare(sub: readonly Located[], sup: readonly Located[], place: Place, whole: boolean) {
    const [one, other] = [sub[0], sup[0]];
    if (sub.length === 1 && sup.length === 1 && one !== undefined && other !== undefined) {
      if (this.#same(one, other, this.#sub, this.#sup)) return [];
    }
    const a = factsOf(sub, this.#sub);
    const b = factsOf(sup, this.#sup);
    if (a.never) return [];
    if (b.never) return this.#accepts ? [`${at(place)}: is no longer accepted`] : [];

    const found = this.#default(a, b, place, whole);
    const inA = branchesOf(a);
    const inB = branchesOf(b);
    if (!this.#accepts && inA !== undefined && inB !== undefined) {
      // A new alternative is for a reader what a new value of an enumeration is. Each one it knows
      // must still be given.
      found.push(...this.compare(inA.rest, inB.rest, place, whole));
      const types = (one: Branches, set: SchemaSet) =>
        new Set(one.list.flatMap((branch) => [...factsOf([...one.rest, branch], set).types]));
      const [now, known] = [types(inA, this.#sub), types(inB, this.#sup)];
      if ([...now].some((atom) => !known.has(atom))) {
        found.push(this.#becomes(place, "type", typeNames(now), typeNames(known)));
      }
      inB.list.forEach((alternative, i) => {
        const tried = inA.list.map((branch) =>
          this.compare([...inA.rest, branch], [alternative], this.#alternative(place, i), false),
        );
        found.push(...fewest(tried, i));
      });
      return unique(found);
    }

    const direct = this.#facts(a, b, place, whole);
    if (direct.length === 0 || inA === undefined) return unique([...found, ...direct]);
    // The documents of `sub` are those of its alternatives: each on its own, and, for `oneOf`,
    // none of the others.
    const apart = inA.list.flatMap((branch, i) => {
      const others =
        inA.keyword === "oneOf"
          ? inA.list
              .filter((_, j) => j !== i)
              .map(({ schema, file }) => ({ schema: { not: schema }, file }))
          : [];
      const where = inB === undefined ? place : this.#alternative(place, i);
      return this.compare([...inA.rest, branch, ...others], sup, where, whole);
    });
    const clearer = inB !== undefined || apart.length < direct.length;
    return unique([...found, ...(clearer ? apart : direct)]);
  }

  #alternative = (place: Place, index: number): Place =>
    beside(place, ` [alternative ${index + 1}]`);

  /** A file that leaves a property out must keep meaning the same. */
  #default(a: Facts, b: Facts, place: Place, whole: boolean): string[] {
    if (!this.#accepts || !whole) return [];
    const of = (facts: Facts) =>
      facts.parts.find(({ schema }) => "default" in schema)?.schema["default"];
    const [before, after] = [of(a), of(b)];
    return before === undefined || isDeepStrictEqual(before, after)
      ? []
      : [`${at(place)}: default ${shown(before)} becomes ${shown(after)}`];
  }

  #facts(a: Facts, b: Facts, place: Place, whole: boolean): string[] {
    const found: string[] = [];
    // A keyword that is not compared, and that changed: a person reads it.
    const unknown = (facts: Facts) =>
      facts.parts.flatMap(({ schema }) =>
        Object.entries(schema).filter(([k]) => !KNOWN.has(k) && !isAnnotation(k)),
      );
    const [unknownA, unknownB] = [unknown(a), unknown(b)];
    for (const [one, other] of [
      [unknownA, unknownB],
      [unknownB, unknownA],
    ] as const) {
      for (const entry of one) {
        if (other.some((same) => isDeepStrictEqual(same, entry))) continue;
        found.push(`${at(place)}: ${entry[0]} changes, which the comparison cannot read`);
      }
    }

    const lost = [...a.types].filter((atom) => !b.types.has(atom));
    // The type of an enumeration is the one of its values: a value more or less is said below.
    const typed = a.values === undefined || b.values === undefined;
    if (lost.length > 0 && typed) {
      found.push(this.#becomes(place, "type", typeNames(a.types), typeNames(b.types)));
      if (lost.length === a.types.size) return found;
    }
    found.push(...this.#values(a, b, place));

    if (a.values === undefined) {
      if (a.types.has("string")) found.push(...this.#strings(a, b, place));
      if (this.#accepts && (a.types.has("integer") || a.types.has("fraction"))) {
        found.push(...this.#numbers(a, b, place));
      }
    }
    if (a.types.has("array")) found.push(...this.#arrays(a, b, place));
    if (a.types.has("object")) found.push(...this.#objects(a, b, place, whole));
    found.push(...this.#combined(a, b, place));
    return found;
  }

  #values(a: Facts, b: Facts, place: Place): string[] {
    const isConst = b.parts.some(({ schema }) => "const" in schema);
    const found: string[] = [];
    if (b.values !== undefined) {
      const expected = b.values;
      const has = (value: unknown) => expected.some((other) => isDeepStrictEqual(value, other));
      if (a.values === undefined) {
        // `null` or a boolean have few values: an enumeration can hold them all.
        const few = [...a.types].flatMap((atom) =>
          atom === "null" ? [null] : atom === "boolean" ? [true, false] : [undefined],
        );
        if (few.some((value) => value === undefined || !has(value))) {
          found.push(
            this.#accepts
              ? `${at(place)}: any value becomes one of ${shown(b.values)}`
              : `${at(place)}: one of ${shown(b.values)} becomes any value`,
          );
        }
      } else if (this.#accepts) {
        for (const value of a.values.filter((v) => !has(v))) {
          found.push(`${at(place)}: the value ${shown(value)} is no longer accepted`);
        }
      } else if (isConst && a.values.some((v) => !has(v))) {
        found.push(this.#becomes(place, "the value", shown(a.values), shown(b.values)));
      }
      if (this.#options.closedEnums && a.values !== undefined) {
        const before = a.values;
        for (const value of expected) {
          if (before.some((other) => isDeepStrictEqual(value, other))) continue;
          found.push(
            `${at(place)}: the value ${shown(value)} is added, which a reader does not expect`,
          );
        }
      }
    }
    // The values against the limits of the other schema, one by one.
    if (this.#accepts && a.values !== undefined) {
      for (const value of a.values) {
        if (!b.parts.every(({ schema }) => followsLimits(value, schema))) {
          found.push(`${at(place)}: the value ${shown(value)} is no longer accepted`);
        }
      }
    }
    return found;
  }

  #strings(a: Facts, b: Facts, place: Place): string[] {
    const found: string[] = [];
    if (this.#accepts) {
      // A pattern that refuses the empty text says already that there is a character.
      const filled = textsOf(a, "pattern").some((pattern) => !new RegExp(pattern, "u").test(""));
      const floor = filled ? 1 : 0;
      found.push(...this.#limits(a, b, place, "minLength", "maxLength", floor));
    }
    for (const keyword of ["pattern", "format"] as const) {
      const given = textsOf(a, keyword);
      for (const expected of textsOf(b, keyword)) {
        if (!given.includes(expected)) {
          found.push(this.#becomes(place, keyword, shown(given[0]), shown(expected)));
        }
      }
    }
    return found;
  }

  #numbers(a: Facts, b: Facts, place: Place): string[] {
    const found: string[] = [];
    for (const [end, exclusive, strongest] of [
      ["minimum", "exclusiveMinimum", Math.max],
      ["maximum", "exclusiveMaximum", Math.min],
    ] as const) {
      // Whichever of the two stops first; at the same number, the one that leaves it out.
      const bound = (facts: Facts) => {
        const [within, without] = [end, exclusive].map((k) => limitOf(facts, k, strongest));
        if (without === undefined) return within === undefined ? undefined : { at: within, end };
        const tighter = within === undefined || strongest(within, without) === without;
        return tighter ? { at: without, end: exclusive } : { at: within as number, end };
      };
      const [before, after] = [bound(a), bound(b)];
      if (after === undefined) continue;
      const tighter =
        before === undefined ||
        (before.at === after.at
          ? after.end === exclusive && before.end === end
          : strongest(before.at, after.at) === after.at);
      if (!tighter) continue;
      const other = before === undefined || before.end === after.end ? "" : `${before.end} `;
      found.push(this.#becomes(place, after.end, `${other}${shown(before?.at)}`, shown(after.at)));
    }
    const step = limitOf(b, "multipleOf", Math.max);
    const before = limitOf(a, "multipleOf", Math.max);
    const whole = before ?? (a.types.has("fraction") ? undefined : 1);
    if (step !== undefined && (whole === undefined || !Number.isInteger(whole / step))) {
      found.push(this.#becomes(place, "multipleOf", shown(before), shown(step)));
    }
    return found;
  }

  #limits(a: Facts, b: Facts, place: Place, least: string, most: string, floor = -Infinity) {
    const found: string[] = [];
    const [aLeast, bLeast] = [a, b].map((facts) => limitOf(facts, least, Math.max));
    if (bLeast !== undefined && bLeast > (aLeast ?? floor)) {
      found.push(this.#becomes(place, least, shown(aLeast), shown(bLeast)));
    }
    const [aMost, bMost] = [a, b].map((facts) => limitOf(facts, most, Math.min));
    if (bMost !== undefined && bMost < (aMost ?? Infinity)) {
      found.push(this.#becomes(place, most, shown(aMost), shown(bMost)));
    }
    return found;
  }

  #arrays(a: Facts, b: Facts, place: Place): string[] {
    const found: string[] = [];
    if (this.#accepts) {
      found.push(...this.#limits(a, b, place, "minItems", "maxItems", 0));
      const unique = (facts: Facts) => facts.parts.some(({ schema }) => schema["uniqueItems"]);
      if (unique(b) && !unique(a)) found.push(`${at(place)}: items must now be unique`);
    }
    const items = schemasOf(b, "items");
    if (items.length > 0 && limitOf(a, "maxItems", Math.min) !== 0) {
      found.push(...this.compare(schemasOf(a, "items"), items, beside(place, "[]")));
    }
    return found;
  }

  #objects(a: Facts, b: Facts, place: Place, whole: boolean): string[] {
    const found: string[] = [];
    for (const name of b.required) {
      if (a.required.has(name)) continue;
      // One that is gone is said once, below.
      if (!this.#accepts && !propertyOf(a, this.#sub, name).declared) continue;
      found.push(
        `${at(under(place, name))}: ${this.#accepts ? "is now required" : "may now be missing"}`,
      );
    }

    const names = new Set([...namesOf(a, this.#sub), ...namesOf(b, this.#sup)]);
    for (const name of names) {
      const here = under(place, name);
      const inA = propertyOf(a, this.#sub, name);
      const inB = propertyOf(b, this.#sup, name);
      if (inB.declared && !inA.declared && !this.#accepts) {
        const promised = !inB.schemas.some(({ schema }) => schema === false);
        if (promised) found.push(`${at(here)}: is no longer given`);
      } else if (this.#accepts && inA.declared && !inB.declared && inB.schemas.length === 0) {
        // An open object ignores a property it no longer knows: the file is read, without it.
        const possible = !inA.schemas.some(({ schema }) => schema === false);
        const elsewhere = namesOf(b, this.#sup, true).has(name); // in an alternative
        if (whole && possible && !elsewhere) found.push(`${at(here)}: is no longer read`);
      } else if (inB.declared || this.#accepts) {
        if (!inA.declared && inA.schemas.length === 0) continue; // see the head of this file
        found.push(...this.compare(inA.schemas, inB.schemas, here));
      }
    }

    // The names that neither lists.
    const unlistedA = propertyOf(a, this.#sub, null).schemas;
    const unlistedB = propertyOf(b, this.#sup, null).schemas;
    const closed = (schemas: readonly Located[]) => schemas.some(({ schema }) => schema === false);
    if (closed(unlistedB)) {
      if (this.#accepts && !closed(unlistedA)) {
        found.push(`${at(place)}: unknown properties are no longer accepted`);
      }
    } else if (unlistedB.length > 0 && !closed(unlistedA)) {
      found.push(...this.compare(unlistedA, unlistedB, beside(place, ".*")));
    }
    const patternsOf = (facts: Facts) =>
      facts.parts.flatMap(({ schema, file }) =>
        Object.entries((schema["patternProperties"] ?? {}) as Record<string, Schema>).map(
          ([pattern, schema]) => ({ pattern, located: { schema, file } }),
        ),
      );
    for (const { pattern, located } of patternsOf(b)) {
      const same = patternsOf(a).filter((one) => one.pattern === pattern);
      const before = same.length > 0 ? same.map((one) => one.located) : unlistedA;
      found.push(...this.compare(before, [located], beside(place, `.<${pattern}>`)));
    }

    if (!this.#accepts) return found;
    found.push(...this.#limits(a, b, place, "minProperties", "maxProperties", a.required.size));
    const nameRules = schemasOf(b, "propertyNames");
    if (nameRules.length > 0) {
      const ruled = schemasOf(a, "propertyNames");
      const listed = closed(unlistedA) && patternsOf(a).length === 0;
      const schema: Schema = listed ? { enum: [...namesOf(a, this.#sub)] } : { type: "string" };
      found.push(
        ...this.compare([...ruled, { schema, file: "" }], nameRules, beside(place, " (names)")),
      );
    }
    const needs = (facts: Facts) =>
      facts.parts.flatMap(({ schema }) =>
        Object.entries((schema["dependentRequired"] ?? {}) as Record<string, string[]>).flatMap(
          ([name, needed]) => needed.map((other) => [name, other] as const),
        ),
      );
    for (const [name, needed] of needs(b)) {
      const before = needs(a).some(([n, other]) => n === name && other === needed);
      if (!before && !a.required.has(needed)) {
        found.push(`${at(under(place, name))}: now needs ${needed} beside it`);
      }
    }
    return found;
  }

  /** `anyOf`, `oneOf`, `not`, `if` and the keywords compared as a whole. */
  #combined(a: Facts, b: Facts, place: Place): string[] {
    const found: string[] = [];
    for (const { schema, file } of b.parts) {
      for (const keyword of ["anyOf", "oneOf"] as const) {
        const list = ((schema[keyword] ?? []) as Schema[]).map((one) => ({ schema: one, file }));
        if (list.length === 0) continue;
        const whole = this.#oneOf(a.parts, list, keyword, place);
        // Each type, or each value, may follow an alternative of its own.
        const cases = whole.length === 0 ? [] : casesOf(a);
        const apart = cases.flatMap((one) =>
          this.#oneOf([...a.parts, { schema: one, file }], list, keyword, place),
        );
        found.push(...(cases.length > 1 && apart.length < whole.length ? apart : whole));
      }
      if (schema["not"] !== undefined && this.#accepts) {
        if (!this.#disjoint(a.parts, { schema: schema["not"] as Schema, file })) {
          found.push(`${at(place)}: now refuses ${shown(schema["not"])}`);
        }
      }
      if (schema["if"] !== undefined) found.push(...this.#conditions(a, { schema, file }, place));
      for (const keyword of AS_A_WHOLE) {
        if (schema[keyword] === undefined) continue;
        const pick = (one: Keywords) =>
          one[keyword] === undefined ? undefined : { [keyword]: one[keyword] };
        if (!this.#kept(a, file, pick, { [keyword]: schema[keyword] })) {
          found.push(`${at(place)}: ${keyword} changes: ${shown(schema[keyword])}`);
        }
      }
    }
    return found;
  }

  /** What keeps the documents of `sub` from following one alternative of a list (`oneOf`: only one). */
  #oneOf(sub: readonly Located[], list: readonly Located[], keyword: string, place: Place) {
    const tried = list.map((branch) => this.compare(sub, [branch], place, false));
    const match = tried.findIndex((problems) => problems.length === 0);
    if (match === -1) return fewest(tried);
    if (keyword === "anyOf" || !this.#accepts) return [];
    const second = list.findIndex((one, i) => i !== match && !this.#disjoint(sub, one));
    if (second === -1) return [];
    return [
      `${at(place)}: may now match two alternatives (${match + 1} and ${second + 1}), which is refused`,
    ];
  }

  /** Under the same condition, `then` and `else` each on its own; another condition is listed. */
  #conditions(a: Facts, b: { schema: Keywords; file: string }, place: Place): string[] {
    const part = (one: { schema: Keywords; file: string }, keyword: string): Located => ({
      schema: (one.schema[keyword] ?? true) as Schema,
      file: one.file,
    });
    const before = a.parts.find(
      (one) =>
        one.schema["if"] !== undefined &&
        this.#same(part(one, "if"), part(b, "if"), this.#sub, this.#sup),
    );
    if (before === undefined) {
      const { if: when, then, else: otherwise } = b.schema as Record<string, unknown>;
      return [`${at(place)}: if, then, else change: ${shown([when, then, otherwise])}`];
    }
    return (["then", "else"] as const).flatMap((keyword) =>
      this.compare(
        [part(before, keyword)],
        [part(b, keyword)],
        beside(place, ` [${keyword}]`),
        false,
      ),
    );
  }

  /** Whether one of the schemas of `a` has the same part. */
  #kept(a: Facts, file: string, pick: (one: Keywords) => Keywords | undefined, part: Keywords) {
    return a.parts.some((one) => {
      const own = pick(one.schema);
      return (
        own !== undefined &&
        this.#same({ schema: own, file: one.file }, { schema: part, file }, this.#sub, this.#sup)
      );
    });
  }

  /** Whether no document of `sub` can follow `other`, a schema of the sup side; false when unsure. */
  #disjoint(sub: readonly Located[], other: Located): boolean {
    const a = factsOf(sub, this.#sub);
    const b = factsOf([other], this.#sup);
    if (a.never || b.never) return true;
    if (![...a.types].some((atom) => b.types.has(atom))) return true;
    const refused = (values: readonly unknown[], facts: Facts) =>
      values.every(
        (value) =>
          !facts.types.has(atomOf(value)) ||
          facts.parts.some(({ schema }) => !followsLimits(value, schema)) ||
          (facts.values !== undefined &&
            !facts.values.some((expected) => isDeepStrictEqual(expected, value))),
      );
    if (a.values !== undefined && refused(a.values, b)) return true;
    if (b.values !== undefined && refused(b.values, a)) return true;
    for (const { schema, file } of b.parts) {
      for (const keyword of ["anyOf", "oneOf"] as const) {
        const list = schema[keyword] as Schema[] | undefined;
        if (list?.every((branch) => this.#disjoint(sub, { schema: branch, file }))) return true;
      }
    }
    // `sub` refuses a schema that holds every document of `other`.
    for (const { schema, file } of a.parts) {
      if (schema["not"] === undefined) continue;
      if (this.#inside(other, { schema: schema["not"] as Schema, file })) return true;
    }
    // A property that is there, and that the two want different.
    for (const name of new Set([...a.required, ...b.required])) {
      const inA = propertyOf(a, this.#sub, name).schemas;
      const inB = propertyOf(b, this.#sup, name).schemas;
      if (inA.some(({ schema }) => schema === false)) return true;
      if (inB.some((one) => this.#disjoint(inA, one))) return true;
    }
    return false;
  }

  /** Whether the documents of a schema of the sup side are all documents of one of the sub side. */
  #inside(sup: Located, sub: Located): boolean {
    if (this.#same(sub, sup, this.#sub, this.#sup)) return true;
    const turned = new Comparison(this.#sup, this.#sub, { side: "accepts" });
    return turned.compare([sup], [sub], { label: "", path: "" }, false).length === 0;
  }
}

/** The shortest list of differences; of two as short, the one of the same rank. */
function fewest(lists: readonly string[][], rank = 0): string[] {
  const least = Math.min(...lists.map((list) => list.length));
  const own = lists[rank];
  return own?.length === least ? own : (lists.find((list) => list.length === least) ?? []);
}

/** Each difference once. A property that an alternative refuses is not also one that is ignored. */
const unique = (list: readonly string[]): string[] => {
  const ignored = " is no longer read";
  return [...new Set(list)].filter(
    (one, _, all) =>
      !one.endsWith(ignored) ||
      !all.includes(`${one.slice(0, -ignored.length)} is no longer accepted`),
  );
};

/**
 * What breaks between two versions of a schema, one line each, the same line for the same break
 * from one run to the next. Empty when nothing does.
 */
export function compareSchemas(
  before: { readonly set: SchemaSet; readonly schema: Located },
  after: { readonly set: SchemaSet; readonly schema: Located },
  label: string,
  options: CompareOptions,
): string[] {
  const [sub, sup] = options.side === "accepts" ? [before, after] : [after, before];
  return new Comparison(before.set, after.set, options).compare([sub.schema], [sup.schema], {
    label,
    path: "",
  });
}
