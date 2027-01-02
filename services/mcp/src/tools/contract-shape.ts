import { z } from "zod";

/*
 * Shapes of arguments made from the JSON Schemas of contracts/, when the service starts: an argument
 * that is a document of a contract (the ERP format of a flow, its envelope) takes what the contract
 * takes, and follows it when it changes. A copy here would refuse what the contract gains.
 *
 * It reads the keywords those schemas use to give names, kinds and bounds. One it does not read
 * (`not`, `oneOf` beside properties, `dependentRequired`) is left out: the shape is then looser than
 * the contract, never stricter, and what checks the document has the last word.
 */

export interface JsonSchema {
  readonly $id?: string;
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, JsonSchema>>;
  readonly description?: string;
  readonly type?: string | readonly string[];
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchema;
  readonly unevaluatedProperties?: boolean | JsonSchema;
  readonly propertyNames?: JsonSchema;
  readonly items?: JsonSchema;
  readonly oneOf?: readonly JsonSchema[];
  readonly anyOf?: readonly JsonSchema[];
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly minimum?: number;
  readonly maximum?: number;
}

/** Characters of a description kept: its first sentence, when it is short. */
const SENTENCE = 100;

function described<T extends z.ZodType>(shape: T, { description }: JsonSchema): T {
  const sentence = /^.*?\.(?= |$)/.exec(description ?? "")?.[0] ?? description;
  return sentence === undefined || sentence.length > SENTENCE ? shape : shape.describe(sentence);
}

const literal = (value: unknown) => z.literal(value as z.core.util.Literal);

/** A document with the others its references name, by the file names they are written with. */
export class Contract {
  readonly #documents: Readonly<Record<string, JsonSchema>>;
  /** What a reference gives, once: a definition may hold itself. */
  readonly #known = new Map<JsonSchema, z.ZodType>();

  /** `documents`, by file name, such as `{"csv.schema.json": …}`. */
  constructor(documents: Readonly<Record<string, unknown>>) {
    this.#documents = documents as Readonly<Record<string, JsonSchema>>;
  }

  /** The shape of a document, or of a part of it: `flow.schema.json#/properties/envelope`. */
  shape(reference: string): z.ZodType {
    const [schema, file] = this.#find(reference, "");
    return this.#shape(schema, file);
  }

  #find(reference: string, from: string): [JsonSchema, string] {
    const [name, pointer = ""] = reference.split("#");
    const file = name === "" || name === undefined ? from : name;
    let found: unknown = this.#documents[file];
    for (const step of pointer.split("/").filter((part) => part !== "")) {
      found = (found as Readonly<Record<string, unknown>> | undefined)?.[step];
    }
    if (found === undefined) throw new Error(`no contract at ${reference}, asked from ${from}`);
    return [found as JsonSchema, file];
  }

  #shape(schema: JsonSchema, file: string): z.ZodType {
    const known = this.#known.get(schema);
    if (known !== undefined) return known;
    // For a definition that holds itself, until it is made.
    this.#known.set(
      schema,
      z.lazy(() => this.#known.get(schema) as z.ZodType),
    );
    const made = described(this.#made(schema, file), schema);
    const name = this.#named(schema, file);
    // A definition of the contract is listed once, under its name, wherever it is referred to: what
    // describes a file in XML or JSON takes the same field at each of its levels.
    const shape = name === undefined ? made : made.meta({ id: name });
    this.#known.set(schema, shape);
    return shape;
  }

  /** The name a definition of `$defs` is listed under: `json.field` of json.schema.json. */
  #named(schema: JsonSchema, file: string): string | undefined {
    const definitions = Object.entries(this.#documents[file]?.$defs ?? {});
    const name = definitions.find(([, definition]) => definition === schema)?.[0];
    return name === undefined ? undefined : `${file.replace(/\.schema\.json$/, "")}.${name}`;
  }

  #made(schema: JsonSchema, file: string): z.ZodType {
    if (schema.$ref !== undefined) {
      const [target, where] = this.#find(schema.$ref, file);
      // A reference with more of an object beside it: one object of both.
      const more = [schema.properties, schema.required, schema.unevaluatedProperties];
      if (more.some((keyword) => keyword !== undefined)) return this.#object(schema, file);
      return this.#shape(target, where);
    }
    if (schema.const !== undefined) return literal(schema.const);
    if (schema.enum !== undefined) return z.literal(schema.enum as z.core.util.Literal[]);
    if (Array.isArray(schema.type)) {
      const [first, ...others] = (schema.type as readonly string[]).map((type) =>
        this.#made({ ...schema, type }, file),
      );
      return others.reduce<z.ZodType>((all, one) => z.union([all, one]), first as z.ZodType);
    }
    const any = schema.oneOf ?? schema.anyOf;
    if (schema.type === undefined && schema.properties === undefined && any !== undefined) {
      return z.union(any.map((one) => this.#shape(one, file)) as [z.ZodType, ...z.ZodType[]]);
    }
    switch (schema.type) {
      case "string": {
        const { minLength, maxLength, pattern } = schema;
        let text = z.string();
        if (minLength !== undefined) text = text.min(minLength);
        if (maxLength !== undefined) text = text.max(maxLength);
        return pattern === undefined ? text : text.regex(new RegExp(pattern, "u"));
      }
      case "integer":
      case "number": {
        let number: z.ZodNumber = schema.type === "integer" ? z.int() : z.number();
        if (schema.minimum !== undefined) number = number.min(schema.minimum);
        if (schema.maximum !== undefined) number = number.max(schema.maximum);
        return number;
      }
      case "boolean":
        return z.boolean();
      case "null":
        return z.null();
      case "array": {
        const { items, minItems, maxItems } = schema;
        let list = z.array(items === undefined ? z.unknown() : this.#shape(items, file));
        if (minItems !== undefined) list = list.min(minItems);
        if (maxItems !== undefined) list = list.max(maxItems);
        return list;
      }
      case "object":
        return this.#object(schema, file);
      default:
        return schema.properties === undefined ? z.unknown() : this.#object(schema, file);
    }
  }

  #object(schema: JsonSchema, file: string): z.ZodType {
    const values = schema.additionalProperties;
    if (schema.properties === undefined && typeof values === "object") {
      const names = schema.propertyNames;
      const value = this.#shape(values, file);
      if (names === undefined) return z.record(z.string(), value);
      const key = this.#shape({ type: "string", ...names }, file) as never;
      // Of a list of names, those that are there: zod asks for all of them otherwise.
      return names.enum === undefined ? z.record(key, value) : z.partialRecord(key, value);
    }
    const properties: Record<string, z.ZodType> = {};
    const required = new Set<string>();
    for (const [part, where] of this.#parts(schema, file)) {
      for (const [name, property] of Object.entries(part.properties ?? {})) {
        properties[name] = this.#shape(property, where);
      }
      for (const name of part.required ?? []) required.add(name);
    }
    const shape = Object.fromEntries(
      Object.entries(properties).map(([name, type]) => [
        name,
        required.has(name) ? type : type.optional(),
      ]),
    );
    const closed = schema.additionalProperties === false || schema.unevaluatedProperties === false;
    return closed ? z.strictObject(shape) : z.looseObject(shape);
  }

  /** An object and those it refers to, the furthest first: the nearest says the last word. */
  #parts(schema: JsonSchema, file: string): [JsonSchema, string][] {
    if (schema.$ref === undefined) return [[schema, file]];
    const [target, where] = this.#find(schema.$ref, file);
    return [...this.#parts(target, where), [schema, file]];
  }
}
