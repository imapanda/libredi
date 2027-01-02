import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openapi as contract } from "@libredi/contracts/openapi";

/**
 * Generates the operations of the client from the OpenAPI contract.
 *
 * The contract is read from `@libredi/contracts/openapi`, itself generated from
 * contracts/openapi/api.yaml, so one command chain keeps both in step:
 * `pnpm --filter @libredi/contracts generate && pnpm --filter @libredi/api-client generate`.
 * The tests fail when the committed file differs from what this produces.
 *
 * It supports the subset of OpenAPI the contract uses. An unsupported construct stops the
 * generation with an error that names it, rather than producing a loose type.
 */

export const GENERATED_PATH = fileURLToPath(new URL("./generated/operations.ts", import.meta.url));

const HTTP_METHODS = ["get", "put", "post", "delete", "patch"] as const;

interface Schema {
  readonly $ref?: string;
  readonly type?: string;
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly items?: Schema;
  readonly properties?: Readonly<Record<string, Schema>>;
}

interface Parameter {
  readonly name: string;
  readonly in: string;
  readonly required?: boolean;
  readonly schema?: Schema;
  readonly $ref?: string;
}

interface MediaTypes {
  readonly [mediaType: string]: { readonly schema?: Schema };
}

interface Response {
  readonly $ref?: string;
  readonly content?: MediaTypes;
}

interface Operation {
  readonly operationId?: string;
  readonly summary?: string;
  readonly parameters?: readonly Parameter[];
  readonly requestBody?: { readonly required?: boolean; readonly content?: MediaTypes };
  readonly responses?: Readonly<Record<string, Response>>;
}

interface Document {
  readonly paths?: Readonly<Record<string, Readonly<Record<string, Operation>>>>;
}

const SCHEMA_REF = "#/components/schemas/";

/** The TypeScript type of a schema; references point at the types of @libredi/contracts/api. */
export function typeOf(schema: Schema | undefined, where: string): string {
  if (schema === undefined) return "unknown";
  if (schema.$ref !== undefined) {
    if (!schema.$ref.startsWith(SCHEMA_REF)) {
      throw new Error(`${where}: unsupported reference ${schema.$ref}`);
    }
    return `Schemas[${JSON.stringify(schema.$ref.slice(SCHEMA_REF.length))}]`;
  }
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum !== undefined)
    return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  switch (schema.type) {
    case "string":
      return "string";
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "array":
      return `Array<${typeOf(schema.items, `${where}.items`)}>`;
    case "object":
      if (schema.properties === undefined) return "{ readonly [key: string]: unknown }";
      break;
  }
  throw new Error(`${where}: inline schemas of this shape are not supported; add a component`);
}

const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
// Path templates are written into the generated code: only plain segments and {name} parameters.
const pathTemplate =
  /^\/(?:[A-Za-z0-9._~-]+|\{[A-Za-z_]\w*\})(?:\/(?:[A-Za-z0-9._~-]+|\{[A-Za-z_]\w*\}))*$/;
const summaryText = /^[^\r\n*/]*$/;
const headerName = /^[A-Za-z][A-Za-z0-9-]*$/;
// Parameter names are written into the generated code: identifiers as they are, header names
// (letters, digits and dashes, checked) in quotes.
const key = (name: string) => {
  if (identifier.test(name)) return name;
  if (headerName.test(name)) return `"${name}"`;
  throw new Error(`parameter name ${JSON.stringify(name)} is not supported`);
};

function objectType(parameters: readonly Parameter[], where: string): string {
  const fields = parameters.map(
    (parameter) =>
      `${key(parameter.name)}${parameter.required ? "" : "?"}: ${typeOf(parameter.schema, `${where}.${parameter.name}`)}`,
  );
  return `{ ${fields.join("; ")} }`;
}

/** The JSON body type of a response, or undefined when it is a problem or has no JSON body. */
function responseBody(response: Response, where: string): string | undefined {
  if (response.$ref !== undefined) return undefined; // shared responses are the problem documents
  const content = response.content;
  if (content === undefined) return "void";
  const json = content["application/json"];
  if (json !== undefined) return typeOf(json.schema, where);
  // Bytes, such as an archived file: given to the caller as they are.
  return content["application/octet-stream"] === undefined ? undefined : BYTES;
}

const BYTES = "Uint8Array<ArrayBuffer>";

interface OperationSource {
  /** Lines of the method declaration in the LibrediApi interface. */
  readonly declaration: readonly string[];
  /** Line that binds the method to the transport. */
  readonly binding: string;
}

function operationSource(method: string, path: string, operation: Operation): OperationSource {
  const id = operation.operationId;
  const where = `${method.toUpperCase()} ${path}`;
  if (id === undefined || !identifier.test(id)) {
    throw new Error(`${where}: operationId is missing or is not an identifier`);
  }
  const parameters = operation.parameters ?? [];
  for (const parameter of parameters) {
    if (parameter.$ref !== undefined || !["path", "query", "header"].includes(parameter.in)) {
      throw new Error(`${where}: only inline path, query and header parameters are supported`);
    }
  }
  const pathParameters = parameters.filter((parameter) => parameter.in === "path");
  const queryParameters = parameters.filter((parameter) => parameter.in === "query");
  const headerParameters = parameters.filter((parameter) => parameter.in === "header");

  const input: string[] = [];
  if (pathParameters.length > 0) {
    input.push(`params: ${objectType(pathParameters, `${where} params`)}`);
  }
  if (queryParameters.length > 0) {
    const optional = queryParameters.every((parameter) => !parameter.required);
    input.push(`query${optional ? "?" : ""}: ${objectType(queryParameters, `${where} query`)}`);
  }
  if (headerParameters.length > 0) {
    const optional = headerParameters.every((parameter) => !parameter.required);
    input.push(
      `headers${optional ? "?" : ""}: ${objectType(headerParameters, `${where} headers`)}`,
    );
  }
  let binary = false;
  if (operation.requestBody !== undefined) {
    const content = operation.requestBody.content ?? {};
    const optional = operation.requestBody.required ? "" : "?";
    const json = content["application/json"];
    if (json !== undefined) {
      input.push(`body${optional}: ${typeOf(json.schema, `${where} body`)}`);
    } else if (content["application/octet-stream"] !== undefined) {
      // Bytes, sent as they are: the file of an intake.
      binary = true;
      input.push(`body${optional}: Blob | Uint8Array<ArrayBuffer> | string`);
    } else {
      throw new Error(
        `${where}: only JSON and application/octet-stream request bodies are supported`,
      );
    }
  }

  const statuses: number[] = [];
  const bodies = new Set<string>();
  for (const [status, response] of Object.entries(operation.responses ?? {})) {
    if (status === "default") continue;
    const body = responseBody(response, `${where} ${status}`);
    if (body === undefined) continue;
    statuses.push(Number(status));
    bodies.add(body);
  }
  if (statuses.length === 0) throw new Error(`${where}: no response with a JSON body`);
  const result = [...bodies].join(" | ");
  const bytes = bodies.has(BYTES);
  if (bytes && bodies.size > 1)
    throw new Error(`${where}: a response of bytes cannot be mixed with others`);

  const required = input.some((field) => !/^\w+\?/.test(field));
  const signature =
    input.length === 0
      ? `options?: CallOptions`
      : `input${required ? "" : "?"}: { ${input.join("; ")} }, options?: CallOptions`;
  if (!pathTemplate.test(path)) throw new Error(`${where}: the path has unsupported characters`);
  if (operation.summary !== undefined && !summaryText.test(operation.summary)) {
    throw new Error(`${where}: the summary must be one line without "*" or "/"`);
  }
  const summary = operation.summary === undefined ? [] : [`  /** ${operation.summary}. */`];
  // The client may then make the call again after a failure (retry.ts).
  const idempotent = headerParameters.some(({ name }) => name.toLowerCase() === "idempotency-key");
  // Both are checked above against strict patterns, so they are safe inside quotes.
  const route = `{ method: "${method.toUpperCase()}", path: "${path}", statuses: [${statuses.join(", ")}]${binary ? ', body: "binary"' : ""}${bytes ? ', result: "binary"' : ""}${idempotent ? ", idempotent: true" : ""} }`;
  const call =
    input.length === 0
      ? `(options) => transport.call(${route}, undefined, options)`
      : `(input, options) => transport.call(${route}, input, options)`;
  return {
    declaration: [...summary, `  ${id}(${signature}): Promise<${result}>;`],
    binding: `    ${id}: ${call},`,
  };
}

export function generateOperations(document: unknown = contract): string {
  const interfaceLines: string[] = [];
  const bindingLines: string[] = [];
  const paths = (document as Document).paths ?? {};
  for (const path of Object.keys(paths).sort()) {
    const item = paths[path] ?? {};
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (operation === undefined) continue;
      const source = operationSource(method, path, operation);
      interfaceLines.push(...source.declaration);
      bindingLines.push(source.binding);
    }
  }
  return `/**
 * Operations of the Libredi REST API.
 *
 * Generated from contracts/openapi/api.yaml (through @libredi/contracts/openapi) by src/generate.ts.
 * Do not edit: change the contract, then run \`pnpm --filter @libredi/contracts generate\` and
 * \`pnpm --filter @libredi/api-client generate\`. The tests fail when this file is out of date.
 */

import type { Components } from "@libredi/contracts/api";
import type { CallOptions, Transport } from "../transport.ts";

type Schemas = Components["schemas"];

export interface LibrediApi {
${interfaceLines.join("\n")}
}

export function bindOperations(transport: Transport): LibrediApi {
  return {
${bindingLines.join("\n")}
  };
}
`;
}

if (import.meta.main) {
  writeFileSync(GENERATED_PATH, generateOperations());
}
