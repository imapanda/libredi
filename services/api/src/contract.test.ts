import { openapi } from "@libredi/contracts/openapi";
import Ajv2020 from "ajv/dist/2020.js";
import type { RouteOptions } from "fastify";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { ROLES, type Role, roleAllows, type TokenEnvironment } from "./auth/roles.ts";
import { TokenService } from "./auth/service.ts";
import { COMPONENTS } from "./schemas.ts";

// The service checks itself against the contract it implements, contracts/openapi/api.yaml, as
// generated into @libredi/contracts/openapi: same routes, same schemas, conforming responses.

interface Contract {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, object> };
}
const contract = openapi as unknown as Contract;
const METHODS = ["get", "put", "post", "delete", "patch"];

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const SCHEMA_REF = "#/components/schemas/";

/**
 * Reduces a schema to its constraints, so that the contract and the JSON Schema Zod produces can
 * be compared: annotations and trivial defaults are dropped, references are inlined, Zod's
 * `anyOf: [X, null]` becomes `type: [X, "null"]`, the pattern Zod adds to `date-time` and `date`
 * goes, and so do the safe-integer bounds of z.int().
 */
function constraints(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(constraints);
  if (schema === null || typeof schema !== "object") return schema;
  const ref = schema["$ref"];
  if (typeof ref === "string" && ref.startsWith(SCHEMA_REF)) {
    return constraints(contractSchema(ref.slice(SCHEMA_REF.length)));
  }
  const anyOf = schema["anyOf"];
  if (
    Array.isArray(anyOf) &&
    anyOf.length === 2 &&
    JSON.stringify(anyOf[1]) === '{"type":"null"}'
  ) {
    const nonNull = constraints(anyOf[0] as Json) as Record<string, Json>;
    return { ...nonNull, type: [nonNull["type"] as Json, "null"] };
  }
  const result: Record<string, Json> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (["$schema", "title", "description", "examples", "default"].includes(key)) continue;
    if (key === "pattern" && ["date-time", "date"].includes(String(schema["format"]))) continue;
    if (key === "maximum" && value === Number.MAX_SAFE_INTEGER) continue;
    if (key === "minimum" && value === Number.MIN_SAFE_INTEGER) continue;
    if (key === "propertyNames" && JSON.stringify(value) === '{"type":"string"}') continue;
    if (key === "additionalProperties" && JSON.stringify(value) === "{}") continue;
    if (key === "required" && Array.isArray(value)) {
      if (value.length > 0) result[key] = [...value].sort();
      continue;
    }
    result[key] = constraints(value);
  }
  return result;
}

function contractSchema(name: string): Json {
  const schema = contract.components.schemas[name];
  if (schema === undefined) throw new Error(`components.schemas.${name} is not in the contract`);
  return schema as Json;
}

const fromZod = (schema: unknown, io: "input" | "output"): Json =>
  constraints(z.toJSONSchema(schema as z.ZodType, { target: "draft-2020-12", io }) as Json);

interface Parameter {
  name: string;
  in: string;
  required?: boolean;
  schema?: Json;
}
interface Operation {
  parameters?: Parameter[];
  requestBody?: { content?: Record<string, { schema?: Json }> };
  responses?: Record<string, { $ref?: string; content?: Record<string, { schema?: Json }> }>;
}
interface RouteSchemas {
  params?: unknown;
  querystring?: unknown;
  headers?: unknown;
  body?: unknown;
  response?: Record<string, unknown>;
}

/** The object schema Fastify validates for one kind of parameter, as the contract describes it. */
function parametersSchema(
  operation: Operation,
  location: string,
  strict: boolean,
): Json | undefined {
  const parameters = (operation.parameters ?? []).filter((parameter) => parameter.in === location);
  if (parameters.length === 0) return undefined;
  // Header names reach Fastify in lower case.
  const name = (parameter: Parameter) =>
    location === "header" ? parameter.name.toLowerCase() : parameter.name;
  return constraints({
    type: "object",
    properties: Object.fromEntries(
      parameters.map((parameter) => [name(parameter), parameter.schema ?? {}]),
    ),
    required: parameters.filter((parameter) => parameter.required).map(name),
    ...(strict ? { additionalProperties: false } : {}),
  });
}

describe("the routes of the api service are the operations of the contract", () => {
  const routes = new Map<string, RouteSchemas>();
  const app = buildApp({
    onRoute: (route: RouteOptions) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      for (const method of methods) {
        if (method !== "HEAD") {
          // OpenAPI path templates use {id}, Fastify uses :id.
          routes.set(
            `${method} ${route.url.replace(/:(\w+)/g, "{$1}")}`,
            (route.schema ?? {}) as RouteSchemas,
          );
        }
      }
    },
  });
  // Routes are declared in plugins: they exist once the application is ready.
  beforeAll(() => app.ready());

  const operations = Object.entries(contract.paths).flatMap(([path, item]) =>
    METHODS.filter((method) => method in item).map(
      (method) => [`${method.toUpperCase()} ${path}`, item[method] as Operation] as const,
    ),
  );

  it("declares exactly the routes of the contract", () => {
    expect([...routes.keys()].sort()).toEqual(operations.map(([name]) => name).sort());
  });

  describe.each(operations)("%s", (name, operation) => {
    const route = () => {
      const found = routes.get(name);
      if (found === undefined) throw new Error(`${name} is not a route of the service`);
      return found;
    };

    it("answers the statuses of the contract, each with its schema", () => {
      const documented = Object.entries(operation.responses ?? {}).filter(
        ([status]) => status !== "default",
      );
      const declared = route().response ?? {};
      expect(Object.keys(declared).sort()).toEqual(documented.map(([status]) => status).sort());
      for (const [status, response] of documented) {
        const json = response.content?.["application/json"];
        // A status without content (204) has no body to compare.
        if (json === undefined) continue;
        expect(fromZod(declared[status], "output"), `response ${status}`).toEqual(
          constraints(json.schema ?? {}),
        );
      }
    });

    it.each([
      ["params", "path", true],
      ["querystring", "query", true],
      ["headers", "header", false],
    ] as const)("validates %s as the contract describes them", (kind, location, strict) => {
      const expected = parametersSchema(operation, location, strict);
      const declared = route()[kind];
      if (expected === undefined) {
        expect(declared, `${kind} are not in the contract`).toBeUndefined();
      } else {
        expect(declared, `${kind} must be validated`).toBeDefined();
        expect(fromZod(declared, "input")).toEqual(expected);
      }
    });

    it("takes as a body only media types the api reads", () => {
      // Each media type other than JSON needs a parser of its own on its route: the intake takes
      // bytes (its scope reads any type), the mapping versions take YAML (configuration.test.ts).
      const others: Record<string, readonly string[]> = {
        "application/octet-stream": ["POST /messages"],
        "application/yaml": ["POST /mappings/{id}/versions"],
      };
      for (const type of Object.keys(operation.requestBody?.content ?? {})) {
        if (type === "application/json") continue;
        expect(others[type] ?? [], `${name} takes ${type}`).toContain(name);
      }
    });

    it("validates the request body as the contract describes it", () => {
      const json = operation.requestBody?.content?.["application/json"];
      const declared = route().body;
      if (json === undefined) {
        // No body, or bytes taken as they are (application/octet-stream).
        expect(declared).toBeUndefined();
      } else {
        expect(fromZod(declared, "input")).toEqual(constraints(json.schema ?? {}));
      }
    });
  });
});

describe("each route requires the role the contract declares", () => {
  const access = new Map<string, string>();
  const app = buildApp({
    onRoute: (route: RouteOptions) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      // Routes without a role are those of the public plugin, which has no authentication.
      for (const method of methods)
        access.set(`${method} ${route.url}`, route.config?.access ?? "public");
    },
  });
  beforeAll(() => app.ready());
  const operations = Object.entries(contract.paths).flatMap(([path, item]) =>
    METHODS.filter((method) => method in item).map((method) => {
      const operation = item[method] as { security?: unknown[]; "x-libredi-role"?: string };
      const expected = operation.security?.length === 0 ? "public" : operation["x-libredi-role"];
      return [`${method.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ":$1")}`, expected] as const;
    }),
  );

  it.each(operations)("%s: %s", (route, expected) => {
    expect(expected, "the contract must set security: [] or x-libredi-role").toBeDefined();
    expect(access.get(route)).toBe(expected);
  });
});

describe("each route acts only on the environments of its token (#274)", () => {
  interface Scoped {
    readonly method: string;
    readonly path: string;
    readonly inPath: boolean;
    readonly role: Role;
    /** The least role in production, when the contract sets a higher one there. */
    readonly productionRole: Role | undefined;
    readonly besides: readonly TokenEnvironment[];
  }
  // The operations that name an environment in their path or their query, as the contract says.
  const scoped: Scoped[] = Object.entries(contract.paths).flatMap(([path, item]) =>
    METHODS.filter((method) => method in item).flatMap((method) => {
      const operation = item[method] as {
        parameters?: { name: string; in: string }[];
        "x-libredi-role"?: Role;
        "x-libredi-production-role"?: Role;
        "x-libredi-environments"?: TokenEnvironment[];
        "x-libredi-environment-filter"?: boolean;
      };
      const parameter = operation.parameters?.find((p) => p.name === "environment");
      if (parameter === undefined || operation["x-libredi-environment-filter"] === true) return [];
      return [
        {
          method: method.toUpperCase(),
          path,
          inPath: parameter.in === "path",
          role: operation["x-libredi-role"] as Role,
          productionRole: operation["x-libredi-production-role"],
          besides: operation["x-libredi-environments"] ?? [],
        },
      ];
    }),
  );
  const SETS: readonly (readonly TokenEnvironment[])[] = [
    ["test"],
    ["production"],
    ["test", "production"],
  ];
  const tokens = new TokenService(new InMemoryTokenRepository());
  const app = buildApp({ tokens });
  const secrets = new Map<string, string>();
  beforeAll(async () => {
    for (const role of ROLES) {
      for (const set of SETS) {
        const created = await tokens.create({ name: `${role} ${set}`, role, environments: set });
        secrets.set(`${role} ${set}`, created.secret);
      }
    }
  });

  it("covers the configuration, the messages, the alerts and the connection tests", () => {
    const paths = new Set(scoped.map((operation) => operation.path));
    for (const path of [
      "/messages",
      "/environments/{environment}/endpoints",
      "/environments/{environment}/flows/{id}/promotion",
      "/environments/{environment}/alert-settings",
      "/environments/{environment}/endpoints/{id}/test",
    ]) {
      expect(paths, path).toContain(path);
    }
  });

  it("refuses with 403 what the role or the environments of the token do not allow, and only that", async () => {
    const wrong: string[] = [];
    for (const operation of scoped) {
      for (const environment of ["test", "production"] as const) {
        const path = operation.path.replace("{environment}", environment).replace(/\{\w+\}/g, "x");
        const url = operation.inPath ? path : `${path}?environment=${environment}`;
        const needed = new Set([environment, ...operation.besides]);
        for (const role of ROLES) {
          for (const set of SETS) {
            const least =
              environment === "production" && operation.productionRole !== undefined
                ? operation.productionRole
                : operation.role;
            const allowed = roleAllows(role, least) && [...needed].every((e) => set.includes(e));
            const response = await app.inject({
              method: operation.method as "GET",
              url,
              headers: { authorization: `Bearer ${secrets.get(`${role} ${set}`)}` },
            });
            if ((response.statusCode === 403) === allowed) {
              wrong.push(`${operation.method} ${url} as ${role} of ${set}: ${response.statusCode}`);
            }
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("lets an admin see and revoke only the tokens whose every environment it has", async () => {
    const wrong: string[] = [];
    for (const by of SETS) {
      const admin = secrets.get(`admin ${by}`) as string;
      const listed = (
        await app.inject({ url: "/tokens", headers: { authorization: `Bearer ${admin}` } })
      ).json().items as { name: string; environments: TokenEnvironment[] }[];
      for (const target of SETS) {
        const covered = target.every((environment) => by.includes(environment));
        const seen = listed.some((token) => token.name === `operator ${target}`);
        if (seen !== covered) wrong.push(`admin of ${by} ${seen ? "sees" : "misses"} ${target}`);
        // A token of its own to revoke, so that the shared ones stay.
        const created = await tokens.create({
          name: `victim ${by}/${target}`,
          role: "viewer",
          environments: target,
        });
        const revoked = await app.inject({
          method: "DELETE",
          url: `/tokens/${created.token.id}`,
          headers: { authorization: `Bearer ${admin}` },
        });
        if ((revoked.statusCode === 204) !== covered) {
          wrong.push(`admin of ${by} revoking a token of ${target}: ${revoked.statusCode}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe.each(Object.entries(COMPONENTS))("the Zod schema %s", (name, schema) => {
  it("has the constraints of the contract's schema", () => {
    expect(fromZod(schema, "output")).toEqual(constraints(contractSchema(name)));
  });
});

describe("responses conform to the contract", () => {
  // The whole contract is one schema document, so that references between components resolve.
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  ajv.addSchema(openapi as object, "contract");
  const validate = (name: string, body: unknown) => {
    contractSchema(name);
    const check = ajv.compile({ $ref: `contract#/components/schemas/${name}` });
    expect(check(body), JSON.stringify(check.errors)).toBe(true);
  };

  it("GET /healthz returns a Health document", async () => {
    validate("Health", (await buildApp().inject("/healthz")).json());
  });

  it("GET /readyz returns a Readiness document, ready or not", async () => {
    const up = buildApp({ readiness: { database: async () => {} } });
    const down = buildApp({
      readiness: {
        database: async () => {
          throw new Error("down");
        },
      },
    });
    validate("Readiness", (await up.inject("/readyz")).json());
    validate("Readiness", (await down.inject("/readyz")).json());
  });

  it("errors are Problem documents", async () => {
    const response = await buildApp().inject("/missing");
    expect(response.headers["content-type"]).toMatch(/^application\/problem\+json/);
    validate("Problem", response.json());
  });

  it("every response carries an X-Request-Id that the contract accepts", async () => {
    const response = await buildApp().inject("/healthz");
    expect(response.headers["x-request-id"]).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
  });
});
