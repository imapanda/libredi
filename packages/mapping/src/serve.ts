import { type MappingErrorData, toMappingError } from "./errors.ts";
import { type CompiledMapping, compileMapping, type Limits, type Mapping } from "./evaluate.ts";

/** A document to map, as the pool sends it. */
export interface Job {
  readonly id: number;
  /** Names the mapping: the same key is always the same `source`. */
  readonly key: number;
  /** The mapping as JSON, parsed and compiled once per worker. */
  readonly source: string;
  readonly input: unknown;
}

export type Reply =
  | { readonly id: number; readonly ok: true; readonly output: Record<string, unknown> }
  | { readonly id: number; readonly ok: false; readonly error: MappingErrorData };

/** Compiled mappings kept by a worker, the least recently used dropped first. */
const CACHE_SIZE = 256;

/** What a worker does with each job, a thread or a process alike. */
export function createHandler(limits: Limits): (job: Job) => Promise<Reply> {
  const cache = new Map<number, CompiledMapping>();
  const compiled = (job: Job): CompiledMapping => {
    let mapping = cache.get(job.key);
    if (mapping === undefined) {
      mapping = compileMapping(JSON.parse(job.source) as Mapping, limits);
      if (cache.size >= CACHE_SIZE) {
        cache.delete(cache.keys().next().value as number);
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
