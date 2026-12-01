import { createHash } from "node:crypto";
import { mappingSchema } from "@libredi/contracts/mapping-schema";
import {
  compileMapping,
  DEFAULT_LIMITS,
  type Difference,
  diffJson,
  type FieldNode,
  type Mapping,
  MappingError,
} from "@libredi/mapping";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

/** A mapping document the service cannot accept, with what is wrong. */
export class InvalidMappingDocument extends Error {
  override readonly name = "InvalidMappingDocument";
  readonly statusCode = 400;
}

export interface Fixture {
  readonly name: string;
  readonly input: unknown;
  readonly expected: unknown;
}

const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);
const validateSchema = ajv.compile(mappingSchema);

/** JSON text with sorted keys: the same document always gives the same SHA-256. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function documentSha256(document: unknown): string {
  return createHash("sha256").update(canonicalJson(document), "utf8").digest("hex");
}

/**
 * Checks a mapping document before it is stored: it follows contracts/mapping/mapping.schema.json
 * and every expression compiles, with no unavailable function such as $eval.
 */
export function checkMappingDocument(document: Readonly<Record<string, unknown>>): void {
  if (!validateSchema(document)) {
    const first = validateSchema.errors?.[0];
    const where = first?.instancePath === "" ? "the document" : first?.instancePath;
    throw new InvalidMappingDocument(
      `The mapping does not follow contracts/mapping: ${where} ${first?.message ?? "is invalid"}.`,
    );
  }
  try {
    compileMapping(document as unknown as Mapping);
  } catch (error) {
    throw new InvalidMappingDocument(
      `The mapping does not compile: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The fields of low confidence, which block promotion to production. */
export function lowConfidenceFields(
  fields: Readonly<Record<string, FieldNode>>,
  path = "",
): string[] {
  return Object.entries(fields).flatMap(([name, node]) => {
    const at = path === "" ? name : `${path}.${name}`;
    return [
      ...(node.confidence === "low" ? [at] : []),
      ...(node.fields === undefined ? [] : lowConfidenceFields(node.fields, at)),
    ];
  });
}

export interface FixtureResult {
  readonly name: string;
  readonly passed: boolean;
  readonly differences: readonly string[];
  readonly error: string | null;
}

/** Runs the fixtures of a mapping document. */
export interface FixtureRunner {
  run(document: Readonly<Record<string, unknown>>): Promise<FixtureResult[]>;
}

/** One line per difference, as `libredi test` shows them. */
function describe(difference: Difference): string {
  const path = difference.path === "" ? "(document)" : difference.path;
  const expected = JSON.stringify(difference.expected);
  const actual = JSON.stringify(difference.actual);
  switch (difference.kind) {
    case "changed":
      return `${path}: expected ${expected}, got ${actual}`;
    case "missing":
      return `${path}: missing, expected ${expected}`;
    case "unexpected":
      return `${path}: not expected, got ${actual}`;
  }
}

/**
 * Runs fixtures in this process, with the limits of @libredi/mapping (time, depth, sequence and
 * output size). The worker pool of @libredi/mapping cannot run from the api's bundle (it loads
 * its worker file from its own folder); once the translator serves mappings over REST (#92), the
 * promotion gate can call it instead, behind this same interface.
 */
export class InProcessFixtureRunner implements FixtureRunner {
  async run(document: Readonly<Record<string, unknown>>): Promise<FixtureResult[]> {
    const compiled = compileMapping(document as unknown as Mapping, DEFAULT_LIMITS);
    const fixtures = (document["fixtures"] ?? []) as readonly Fixture[];
    const results: FixtureResult[] = [];
    for (const fixture of fixtures) {
      try {
        const output = await compiled.run(fixture.input);
        const differences = diffJson(fixture.expected, output).slice(0, 20).map(describe);
        results.push({
          name: fixture.name,
          passed: differences.length === 0,
          differences,
          error: null,
        });
      } catch (error) {
        const message =
          error instanceof MappingError
            ? `${error.code}${error.field === null ? "" : ` in ${error.field}`}: ${error.message}`
            : String(error);
        results.push({ name: fixture.name, passed: false, differences: [], error: message });
      }
    }
    return results;
  }
}
