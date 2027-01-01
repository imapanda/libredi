import { createHash } from "node:crypto";
import {
  FIXTURE_INVALID,
  fixtureProblems,
  type MappingFixtures,
} from "@libredi/contracts/fixtures";
import { mappingSchema } from "@libredi/contracts/mapping-schema";
import {
  compileMapping,
  type Difference,
  diffJson,
  type FieldNode,
  type Mapping,
  MappingError,
} from "@libredi/mapping";
import { createMappingPool, type MappingPool } from "@libredi/mapping/pool";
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

/** One run of a mapping on an input: its output, or why it stopped. */
export type MappingRun =
  | { readonly ok: true; readonly output: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: string;
        readonly field: string | null;
        readonly message: string;
      };
    };

/**
 * Runs the fixtures of a mapping document: in the worker threads of the api (`PooledFixtureRunner`),
 * or in the translator over REST (`TranslatorFixtureRunner`, `./translator.ts`), which is used
 * when `TRANSLATOR_URL` is set.
 */
export interface FixtureRunner {
  run(document: Readonly<Record<string, unknown>>): Promise<FixtureResult[]>;
  /** Runs the mapping on one input, in the same workers (a sample, from the MCP server). */
  runInput?(document: Readonly<Record<string, unknown>>, input: unknown): Promise<MappingRun>;
  /** Releases what the runner holds, such as worker threads. */
  close?(): Promise<void>;
}

/**
 * The results of a run of fixtures, with what a run cannot show (#537): a fixture whose canonical
 * side is not a valid canonical document, or whose input no EDIFACT message gives, fails, as in
 * `libredi test`, whichever runner ran it.
 */
export function withFixtureChecks(
  document: Readonly<Record<string, unknown>>,
  results: readonly FixtureResult[],
): FixtureResult[] {
  const problems = fixtureProblems(document as MappingFixtures);
  return results.map((result) => {
    const problem = problems.get(result.name);
    if (problem === undefined) return result;
    const said = `${FIXTURE_INVALID}: ${problem}`;
    return {
      ...result,
      passed: false,
      error: result.error === null ? said : `${result.error}; ${said}`,
    };
  });
}

/** One line per difference, as `libredi test` shows them. */
export function describeDifference(difference: Difference): string {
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

/** Too many promotions are running: the caller should try again in a moment (HTTP 503). */
export class FixturesBusy extends Error {
  override readonly name = "FixturesBusy";
  readonly statusCode = 503;
  /** The problem document shows the message: it tells the caller what to do. */
  readonly expose = true;
  constructor() {
    super("Too many promotions are running their fixtures: try again in a moment.");
  }
}

export interface PooledFixtureRunnerOptions {
  /** Worker threads; promotions are rare, so one is enough. */
  readonly size?: number;
  /** Time for one fixture, in milliseconds. */
  readonly timeoutMs?: number;
  /** Heap of a worker, in MiB. */
  readonly memoryMb?: number;
  /** Mapping documents whose fixtures may run or wait at once; more get FixturesBusy. */
  readonly maxPending?: number;
  /** Where the worker's script is, for a bundled service (see @libredi/mapping/pool). */
  readonly workerUrl?: URL;
}

/**
 * Runs fixtures in the worker threads of `@libredi/mapping/pool`: a mapping that loops, backtracks
 * in a regular expression or fills its heap is stopped there (TIMEOUT, OUT_OF_MEMORY), and the api
 * keeps answering. The pool is started on first use and stopped by `close`. Once the translator
 * serves mappings over REST, the gate can call it instead, behind the same interface.
 */
export class PooledFixtureRunner implements FixtureRunner {
  readonly #options: PooledFixtureRunnerOptions;
  #pool: MappingPool | undefined;
  #pending = 0;

  constructor(options: PooledFixtureRunnerOptions = {}) {
    this.#options = options;
  }

  #started(): MappingPool {
    this.#pool ??= createMappingPool({
      size: this.#options.size ?? 1,
      limits: { timeoutMs: this.#options.timeoutMs ?? 1_000 },
      memoryMb: this.#options.memoryMb ?? 128,
      ...(this.#options.workerUrl === undefined ? {} : { workerUrl: this.#options.workerUrl }),
    });
    return this.#pool;
  }

  async run(document: Readonly<Record<string, unknown>>): Promise<FixtureResult[]> {
    if (this.#pending >= (this.#options.maxPending ?? 4)) throw new FixturesBusy();
    this.#pending += 1;
    try {
      const pool = this.#started();
      const mapping = document as unknown as Mapping;
      const fixtures = (document["fixtures"] ?? []) as readonly Fixture[];
      const results: FixtureResult[] = [];
      for (const fixture of fixtures) {
        try {
          const output = await pool.run(mapping, fixture.input);
          const differences = diffJson(fixture.expected, output)
            .slice(0, 20)
            .map(describeDifference);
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
    } finally {
      this.#pending -= 1;
    }
  }

  async runInput(document: Readonly<Record<string, unknown>>, input: unknown): Promise<MappingRun> {
    // One place is kept for the fixtures of a promotion: runs asked for by hand cannot take them
    // all (#469).
    if (this.#pending >= Math.max(1, (this.#options.maxPending ?? 4) - 1)) throw new FixturesBusy();
    this.#pending += 1;
    try {
      const output = await this.#started().run(document as unknown as Mapping, input);
      return { ok: true, output };
    } catch (error) {
      if (!(error instanceof MappingError)) throw error;
      return {
        ok: false,
        error: { code: error.code, field: error.field, message: error.message },
      };
    } finally {
      this.#pending -= 1;
    }
  }

  /** Stops the workers; a later run starts them again. */
  async close(): Promise<void> {
    const pool = this.#pool;
    this.#pool = undefined;
    await pool?.close();
  }
}
