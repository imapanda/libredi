import { openapi } from "@libredi/contracts/openapi";
import Ajv2020 from "ajv/dist/2020.js";
import type { RouteOptions } from "fastify";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp } from "./app.ts";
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
 * `anyOf: [X, null]` becomes `type: [X, "null"]`, and the pattern Zod adds to `date-time` goes.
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
    if (key === "pattern" && schema["format"] === "date-time") continue;
    // z.int() states the safe-integer range, which JSON numbers of the contract imply.
    if (key === "maximum" && value === Number.MAX_SAFE_INTEGER) continue;
    if (key === "minimum" && value === Number.MIN_SAFE_INTEGER) continue;
    if (["$schema", "title", "description", "examples", "default"].includes(key)) continue;
    if (key === "propertyNames" && JSON.stringify(value) === '{"type":"string"}') continue;
    if (key === "additionalProperties" && JSON.stringify(value) === "{}") continue;
    if (key === "required" && Array.isArray(value)) {
      result[key] = [...value].sort();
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

describe("the routes of the api service are the operations of the contract", () => {
  const routes: string[] = [];
  const app = buildApp({
    onRoute: (route: RouteOptions) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      for (const method of methods) {
        if (method !== "HEAD") routes.push(`${method} ${route.url}`);
      }
    },
  });
  // Routes declared in plugins (the intake has its own scope) exist once the app is ready.
  beforeAll(() => app.ready());
  const operations = Object.entries(contract.paths).flatMap(([path, item]) =>
    METHODS.filter((method) => method in item).map((method) => `${method.toUpperCase()} ${path}`),
  );

  it("declares exactly the routes of the contract", () => {
    // OpenAPI path templates use {id}, Fastify uses :id.
    const normalized = routes.map((route) => route.replace(/:(\w+)/g, "{$1}"));
    expect(normalized.sort()).toEqual(operations.sort());
  });
});

describe("each route requires the role the contract declares", () => {
  const access = new Map<string, string | undefined>();
  const app = buildApp({
    onRoute: (route: RouteOptions) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      for (const method of methods) access.set(`${method} ${route.url}`, route.config?.access);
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

describe.each(Object.entries(COMPONENTS))("the Zod schema %s", (name, schema) => {
  it("has the constraints of the contract's schema", () => {
    const fromZod = z.toJSONSchema(schema, { target: "draft-2020-12", io: "output" }) as Json;
    expect(constraints(fromZod)).toEqual(constraints(contractSchema(name)));
  });
});

describe("responses conform to the contract", () => {
  const ajv = new Ajv2020({ strict: false });
  const validate = (name: string, body: unknown) => {
    const check = ajv.compile(contractSchema(name) as object);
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
