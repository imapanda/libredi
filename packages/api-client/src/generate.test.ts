import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GENERATED_PATH, generateOperations } from "./generate.ts";

const problem = { $ref: "#/components/responses/Problem" };

describe("generated operations", () => {
  it("are what the contract generates (run `pnpm --filter @libredi/api-client generate` after a change)", () => {
    expect(generateOperations()).toBe(readFileSync(GENERATED_PATH, "utf8"));
  });

  it("list every operation of the contract", () => {
    const source = generateOperations();
    for (const id of ["getHealth", "getReadiness", "getOpenApi"]) {
      expect(source).toMatch(new RegExp(`^  ${id}\\(`, "m"));
    }
  });

  it("type path and query parameters, the request body and every documented status", () => {
    const source = generateOperations({
      paths: {
        "/partners/{id}": {
          put: {
            operationId: "updatePartner",
            parameters: [
              { name: "id", in: "path", required: true, schema: { type: "string" } },
              { name: "dry-run", in: "query", schema: { type: "boolean" } },
            ],
            requestBody: {
              required: true,
              content: { "application/json": { schema: { $ref: "#/components/schemas/Partner" } } },
            },
            responses: {
              "200": {
                content: {
                  "application/json": { schema: { $ref: "#/components/schemas/Partner" } },
                },
              },
              "204": {},
              default: problem,
            },
          },
        },
      },
    });
    expect(source).toContain(
      'updatePartner(input: { params: { id: string }; query?: { "dry-run"?: boolean }; body: Schemas["Partner"] }, options?: CallOptions): Promise<Schemas["Partner"] | void>;',
    );
    expect(source).toContain(
      'updatePartner: (input, options) => transport.call({ method: "PUT", path: "/partners/{id}", statuses: [200, 204] }, input, options),',
    );
  });

  it.each([
    [
      "an operation without operationId",
      { "/a": { get: { responses: { "200": { content: { "application/json": {} } } } } } },
      /operationId/,
    ],
    [
      "a header parameter",
      {
        "/a": {
          get: {
            operationId: "a",
            parameters: [{ name: "x", in: "header" }],
            responses: { "200": { content: { "application/json": {} } } },
          },
        },
      },
      /path and query parameters/,
    ],
    [
      "an inline object schema with properties",
      {
        "/a": {
          get: {
            operationId: "a",
            responses: {
              "200": {
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { b: { type: "string" } } },
                  },
                },
              },
            },
          },
        },
      },
      /add a component/,
    ],
    [
      "a path with characters that need escaping",
      {
        '/a"b': {
          get: { operationId: "a", responses: { "200": { content: { "application/json": {} } } } },
        },
      },
      /unsupported characters/,
    ],
    [
      "a summary that would end the comment",
      {
        "/a": {
          get: {
            operationId: "a",
            summary: "x */ y",
            responses: { "200": { content: { "application/json": {} } } },
          },
        },
      },
      /summary/,
    ],
    [
      "an operation with only problem responses",
      { "/a": { get: { operationId: "a", responses: { default: problem } } } },
      /no response with a JSON body/,
    ],
  ])("refuse %s instead of producing a loose type", (_label, paths, message) => {
    expect(() => generateOperations({ paths })).toThrow(message);
  });
});
