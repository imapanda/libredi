import type { FormatValue } from "@libredi/erp-formats";

/*
 * What is known of a document before there is one: from the mapping that gives it, or from the
 * schema of a canonical document. A format that names a value which is not there reads or writes
 * nothing, and no file says so.
 */

/** What is known of a value: the names it holds, the items of its list, or nothing (undefined). */
export type Shape =
  | { readonly names: ReadonlyMap<string, () => Shape> }
  | { readonly items: () => Shape }
  | undefined;

interface MappingField {
  readonly expression?: string;
  readonly forEach?: string;
  readonly fields?: Readonly<Record<string, MappingField>>;
}

/** The shape of what a mapping gives. An expression may give an object, of which nothing is known. */
export function shapeOfMapping(fields: Readonly<Record<string, MappingField>>): Shape {
  const names = new Map<string, () => Shape>();
  for (const [name, field] of Object.entries(fields)) {
    names.set(name, () => {
      if (field.fields === undefined) return undefined;
      const inner = shapeOfMapping(field.fields);
      return field.forEach === undefined ? inner : { items: () => inner };
    });
  }
  return { names };
}

export interface Schema {
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, Schema>>;
  readonly type?: unknown;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly additionalProperties?: unknown;
  readonly items?: Schema;
}

/**
 * The shape that a canonical schema describes. `common` is common.schema.json, which the others
 * refer to. What is not a closed object, a list or a plain value is not known.
 */
export function shapeOfSchema(schema: Schema, common: Schema, root: Schema = schema): Shape {
  if (schema.$ref !== undefined) {
    const [file, name] = schema.$ref.split("#/$defs/");
    const home = file === "" ? root : file === "common.schema.json" ? common : undefined;
    const target = name === undefined ? undefined : home?.$defs?.[name];
    return target === undefined ? undefined : shapeOfSchema(target, common, home);
  }
  if (schema.type === "array") {
    const { items } = schema;
    return items && { items: () => shapeOfSchema(items, common, root) };
  }
  if (schema.type === "object" && schema.additionalProperties === false) {
    const names = new Map<string, () => Shape>();
    for (const [name, property] of Object.entries(schema.properties ?? {})) {
      names.set(name, () => shapeOfSchema(property, common, root));
    }
    return { names };
  }
  return typeof schema.type === "string" && schema.type !== "object"
    ? { names: new Map() }
    : undefined;
}

/** Where a value is not in a shape: the path up to the name that is missing, and the names there. */
export interface Missing {
  readonly path: string;
  readonly names: readonly string[];
}

/** Looks for a value of a format in the shape of its documents; undefined when it may be there. */
export function missingIn(shape: Shape, { sources, field }: FormatValue): Missing | undefined {
  let here = shape;
  let path = "";
  const steps = [
    ...sources.map((source) => ({ at: source, list: true })),
    { at: field, list: false },
  ];
  for (const { at, list } of steps) {
    for (const name of at.split(".")) {
      // A list where the format expects one value, or the other way round, is an error of its own
      // when the file is written.
      if (here === undefined || !("names" in here)) return undefined;
      const next = here.names.get(name);
      path = path === "" ? name : `${path}.${name}`;
      if (next === undefined) return { path, names: [...here.names.keys()] };
      here = next();
    }
    if (!list) return undefined;
    if (here === undefined || !("items" in here)) return undefined;
    here = here.items();
    path = `${path}[]`;
  }
  return undefined;
}
