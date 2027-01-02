import { canonicalProblemText, outputProblem } from "@libredi/contracts/canonical-check";
import { MappingError, type MappingErrorData, toMappingError } from "./errors.ts";
import { type CompiledMapping, checkShape, compileMapping, type Mapping } from "./evaluate.ts";
import type { Limits } from "./limits.ts";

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

export interface StatsReply {
  readonly stats: { readonly compiled: number };
}

/**
 * Compiled mappings kept by a worker, the least recently used dropped first, and its compilation
 * with it. A few dozen: a flow uses one or two mappings, and a compiled mapping weighs hundreds of
 * KiB.
 */
const CACHE_SIZE = 32;

/**
 * Expressions of all of them together, about 20 KB each: 32 mappings of a few hundred fields would
 * fill the heap of a worker, and the document in hand would fail for the memory of those before it.
 */
const CACHE_EXPRESSIONS = 2_000;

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
interface Kept {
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
  const cache = new Map<string, Kept>();
  const mappingOf = (job: Job): Kept => {
    let mapping = cache.get(job.key);
    if (mapping === undefined) {
      const source = JSON.parse(job.source) as Mapping;
      // Room is made before the mapping is compiled, so that the heap never holds both.
      let { expressions } = checkShape(source, limits);
      for (const kept of cache.values()) expressions += kept.compiled.expressions;
      for (const [key, oldest] of cache) {
        if (cache.size < CACHE_SIZE && expressions <= CACHE_EXPRESSIONS) break;
        cache.delete(key);
        expressions -= oldest.compiled.expressions;
      }
      const { flow } = source as Mapping & { readonly flow?: unknown };
      mapping = {
        compiled: compileMapping(source, limits, spent),
        given: { fields: {}, flow } as Mapping,
      };
    } else {
      cache.delete(job.key);
    }
    cache.set(job.key, mapping);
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
        return { id: job.id, ok: false, error: toMappingError(thrown, null, limits).toData() };
      }
    },
    stats: () => ({ stats: { compiled: cache.size } }),
  };
}
