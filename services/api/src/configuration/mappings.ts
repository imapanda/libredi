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

// The first error only, which is the one said: a document of thousands of wrong fields must not
// make thousands of errors in the api.
const ajv = new Ajv2020({ strict: true, allErrors: false });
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

/** Most lists and objects one inside the other in a mapping document, its fixtures included. */
const MOST_LEVELS = 200;

/** Whether a value nests deeper than {@link MOST_LEVELS}, found without a call for each level. */
function nestsTooDeep(value: unknown): boolean {
  let level: unknown[] = [value];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MOST_LEVELS) return true;
    const next: unknown[] = [];
    for (const item of level) {
      if (typeof item !== "object" || item === null) continue;
      for (const child of Object.values(item)) {
        if (typeof child === "object" && child !== null) next.push(child);
      }
    }
    level = next;
  }
  return false;
}

/** Refuses a document so deep that reading it, or sending it to another process, would fail. */
export function checkNesting(document: unknown): void {
  if (nestsTooDeep(document)) {
    throw new InvalidMappingDocument(
      `The mapping nests more than ${MOST_LEVELS} lists and objects, one inside the other.`,
    );
  }
}

/**
 * Checks a mapping document before it is stored: it follows contracts/mapping/mapping.schema.json
 * and every expression compiles, with no unavailable function such as $eval. What it costs is
 * bounded: the number and the size of the expressions are checked before any is parsed (the limits
 * of @libredi/mapping). It still takes up to a second, so the api runs it in another process
 * (`MappingChecker`).
 */
export function checkMappingDocument(document: Readonly<Record<string, unknown>>): void {
  checkNesting(document);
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
        /** The limit that the run reached, by its name, when that is why it stopped. */
        readonly limit?: string;
      };
    };

/**
 * Runs the fixtures of a mapping document: in worker processes of the api (`PooledFixtureRunner`),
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

/** Most time for all the fixtures of a mapping together: under that of a promotion's route. */
const FIXTURES_MS = 60_000;

/**
 * Runs fixtures one after the other, for a minute at most: each is bounded, their number is not,
 * and a mapping of thousands of slow fixtures would hold a place of the runner for hours after the
 * request that asked for it was answered. Those left are failures, never passes.
 */
export async function runEach(
  fixtures: readonly Fixture[],
  run: (fixture: Fixture) => Promise<FixtureResult>,
  budgetMs = FIXTURES_MS,
): Promise<FixtureResult[]> {
  const deadline = Date.now() + budgetMs;
  const results: FixtureResult[] = [];
  for (const fixture of fixtures) {
    results.push(
      Date.now() <= deadline
        ? await run(fixture)
        : {
            name: fixture.name,
            passed: false,
            differences: [],
            error: `Not run: the fixtures before it took more than ${budgetMs / 1000} seconds.`,
          },
    );
  }
  return results;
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
  /** Worker processes; promotions are rare, so one is enough. */
  readonly size?: number;
  /** Time for one fixture, in milliseconds. */
  readonly timeoutMs?: number;
  /** Heap of a worker, in MiB. */
  readonly memoryMb?: number;
  /** Mapping documents whose fixtures may run or wait at once; more get FixturesBusy. */
  readonly maxPending?: number;
  /** Most time for all the fixtures of a mapping, in milliseconds. */
  readonly budgetMs?: number;
  /** Where the worker's script is, for a bundled service (see @libredi/mapping/pool). */
  readonly processUrl?: URL;
}

/**
 * Runs fixtures in the worker processes of `@libredi/mapping/pool`: a mapping that loops,
 * backtracks in a regular expression or fills its heap is stopped there (TIMEOUT, OUT_OF_MEMORY),
 * and the api keeps answering. A process and not a thread, as in the translator: what runs here is a
 * draft, and a thread that runs out of memory can end the process it shares. The pool starts a
 * process when a mapping needs one, stops it after half a minute without work, and is stopped by
 * `close`. Once the translator serves mappings over REST, the gate can call it instead, behind the
 * same interface.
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
      isolation: "process",
      ...(this.#options.processUrl === undefined ? {} : { processUrl: this.#options.processUrl }),
    });
    return this.#pool;
  }

  async run(document: Readonly<Record<string, unknown>>): Promise<FixtureResult[]> {
    if (this.#pending >= (this.#options.maxPending ?? 4)) throw new FixturesBusy();
    this.#pending += 1;
    try {
      const pool = this.#started();
      // Without its fixtures, which a worker does not read, and would be sent with each of them.
      const { fixtures: given, ...rest } = document;
      const mapping = rest as unknown as Mapping;
      const fixtures = (given ?? []) as readonly Fixture[];
      const runOne = async (fixture: Fixture): Promise<FixtureResult> => {
        try {
          const output = await pool.run(mapping, fixture.input);
          const differences = diffJson(fixture.expected, output)
            .slice(0, 20)
            .map(describeDifference);
          return {
            name: fixture.name,
            passed: differences.length === 0,
            differences,
            error: null,
          };
        } catch (error) {
          const message =
            error instanceof MappingError
              ? `${error.code}${error.field === null ? "" : ` in ${error.field}`}: ${error.message}`
              : String(error);
          return { name: fixture.name, passed: false, differences: [], error: message };
        }
      };
      return await runEach(fixtures, runOne, this.#options.budgetMs);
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
      const { code, field, message, limit } = error;
      return {
        ok: false,
        error: { code, field, message, ...(limit === undefined ? {} : { limit }) },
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
