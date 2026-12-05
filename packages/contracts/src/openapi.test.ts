import { Validator } from "@seriousme/openapi-schema-validator";
import { describe, expect, it } from "vitest";
import { loadYaml, readContract } from "./load.ts";

interface OpenApiDocument {
  openapi: string;
  servers: { url: string }[];
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, object> };
}

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

// Each document, and where it is served: `api` behind the reverse proxy, which strips /api; the
// translator and the connectors on the internal network, by the name of their service.
const documents = [
  { path: "openapi/api.yaml", servers: ["/api"] },
  { path: "openapi/translator.yaml", servers: ["http://translator:8080"] },
  { path: "openapi/connectors.yaml", servers: ["http://connectors:8080"] },
];

describe.each(documents)("contracts/$path", ({ path, servers }) => {
  const raw = loadYaml(path) as Record<string, unknown>;
  const document = raw as unknown as OpenApiDocument;

  it("is a valid OpenAPI 3.1 document", async () => {
    const result = await new Validator().validate(structuredClone(raw));
    expect(result.errors ?? []).toEqual([]);
    expect(result.valid).toBe(true);
    expect(document.openapi).toMatch(/^3\.1\./);
  });

  it("is served where the services that call it reach it", () => {
    expect(document.servers.map((server) => server.url)).toEqual(servers);
  });

  it("declares no x-go-* extension, which the Go generator would turn into code", () => {
    expect(readContract(path)).not.toMatch(/x-go-/);
  });

  it("gives every operation a unique operationId", () => {
    const ids = Object.values(document.paths).flatMap((item) =>
      HTTP_METHODS.filter((method) => method in item).map(
        (method) => (item[method] as { operationId?: unknown }).operationId,
      ),
    );
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("the connection test of an endpoint", () => {
  const schemasOf = (path: string) =>
    (loadYaml(path) as OpenApiDocument).components.schemas as Record<string, unknown>;
  /** The constraints of a schema, without its annotations: `type: string` next to an enum of strings says nothing more. */
  const constraints = (schema: unknown): unknown => {
    if (Array.isArray(schema)) return schema.map(constraints);
    if (schema === null || typeof schema !== "object") return schema;
    const record = schema as Record<string, unknown>;
    const stringEnum =
      Array.isArray(record["enum"]) && record["enum"].every((value) => typeof value === "string");
    return Object.fromEntries(
      Object.entries(record)
        .filter(([key]) => key !== "description" && !(key === "type" && stringEnum))
        .map(([key, value]) => [key, constraints(value)]),
    );
  };

  it.each(["EndpointTestResult", "EndpointTestStep"])(
    "is answered by the api with the connectors' %s, as is",
    (name) => {
      const api = schemasOf("openapi/api.yaml")[name];
      const connectors = schemasOf("openapi/connectors.yaml")[name];
      expect(api).toBeDefined();
      expect(constraints(api)).toEqual(constraints(connectors));
    },
  );
});
