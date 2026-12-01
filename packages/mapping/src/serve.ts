import { type MappingErrorData, toMappingError } from "./errors.ts";
import { type CompiledMapping, compileMapping, type Limits, type Mapping } from "./evaluate.ts";

/** A document to map, as the pool sends it. */
export interface Job {
  readonly id: number;
  /** Names the mapping, the SHA-256 of its canonical JSON: the same key is always the same `source`. */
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

/**
 * Compiled mappings kept by a worker, the least recently used dropped first, and its compilation
 * with it. A few dozen: a flow uses one or two mappings, and a compiled mapping weighs hundreds of
 * KiB.
 */
const CACHE_SIZE = 32;

/** What a worker does with each job, a thread or a process alike. */
export function createHandler(limits: Limits): (job: Job) => Promise<Reply> {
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
  return async (job) => {
    try {
      return { id: job.id, ok: true, output: await compiled(job).run(job.input) };
    } catch (thrown) {
      return { id: job.id, ok: false, error: toMappingError(thrown, null).toData() };
    }
  };
}
