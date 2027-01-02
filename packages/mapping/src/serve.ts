import { canonicalProblemText, outputProblem } from "@libredi/contracts/canonical-check";
import { MappingError, type MappingErrorData, toMappingError } from "./errors.ts";
import { type CompiledMapping, compileMapping, type Mapping } from "./evaluate.ts";
import type { Expression } from "./expression.ts";
import type { Limits } from "./limits.ts";
import { RecentlyUsed } from "./recently-used.ts";

interface AnyJob {
  readonly id: number;
  /** Names the mapping, the SHA-256 of its JSON as written: the same key is always the same `source`. */
  readonly key: string;
  /** The mapping as JSON, parsed and compiled once per worker. */
  readonly source: string;
  /** The time of this document, when it is not that of the limits. */
  readonly timeoutMs?: number;
}

/** A document to map, as the pool sends it: a value, or the bytes of a JSON file. */
export type Job = (AnyJob & { readonly input: unknown }) | (AnyJob & { readonly json: Uint8Array });

/** What a document gives: a value for a value, JSON in UTF-8 for a file. */
export type Output = Record<string, unknown> | Uint8Array;

export type Reply =
  | { readonly id: number; readonly ok: true; readonly output: Output }
  | { readonly id: number; readonly ok: false; readonly error: MappingErrorData };

/** Asks a worker process for the heap it uses; it answers with a {@link HeapReply}. */
export type HeapRequest = "heap";

export interface HeapReply {
  /** `used_heap_size` of the V8 heap statistics, in bytes, as a worker thread reports it. */
  readonly heap: number;
}

/** Asks a worker, thread or process, how many mappings it keeps compiled, for tests and metrics. */
export interface StatsRequest {
  readonly stats: true;
}

/** What a worker keeps from one document to the next. */
export interface Kept {
  readonly mappings: number;
  readonly expressions: number;
}

export interface StatsReply {
  readonly stats: Kept;
}

/**
 * Most memory for the expressions a worker keeps compiled, for all its mappings, in bytes: about 2,500
 * of them, where parsing one again takes 0.15 ms of a processor. More would fill the 128 MiB of heap
 * of a worker, and the document in hand would fail for the memory of those before it.
 *
 * A mapping that weighs more is compiled again for each of its documents, and holds its expressions
 * while one runs. The largest there can be, of 2,000 fields and 500,000 characters, takes 74 MB: not
 * beside what is kept, since its expressions take the place of the others as they come.
 */
const KEPT_BYTES = 50_000_000;

/**
 * The most a compiled expression takes, in bytes, from its length: measured for a dozen shapes, of
 * which a long sum (`1+1+1...`) is the heaviest and ordinary ones weigh a third less.
 */
const weightOf = (source: string): number => 18_000 + 75 * source.length;

/**
 * Most characters of the mappings a worker keeps read, their expressions apart: several hundred of a
 * few thousand characters, or a few with large lookup tables.
 */
const KEPT_CHARACTERS = 2_000_000;

/**
 * Refuses an output that is not the canonical document its mapping says it gives (`flow`, #638).
 * For a file, whose output goes on to the archive as it is: checked here, where it is an object and
 * the limits of the document hold, it is never read again for that.
 */
function holdTo(mapping: Mapping, output: unknown): void {
  const problem = outputProblem(mapping, output);
  if (problem === null) return;
  throw new MappingError({
    code: "CANONICAL_INVALID",
    message: canonicalProblemText(problem),
    field: problem.path === "" ? null : problem.path,
    position: null,
  });
}

/** A mapping of the cache: compiled, and what it says it gives, without the rest of it. */
interface KnownMapping {
  readonly compiled: CompiledMapping;
  readonly given: Mapping;
}

/** What a worker does with each message, a thread or a process alike. */
export interface Handler {
  run(job: Job): Promise<Reply>;
  /** The answer to a {@link StatsRequest}. */
  stats(): StatsReply;
}

export const isStatsRequest = (message: unknown): message is StatsRequest =>
  typeof message === "object" && message !== null && "stats" in message;

const UTF8 = new TextDecoder("utf-8", { fatal: true });

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(UTF8.decode(bytes));
  } catch {
    // Without the reason, which quotes the document.
    throw new MappingError({
      code: "INVALID_INPUT",
      message: "The input is not a JSON document in UTF-8.",
      field: null,
      position: null,
    });
  }
}

/**
 * What a worker does with each job, a thread or a process alike. `spent`: the time of a processor it
 * has used so far, in milliseconds, for a worker whose pool counts it too.
 */
export function createHandler(limits: Limits, spent?: () => number): Handler {
  const expressions = new RecentlyUsed<Expression>(KEPT_BYTES, weightOf);
  const mappings = new RecentlyUsed<KnownMapping>(KEPT_CHARACTERS);
  const surroundings = { expressions, ...(spent === undefined ? {} : { spent }) };
  const mappingOf = (job: Job): KnownMapping => {
    const known = mappings.get(job.key);
    if (known !== undefined) return known;
    const source = JSON.parse(job.source) as Mapping;
    const { flow } = source as Mapping & { readonly flow?: unknown };
    const mapping = {
      compiled: compileMapping(source, limits, surroundings),
      given: { fields: {}, flow } as Mapping,
    };
    mappings.set(job.key, mapping, job.source.length);
    return mapping;
  };
  return {
    async run(job) {
      try {
        if ("json" in job) {
          const input = parseJson(job.json);
          const { compiled, given } = mappingOf(job);
          const text = await compiled.runToJson(input, {
            inspect: (output) => holdTo(given, output),
            ...(job.timeoutMs === undefined ? {} : { timeoutMs: job.timeoutMs }),
          });
          return { id: job.id, ok: true, output: new TextEncoder().encode(text) };
        }
        return { id: job.id, ok: true, output: await mappingOf(job).compiled.run(job.input) };
      } catch (thrown) {
        // JSONata may still be evaluating the rest of the document that failed. It only ever waits
        // for promises, so once the event loop turns nothing of it is left: the worker then
        // says it is free, and the next document has its whole time.
        await new Promise((resolve) => setImmediate(resolve));
        return { id: job.id, ok: false, error: toMappingError(thrown, limits).toData() };
      }
    },
    stats: () => ({ stats: { mappings: mappings.size, expressions: expressions.size } }),
  };
}
