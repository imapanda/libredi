import { type CompareOptions, compareSchemas } from "./json-schema.ts";
import { type Located, type Schema, SchemaSet } from "./schema.ts";

/*
 * Compares two versions of an OpenAPI 3.1 document and lists what breaks for a client of the earlier
 * one: a script, a generated client, an assistant's tool. The bodies and parameters of the requests
 * are compared as what the service accepts, the answers as what it gives (json-schema.ts).
 *
 * Besides what OpenAPI says, the access rules of Libredi's contract (`x-libredi-role` and the like,
 * contracts/openapi/api.yaml): a token that could call an operation and no longer can is a break.
 */

type Json = Record<string, unknown>;
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
const ROLES = ["viewer", "operator", "admin"];

interface Parameter {
  readonly name: string;
  readonly in: string;
  readonly required?: boolean;
  readonly schema?: Schema;
  readonly style?: string;
  readonly explode?: boolean;
  /** Which part of the address a path parameter is: its name is not in the address. */
  readonly position?: number;
}
interface Body {
  readonly required?: boolean;
  readonly content?: Record<string, { schema?: Schema }>;
  readonly headers?: Record<string, { required?: boolean; schema?: Schema }>;
}

/** One version of a document, its references resolved on demand. */
class Document {
  readonly raw: Json;
  readonly schemas: SchemaSet;
  /** The operations by method and path, the names of the path parameters left out. */
  readonly operations = new Map<
    string,
    { title: string; operation: Json; parameters: Parameter[] }
  >();

  constructor(raw: Json) {
    this.raw = raw;
    this.schemas = new SchemaSet(new Map([["", raw]]));
    for (const [path, item] of Object.entries((raw["paths"] ?? {}) as Record<string, Json>)) {
      for (const method of METHODS) {
        const operation = item[method] as Json | undefined;
        if (operation === undefined) continue;
        const title = `${method.toUpperCase()} ${path}`;
        // `/messages/{id}` is the same address as `/messages/{messageId}`.
        const key = `${method} ${path.replace(/\{[^}]*\}/g, "{}")}`;
        const shared = (item["parameters"] ?? []) as Json[];
        const own = ((operation["parameters"] ?? []) as Json[]).map((one) => this.part(one));
        const names = new Set(own.map((one) => `${one["in"]} ${one["name"]}`));
        const inherited = shared
          .map((one) => this.part(one))
          .filter((one) => !names.has(`${one["in"]} ${one["name"]}`));
        const places = [...path.matchAll(/\{([^}]*)\}/g)].map((match) => match[1]);
        this.operations.set(key, {
          title,
          operation,
          parameters: ([...inherited, ...own] as unknown as Parameter[]).map((one) =>
            one.in === "path" ? { ...one, position: places.indexOf(one.name) } : one,
          ),
        });
      }
    }
  }

  /** A part of the document (a parameter, a response), through its `$ref`. */
  part(value: unknown): Json {
    let part = value as Json;
    while (typeof part["$ref"] === "string") {
      part = this.schemas.resolve(part["$ref"], "").schema as Json;
    }
    return part;
  }

  /** What a client sends for a scheme: how, and under which name. */
  scheme(name: string): string {
    const components = (this.raw["components"] ?? {}) as Record<string, Json>;
    const scheme = this.part(components["securitySchemes"]?.[name] ?? {});
    return ["type", "scheme", "in", "name"].map((key) => scheme[key] ?? "-").join(" ");
  }

  /** The schemes one of which must be satisfied; empty: no authentication. */
  security(operation: Json): string[] {
    const security = (operation["security"] ?? this.raw["security"] ?? []) as Json[];
    if (security.some((one) => Object.keys(one).length === 0)) return [];
    return security.map((one) => Object.keys(one).sort().join("+")).sort();
  }
}

/** What breaks between two versions of an OpenAPI document, one line each, as `compareSchemas`. */
export function compareOpenApi(beforeRaw: unknown, afterRaw: unknown, name: string): string[] {
  const before = new Document(beforeRaw as Json);
  const after = new Document(afterRaw as Json);
  const found: string[] = [];

  const schema = (
    where: string,
    side: CompareOptions["side"],
    one: Schema | undefined,
    other: Schema | undefined,
  ) => {
    const located = (value: Schema | undefined): Located => ({ schema: value ?? true, file: "" });
    found.push(
      ...compareSchemas(
        { set: before.schemas, schema: located(one) },
        { set: after.schemas, schema: located(other) },
        where,
        {
          side,
          // A component is compared once for the requests and once for the answers that use it.
          label: (_, component) =>
            `${name}: ${side === "accepts" ? "request" : "response"} ${component}`,
        },
      ),
    );
  };
  /** The media types of a body: none may go, and each keeps its schema. */
  const content = (where: string, side: CompareOptions["side"], one: Body, other: Body) => {
    for (const [type, { schema: given }] of Object.entries(one.content ?? {})) {
      const now = other.content?.[type];
      if (now === undefined) found.push(`${where}: ${type} is removed`);
      else schema(`${where}:`, side, given, now.schema);
    }
  };

  for (const [key, { title, operation, parameters }] of before.operations) {
    const where = `${name}: ${title}`;
    const now = after.operations.get(key);
    if (now === undefined) {
      found.push(`${where}: is removed`);
      continue;
    }
    if (operation["operationId"] !== now.operation["operationId"]) {
      found.push(
        `${where}: operationId ${operation["operationId"]} becomes ${now.operation["operationId"]}`,
      );
    }

    for (const parameter of parameters) {
      const same = (one: Parameter) => one.in === parameter.in && nameOf(one) === nameOf(parameter);
      const kept = now.parameters.find(same);
      const what = `${where}: ${parameter.in} parameter ${parameter.name}`;
      if (kept === undefined) {
        found.push(`${what}: is removed`);
        continue;
      }
      if (kept.required && !parameter.required) found.push(`${what}: is now required`);
      // How a list is written in the address.
      const form = ({ style, explode }: Parameter) => `${style ?? "-"} ${explode ?? "-"}`;
      if (form(parameter) !== form(kept)) found.push(`${what}: style or explode changes`);
      schema(what, "accepts", parameter.schema, kept.schema);
    }
    for (const added of now.parameters) {
      const known = parameters.some((one) => one.in === added.in && nameOf(one) === nameOf(added));
      if (!known && added.required && added.in !== "path") {
        found.push(`${where}: ${added.in} parameter ${added.name}: is added and required`);
      }
    }

    const sent = before.part(operation["requestBody"] ?? {}) as Body;
    const taken = after.part(now.operation["requestBody"] ?? {}) as Body;
    if (taken.required && !sent.required) found.push(`${where}: request body: is now required`);
    content(`${where}: request body`, "accepts", sent, taken);

    const answers = (operation["responses"] ?? {}) as Json;
    const given = (now.operation["responses"] ?? {}) as Json;
    for (const [status, value] of Object.entries(answers)) {
      const what = `${where}: response ${status}`;
      if (given[status] === undefined) {
        found.push(`${what}: is removed`);
        continue;
      }
      const [one, other] = [before.part(value) as Body, after.part(given[status]) as Body];
      content(what, "gives", one, other);
      for (const [header, described] of Object.entries(one.headers ?? {})) {
        const kept = other.headers?.[header];
        if (kept === undefined) found.push(`${what}: header ${header} is removed`);
        else if (described.required && !kept.required) {
          found.push(`${what}: header ${header} may now be missing`);
        }
        if (kept !== undefined) {
          schema(`${what}: header ${header}`, "gives", described.schema, kept.schema);
        }
      }
    }
    found.push(...access(where, [before, operation], [after, now.operation]));
  }
  const schemes = Object.keys(
    ((before.raw["components"] ?? {}) as Record<string, Json>)["securitySchemes"] ?? {},
  );
  for (const scheme of schemes) {
    const [one, other] = [before.scheme(scheme), after.scheme(scheme)];
    if (one !== other) found.push(`${name}: authentication ${scheme}: ${one} becomes ${other}`);
  }
  return [...new Set(found)];
}

/** A parameter as it is compared: a header has no case, and a part of the address no name. */
const nameOf = ({ in: where, name, position }: Parameter): string =>
  where === "path" ? String(position) : where === "header" ? name.toLowerCase() : name;

/** What a token needs to call an operation: more of it is a break. */
function access(
  where: string,
  [before, one]: readonly [Document, Json],
  [after, other]: readonly [Document, Json],
): string[] {
  const found: string[] = [];
  const [schemes, now] = [before.security(one), after.security(other)];
  if (now.length > 0 && (schemes.length === 0 || schemes.some((s) => !now.includes(s)))) {
    found.push(
      `${where}: authentication ${schemes.join(" or ") || "none"} becomes ${now.join(" or ")}`,
    );
  }
  const rank = (operation: Json, rule: string) => ROLES.indexOf(String(operation[rule]));
  const least = "x-libredi-role";
  if (rank(other, least) > rank(one, least)) {
    found.push(`${where}: ${least} ${one[least] ?? "none"} becomes ${other[least]}`);
  }
  // The role in production, when the contract gives one, stands above the role of everywhere.
  for (const rule of ["x-libredi-production-role", "x-libredi-role-in-production"]) {
    const earlier = Math.max(rank(one, rule), rank(one, least));
    if (rank(other, rule) > Math.max(earlier, rank(other, least))) {
      found.push(`${where}: ${rule} ${ROLES[earlier] ?? "none"} becomes ${other[rule]}`);
    }
  }
  const environments = (operation: Json) =>
    [operation["x-libredi-environments"] ?? []].flat() as string[];
  for (const environment of environments(other)) {
    if (!environments(one).includes(environment)) {
      found.push(`${where}: now needs a token of the environment ${environment}`);
    }
  }
  return found;
}
