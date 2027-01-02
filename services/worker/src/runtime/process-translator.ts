import { type Mapping, MappingError } from "@libredi/mapping";
import {
  createMappingPool,
  type MappingSource,
  mappingSource,
  timeFor,
} from "@libredi/mapping/pool";
import { type Archive, MappingFailed, type Translator } from "../pipeline/ports.ts";

/**
 * The worker without the translator service (no LIBREDI_TRANSLATOR_URL), as on a developer's
 * machine: its mappings run here, in a process of their own with the limits that the service gives
 * them (docs/translator.md), and never in the process that holds the queues. One process: a worker
 * is given the memory of a worker, and a deployment that maps many documents runs the service.
 */
export class ProcessTranslator implements Translator {
  readonly #archive: Archive;
  readonly #pool: ReturnType<typeof createMappingPool>;
  /** Each mapping as the pool takes it, written once: the worker keeps its flows. */
  readonly #sources = new WeakMap<Mapping, MappingSource>();

  constructor(archive: Archive, processUrl?: URL, createPool = createMappingPool) {
    this.#archive = archive;
    this.#pool = createPool({
      size: 1,
      isolation: "process",
      ...(processUrl === undefined ? {} : { processUrl }),
    });
  }

  async runMapping(mapping: Mapping, inputSha256: string): Promise<string> {
    let source = this.#sources.get(mapping);
    if (source === undefined) {
      source = mappingSource(mapping);
      this.#sources.set(mapping, source);
    }
    const input = await this.#archive.get(inputSha256);
    let output: Uint8Array;
    try {
      output = await this.#pool.runJson(source, input, { timeoutMs: timeFor(input.length) });
    } catch (error) {
      // A process that ended by itself, or a pool that is closed, says nothing of the document: the
      // job is tried again, as on a 503 of the service.
      if (error instanceof MappingError && error.code !== "WORKER_FAILED") {
        throw new MappingFailed(error.code, error.field, error.message);
      }
      throw error;
    }
    return this.#archive.put(output);
  }

  /** Ends its process, once the jobs are over. */
  close(): Promise<void> {
    return this.#pool.close();
  }
}

/**
 * Where the process of the mappings is in the bundle of the service, beside `main.js` (the "build"
 * script of package.json); undefined from the sources, where the package finds its own.
 */
export const bundledMappingWorker = (moduleUrl: string): URL | undefined =>
  moduleUrl.endsWith(".js") ? new URL("./mapping-worker.js", moduleUrl) : undefined;
