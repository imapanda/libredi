import { closest } from "./explain.ts";

/*
 * What is known of a value before any document is read: the names an object may have, and the kind
 * of a leaf. The lint follows the paths of an expression on it. What is not known is `undefined`,
 * and nothing is ever said of it.
 */

export type Kind = "text" | "number" | "boolean" | "object";

export interface Shape {
  readonly kind: Kind | undefined;
  /** It is a value of the document, as it is there, and not one that an expression computes. */
  readonly read: boolean;
  /** What a property gives: its shape, `"none"` when there is never one, undefined when not known. */
  child(name: string): Shape | "none" | undefined;
  /** The name that was probably meant by one that does not exist. */
  nearest(name: string): string | undefined;
  /** A document may leave it out. Undefined when that is not known. */
  readonly optional?: boolean;
  /** What this is, for a message: `a canonical order`, `a segment`. */
  readonly label: string;
  /** Why a literal value is not one of this leaf, or undefined when it is or is not known. */
  refuses?(value: string | number | boolean): string | undefined;
}

/** A JSON Schema, as far as it is read here. */
export interface Schema {
  readonly $id?: string;
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, Schema>>;
  readonly title?: string;
  readonly type?: string;
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly pattern?: string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | Schema;
  readonly items?: Schema;
}

const KINDS: Readonly<Record<string, Kind>> = {
  string: "text",
  number: "number",
  integer: "number",
  boolean: "boolean",
  object: "object",
};

/** The last words of a path to a schema, such as `common.schema.json`. */
const fileOf = (id: string): string => id.slice(id.lastIndexOf("/") + 1);

/**
 * The shape that a JSON Schema describes. A list has the shape of its items: JSONata goes through
 * a list by itself. `others` are the schemas its references name, by their `$id`.
 */
export function schemaShape(root: Schema, others: readonly Schema[], label: string): Shape {
  const files = new Map([root, ...others].map((schema) => [fileOf(schema.$id ?? ""), schema]));
  const shapeOf = (schema: Schema, base: Schema, name: string): Shape | undefined => {
    if (schema.$ref !== undefined) {
      const [file, path = ""] = schema.$ref.split("#");
      const document = file ? files.get(fileOf(file)) : base;
      const target = document?.$defs?.[path.replace("/$defs/", "")];
      return target === undefined || document === undefined
        ? undefined
        : shapeOf(target, document, name);
    }
    if (schema.type === "array" && schema.items !== undefined) {
      return shapeOf(schema.items, base, name);
    }
    const values = schema.const !== undefined ? [schema.const] : schema.enum;
    const kind = KINDS[schema.type ?? typeof values?.[0]];
    const { properties } = schema;
    const closed = properties !== undefined && schema.additionalProperties === false;
    return {
      read: true,
      kind: kind ?? (properties === undefined ? undefined : "object"),
      label: name,
      child(child) {
        const found = properties?.[child];
        if (found !== undefined) {
          const shape = shapeOf(found, base, `${child} of ${name}`);
          return shape && { ...shape, optional: schema.required?.includes(child) !== true };
        }
        const leaf = kind !== undefined && kind !== "object";
        return closed || leaf ? "none" : undefined;
      },
      nearest: (child) => closest(child, Object.keys(properties ?? {})),
      refuses(value) {
        if (values !== undefined && !values.includes(value)) {
          const shown = values.map((known) => JSON.stringify(known)).join(", ");
          return `it is one of ${shown}`;
        }
        if (typeof value === "string" && schema.pattern !== undefined) {
          // A pattern of our own contract, on a literal of the mapping.
          if (!new RegExp(schema.pattern, "u").test(value)) {
            return `it must match ${schema.pattern}`;
          }
        }
        return undefined;
      },
    };
  };
  return shapeOf(root, root, label) as Shape;
}

const leaf = (label: string): Shape => ({
  read: true,
  kind: "text",
  label,
  child: () => "none",
  nearest: () => undefined,
});

const unknownObject = (label: string): Shape => ({
  read: true,
  kind: "object",
  label,
  child: () => undefined,
  nearest: () => undefined,
});

/** The names of a level of an EDIFACT message, and what is under each. */
function level(label: string, names: RegExp, under: (name: string) => Shape): Shape {
  return {
    read: true,
    kind: "object",
    label,
    child: (name) => (names.test(name) ? under(name) : "none"),
    nearest(name) {
      // A name in the other case, or another letter for the same place: `E1`, `c1` for `e1`.
      for (const candidate of [name.toUpperCase(), name.toLowerCase()]) {
        if (candidate !== name && names.test(candidate)) return candidate;
      }
      return undefined;
    },
  };
}

/**
 * The names of an EDIFACT message as the parser lays it out (contracts/mapping, "EDIFACT
 * messages"): groups `SG2`, segments `NAD`, elements `e2`, components `c1`. Which ones a message of
 * a type has is in the registry, which a mapping file does not hold: only the form is known.
 */
export function edifactShape(): Shape {
  const element = (label: string): Shape => ({
    // A simple element is a text, a composite an object: the registry knows which.
    ...level(label, /^c[1-9]\d*$/, (name) => leaf(`component ${name} of ${label}`)),
    kind: undefined,
  });
  const segment = (tag: string): Shape =>
    level(`the segment ${tag}`, /^e[1-9]\d*$/, (name) => element(`element ${name} of ${tag}`));
  const group = (label: string): Shape =>
    level(label, /^(?:SG[1-9]\d*|[A-Z][A-Z0-9]{2})(?:_\d+)?$/, (name) =>
      /^SG\d/.test(name) ? group(`the group ${name}`) : segment(name),
    );
  const message = group("an EDIFACT message");
  return {
    ...message,
    child: (name) =>
      name === "interchange" || name === "message" ? unknownObject(name) : message.child(name),
  };
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The letters and digits of a name: `order_number`, `orderNumber` and `Order Number` are one. */
const lettersOf = (name: string): string => name.replace(/[\s_.-]/g, "").toLowerCase();

/** Whether two names are one written in two ways, or with two letters swapped. */
function alike(a: string, b: string): boolean {
  const [x, y] = [lettersOf(a), lettersOf(b)];
  if (x === y) return x !== "";
  if (x.length !== y.length) return false;
  const i = [...x].findIndex((letter, at) => letter !== y[at]);
  const swapped = `${x.slice(0, i)}${x[i + 1] ?? ""}${x[i]}${x.slice(i + 2)}`;
  // `line12` and `line21` are two names.
  return swapped === y && /[a-z]{2}/.test(x.slice(i, i + 2));
}

/**
 * The names seen in samples, where nothing else describes the input. A name that no sample has may
 * still be one of a real document, and so may one that looks like another (`payeeIban` beside
 * `payeeGln`, `address2` beside `address1`): it is "none" only when it is another name of the
 * samples written in another way.
 */
export function sampleShape(samples: readonly unknown[], label: string): Shape {
  const objects = samples.flat(8).filter(isRecord);
  const names = new Set(objects.flatMap((sample) => Object.keys(sample)));
  const nearest = (name: string) => [...names].find((known) => alike(name, known));
  return {
    read: true,
    kind: undefined,
    label,
    nearest,
    child(name) {
      if (!names.has(name)) return nearest(name) === undefined ? undefined : "none";
      return sampleShape(
        objects.filter((sample) => Object.hasOwn(sample, name)).map((sample) => sample[name]),
        `${name} of ${label}`,
      );
    },
  };
}
