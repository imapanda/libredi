import { parentPort, workerData } from "node:worker_threads";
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

/**
 * Compiled mappings kept by a worker, the least recently used dropped first, and its compilation
 * with it. A few dozen: a flow uses one or two mappings, and a compiled mapping weighs hundreds of
 * KiB.
 */
const CACHE_SIZE = 32;

const limits = workerData as Limits;
const cache = new Map<string, CompiledMapping>();

function compiled(job: Job): CompiledMapping {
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
}

/** Asks a worker how many mappings it keeps compiled, for tests and metrics. */
export interface StatsRequest {
  readonly stats: true;
}

export interface StatsReply {
  readonly stats: { readonly compiled: number };
}

parentPort?.on("message", async (job: Job | StatsRequest) => {
  if ("stats" in job) {
    parentPort?.postMessage({ stats: { compiled: cache.size } } satisfies StatsReply);
    return;
  }
  let reply: Reply;
  try {
    reply = { id: job.id, ok: true, output: await compiled(job).run(job.input) };
  } catch (thrown) {
    reply = { id: job.id, ok: false, error: toMappingError(thrown, null).toData() };
  }
  parentPort?.postMessage(reply);
});

// Sent once the code is loaded: the pool starts counting the time of a document from here.
parentPort?.postMessage("ready");
