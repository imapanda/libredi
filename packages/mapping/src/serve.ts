import { type MappingErrorData, toMappingError } from "./errors.ts";
import { type CompiledMapping, compileMapping, type Limits, type Mapping } from "./evaluate.ts";

/** A document to map, as the pool sends it. */
export interface Job {
  readonly id: number;
  /** Names the mapping, the SHA-256 of its JSON as written: the same key is always the same `source`. */
  readonly key: string;
  /** The mapping as JSON, parsed and compiled once per worker. */
  readonly source: string;
  readonly input: unknown;
}

export type Reply =
  | { readonly id: number; readonly ok: true; readonly output: Record<string, unknown> }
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

/** What a worker does with each message, a thread or a process alike. */
export interface Handler {
  run(job: Job): Promise<Reply>;
  /** The answer to a {@link StatsRequest}. */
  stats(): StatsReply;
}

export const isStatsRequest = (message: unknown): message is StatsRequest =>
  typeof message === "object" && message !== null && "stats" in message;

/** What a worker does with each job, a thread or a process alike. */
export function createHandler(limits: Limits): Handler {
  const cache = new Map<string, CompiledMapping>();
  const compiled = (job: Job): CompiledMapping => {
    let mapping = cache.get(job.key);
    if (mapping === undefined) {
      mapping = compileMapping(JSON.parse(job.source) as Mapping, limits);
      if (cache.size >= CACHE_SIZE) {
        cache.delete(cache.keys().next().value as string);
      }
    } else {
      cache.delete(job.key);
    }
    cache.set(job.key, mapping);
    return mapping;
  };
  return {
    async run(job) {
      try {
        return { id: job.id, ok: true, output: await compiled(job).run(job.input) };
      } catch (thrown) {
        return { id: job.id, ok: false, error: toMappingError(thrown, null).toData() };
      }
    },
    stats: () => ({ stats: { compiled: cache.size } }),
  };
}
