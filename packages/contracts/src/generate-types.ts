import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import standaloneCode from "ajv/dist/standalone/index.js";
import { compile, type JSONSchema } from "json-schema-to-typescript";
import { CANONICAL_DOCUMENTS, canonicalAjv, loadCanonicalSchema } from "./canonical.ts";
import { loadJson, loadYaml } from "./load.ts";

const schemaDir = fileURLToPath(new URL("../../../contracts/canonical/v1/", import.meta.url));
const generatedDir = fileURLToPath(new URL("./generated/", import.meta.url));

const banner = (what: string, from: string) => `/**
 * ${what}
 *
 * Generated from ${from} by src/generate-types.ts.
 * Do not edit: change the contract, then run \`pnpm --filter @libredi/contracts generate\`.
 * The tests fail when this file is out of date.
 */`;

const options = { style: { singleQuote: false, semi: true, printWidth: 100 } } as const;

/**
 * TypeScript source for every canonical document. One root type lists the documents, so that the
 * definitions they share (parties, quantities, packages) are declared once.
 */
export async function generateCanonicalTypes(): Promise<string> {
  const root = {
    title: "CanonicalDocument",
    oneOf: CANONICAL_DOCUMENTS.map(({ file }) => ({ $ref: `${file}.schema.json` })),
  };
  return compile(root, "CanonicalDocument", {
    ...options,
    additionalProperties: false, // the canonical schemas are closed
    cwd: schemaDir,
    bannerComment: banner(
      "Types of the canonical documents, version 1.",
      "contracts/canonical/v1/*.schema.json",
    ),
  });
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Points the references of an OpenAPI document's schemas at the `$defs` of the generated root. */
function localRefs(node: Json): Json {
  if (Array.isArray(node)) return node.map(localRefs);
  if (node === null || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [
      key,
      key === "$ref" && typeof value === "string"
        ? value.replace("#/components/schemas/", "#/$defs/")
        : localRefs(value),
    ]),
  );
}

/**
 * TypeScript source for the schemas of the OpenAPI contract. They are JSON Schema 2020-12, so the
 * same generator serves; `Components["schemas"]` has the shape of the `openapi-typescript` output,
 * which can replace this when it runs on the TypeScript version of the repository.
 */
export async function generateApiTypes(
  openapi: unknown = loadYaml("openapi/api.yaml"),
): Promise<string> {
  const { schemas } = (openapi as { components: { schemas: Record<string, Json> } }).components;
  const names = Object.keys(schemas);
  const root = {
    title: "Components",
    type: "object",
    properties: {
      schemas: {
        type: "object",
        properties: Object.fromEntries(names.map((name) => [name, { $ref: `#/$defs/${name}` }])),
        required: names,
        additionalProperties: false,
      },
    },
    required: ["schemas"],
    additionalProperties: false,
    $defs: Object.fromEntries(
      names.map((name) => [name, { title: name, ...(localRefs(schemas[name] as Json) as object) }]),
    ),
  };
  return compile(root as JSONSchema, "Components", {
    ...options,
    bannerComment: banner(
      "Types of the schemas of the REST API.",
      "components.schemas of contracts/openapi/api.yaml",
    ),
  });
}

/**
 * TypeScript source that holds the OpenAPI contract as data, so that the api service serves it and
 * the client generator reads it without parsing YAML at run time.
 */
export function generateOpenApiDocument(
  openapi: unknown = loadYaml("openapi/api.yaml"),
): Promise<string> {
  return Promise.resolve(`${banner("The OpenAPI contract of the REST API, as data.", "contracts/openapi/api.yaml")}

export const openapi: { readonly [key: string]: unknown } = ${JSON.stringify(openapi, null, 2)};
`);
}

/**
 * TypeScript source that holds the JSON Schema of mappings as data, so that the api validates a
 * mapping revision without reading contracts/ at run time.
 */
export function generateMappingSchema(
  schema: unknown = loadJson("mapping/mapping.schema.json"),
): Promise<string> {
  return Promise.resolve(`${banner("The JSON Schema of mappings, as data.", "contracts/mapping/mapping.schema.json")}

export const mappingSchema: { readonly [key: string]: unknown } = ${JSON.stringify(schema, null, 2)};
`);
}

/**
 * TypeScript source that holds the JSON Schemas of the canonical documents as data, by document
 * type, with the definitions they share, so that the canonical side of a fixture is checked
 * without reading contracts/ at run time (`./fixtures.ts`, #537).
 */
export function generateCanonicalSchemas(): Promise<string> {
  const documents = Object.fromEntries(
    CANONICAL_DOCUMENTS.map(({ type, file }) => [
      type,
      loadJson(`canonical/v1/${file}.schema.json`),
    ]),
  );
  const schemas = { common: loadJson("canonical/v1/common.schema.json"), documents };
  return Promise.resolve(`${banner("The JSON Schemas of the canonical documents, version 1, as data.", "contracts/canonical/v1/*.schema.json")}

export const canonicalSchemas: {
  readonly common: { readonly [key: string]: unknown };
  readonly documents: { readonly [documentType: string]: { readonly [key: string]: unknown } };
} = ${JSON.stringify(schemas, null, 2)};
`);
}

/**
 * TypeScript source that holds the rule on the file names of a delivery as data, from the contract
 * of its job, so that the services check a name without reading contracts/ at run time
 * (`./delivery-name.ts`, #637).
 */
export function generateDeliveryNameRule(
  schema: unknown = loadJson("jobs/transport-deliver.schema.json"),
): Promise<string> {
  const { fileName } = (
    schema as {
      properties: {
        fileName: {
          maxLength: number;
          pattern: string;
          not: { anyOf: ({ enum: string[] } | { pattern: string })[] };
        };
      };
    }
  ).properties;
  const literal = (text: string) => `^${text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}$`;
  const rule = {
    maxLength: fileName.maxLength,
    pattern: fileName.pattern,
    refused: fileName.not.anyOf.flatMap((one) =>
      "enum" in one ? one.enum.map(literal) : [one.pattern],
    ),
  };
  return Promise.resolve(`${banner("The rule on the file names of a delivery, as data: the patterns of regular expressions.", "contracts/jobs/transport-deliver.schema.json")}

export const deliveryNameRule: {
  readonly maxLength: number;
  /** What a name must match. */
  readonly pattern: string;
  /** What it must not. */
  readonly refused: readonly string[];
} = ${JSON.stringify(rule, null, 2)};
`);
}

/**
 * The validators of the canonical documents, as code (`./canonical-check.ts`, #638): a mapping runs in
 * a process that may not make code from text, where Ajv could not compile a schema, and no service
 * then spends the time of its first document on it. A validator stops at the first problem.
 */
export function generateCanonicalValidators(): Promise<string> {
  const ajv = canonicalAjv({ allErrors: false, code: { source: true, esm: true, lines: true } });
  const ids = Object.fromEntries(
    CANONICAL_DOCUMENTS.map(({ type, file }) => [type, loadCanonicalSchema(file).$id]),
  );
  // Node.js gives the exports of a CommonJS module as its default, a bundler the default of them.
  const toCode = (standaloneCode as { default?: typeof standaloneCode }).default ?? standaloneCode;
  // Ajv asks for its helpers with `require`, which a module does not have.
  const code = toCode(ajv, ids)
    .replace('"use strict";\n', "")
    // One object by document type, below, instead of an export for each.
    .replace(/^export const \w+ = \w+;$/gm, "")
    .replaceAll('require("ajv/dist/runtime/ucs2length").default', "ucs2length")
    .replaceAll('require("ajv-formats/dist/formats").fullFormats', "fullFormats");
  if (code.includes("require(")) {
    throw new Error("the validators need a helper of Ajv that is not known here");
  }
  const exported = [...toCode(ajv, ids).matchAll(/^export const (\w+) = (validate\w+);$/gm)];
  const parts = new Set([...code.matchAll(/^function (validate\w+)\(/gm)].map(([, name]) => name));
  return Promise.resolve(`// @ts-nocheck: written by Ajv, whose types are in ../canonical-check.ts.
${banner("The validators of the canonical documents, version 1, by document type.", "contracts/canonical/v1/*.schema.json")}
import lengthModule from "ajv/dist/runtime/ucs2length.js";
import { fullFormats } from "ajv-formats/dist/formats.js";

// Node.js gives the exports of a CommonJS module as its default, a bundler the default of them.
const ucs2length = lengthModule.default ?? lengthModule;

${code.trim()}

/** The validator of each document type. */
export const validators = { ${exported.map(([, type, name]) => `${type}: ${name}`).join(", ")} };

/** Every function of this file that validates a part of a document, and keeps its last errors. */
export const parts = [${[...parts].join(", ")}];
`);
}

/** TypeScript source for the envelope of the jobs in the queue. */
export async function generateJobTypes(
  envelope: unknown = loadJson("jobs/job-envelope.schema.json"),
): Promise<string> {
  return compile(envelope as JSONSchema, "JobEnvelope", {
    ...options,
    cwd: generatedDir,
    bannerComment: banner("Types of the job envelope.", "contracts/jobs/job-envelope.schema.json"),
  });
}

/** Every generated file: its name, where it is written and how to produce it. */
export const GENERATED = [
  { file: "canonical-v1.ts", generate: generateCanonicalTypes },
  { file: "api.ts", generate: generateApiTypes },
  { file: "jobs.ts", generate: generateJobTypes },
  { file: "openapi.ts", generate: generateOpenApiDocument },
  { file: "mapping-schema.ts", generate: generateMappingSchema },
  { file: "canonical-schemas.ts", generate: generateCanonicalSchemas },
  { file: "delivery-name.ts", generate: generateDeliveryNameRule },
  { file: "canonical-validators.ts", generate: generateCanonicalValidators },
].map((entry) => ({ ...entry, path: `${generatedDir}${entry.file}` }));

if (import.meta.main) {
  for (const { path, generate } of GENERATED) {
    writeFileSync(path, await generate());
  }
}
