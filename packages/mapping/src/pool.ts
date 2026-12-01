import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { MappingError, type MappingErrorCode } from "./errors.ts";
import { DEFAULT_LIMITS, type Limits, type Mapping } from "./evaluate.ts";
import type { Job, Reply, StatsReply, StatsRequest } from "./worker.ts";

export interface PoolOptions {
  /** Most worker threads. Default: one per core the process may use. */
  readonly size?: number;
  /** The limits of one document; those not given are {@link DEFAULT_LIMITS}. */
  readonly limits?: Partial<Limits>;
  /** Most heap of a worker, in MiB (`resourceLimits.maxOldGenerationSizeMb`). Default 128. */
  readonly memoryMb?: number;
  /**
   * How long after `timeoutMs` a worker that has not answered is terminated, in milliseconds.
   * JSONata checks the time limit between two steps and reports it first; this stops a single step
   * that does not end, such as a regular expression that backtracks. Default 100.
   */
  readonly graceMs?: number;
  /**
   * The worker's script. Default: `worker.ts` next to this file. A service bundled with esbuild
   * bundles `worker.ts` as a second entry point and gives its location here.
   */
  readonly workerUrl?: URL;
}

/** Runs mappings in worker threads that can be stopped: Node.js only. */
export interface MappingPool {
  /**
   * The output of `mapping` for `input`, or a {@link MappingError}. The mapping is read when it is
   * first given: changing the object afterwards changes nothing.
   */
  run(mapping: Mapping, input: unknown): Promise<Record<string, unknown>>;
  /** Stops every worker. The documents not mapped yet fail with `WORKER_FAILED`. */
  close(): Promise<void>;
  /** The heap each running worker uses, in bytes: for metrics and tests. */
  heapUsed(): Promise<number[]>;
  /** How many mappings each running worker keeps compiled: for metrics and tests. */
  compiledMappings(): Promise<number[]>;
}

/** JSON with the keys of every object sorted: equal mappings give the same text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : item,
  );
}

interface Pending {
  readonly job: Job;
  readonly resolve: (output: Record<string, unknown>) => void;
  readonly reject: (error: MappingError) => void;
}

interface Slot {
  readonly worker: Worker;
  current: Pending | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The worker has loaded its code: until then, the time it takes to start does not count. */
  ready: boolean;
  /** Callers waiting for the worker's statistics, answered in order. */
  readonly stats: ((compiled: number) => void)[];
}

const failure = (code: MappingErrorCode, message: string): MappingError =>
  new MappingError({ code, message, field: null, position: null });

export function createMappingPool(options: PoolOptions = {}): MappingPool {
  const size = options.size ?? availableParallelism();
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const memoryMb = options.memoryMb ?? 128;
  const graceMs = options.graceMs ?? 100;
  const workerUrl = options.workerUrl ?? new URL("./worker.ts", import.meta.url);
  if (!Number.isSafeInteger(size) || size < 1) {
    throw new RangeError(`The pool needs at least one worker, not ${size}`);
  }

  // The mapping as JSON, taken when it is first given, and a key for the workers' caches.
  // The key is the SHA-256 of the canonical JSON: it names the content, not the object. A service
  // that parses its mapping again for each document (the translator, from each request) still gets
  // one compiled copy per worker. Keyed by object, each worker compiled and kept a copy per
  // document, until its heap ran out and the document in hand failed with OUT_OF_MEMORY.
  const sources = new WeakMap<Mapping, { key: string; source: string }>();
  let nextJob = 0;
  const slots = new Set<Slot>();
  const queue: Pending[] = [];
  let closed = false;

  const settle = (slot: Slot): Pending | undefined => {
    const pending = slot.current;
    clearTimeout(slot.timer);
    slot.current = undefined;
    slot.timer = undefined;
    return pending;
  };

  /** Removes a worker that cannot go on, fails its document, and starts the next one. */
  const discard = (slot: Slot, error: MappingError): void => {
    if (!slots.delete(slot)) return;
    settle(slot)?.reject(error);
    void slot.worker.terminate();
    dispatch();
  };

  const start = (): Slot => {
    const worker = new Worker(workerUrl, {
      workerData: limits,
      resourceLimits: { maxOldGenerationSizeMb: memoryMb },
    });
    const slot: Slot = { worker, current: undefined, timer: undefined, ready: false, stats: [] };
    worker.on("message", (reply: Reply | StatsReply | "ready") => {
      if (typeof reply === "object" && "stats" in reply) {
        slot.stats.shift()?.(reply.stats.compiled);
        return;
      }
      if (reply === "ready") {
        slot.ready = true;
        if (slot.current !== undefined) arm(slot);
        return;
      }
      if (slot.current?.job.id !== reply.id) return;
      const pending = settle(slot);
      if (reply.ok) pending?.resolve(reply.output);
      else pending?.reject(new MappingError(reply.error));
      worker.unref();
      dispatch();
    });
    worker.on("error", (error: NodeJS.ErrnoException) => {
      discard(
        slot,
        error.code === "ERR_WORKER_OUT_OF_MEMORY"
          ? failure("OUT_OF_MEMORY", `The document needed more than ${memoryMb} MiB of memory.`)
          : failure("WORKER_FAILED", `The worker stopped: ${error.message}`),
      );
    });
    worker.on("exit", (code) => {
      discard(slot, failure("WORKER_FAILED", `The worker exited with status ${code}.`));
    });
    slots.add(slot);
    return slot;
  };

  const arm = (slot: Slot): void => {
    slot.timer = setTimeout(() => {
      discard(slot, failure("TIMEOUT", `The document took longer than ${limits.timeoutMs} ms.`));
    }, limits.timeoutMs + graceMs);
  };

  const send = (slot: Slot, pending: Pending): void => {
    slot.current = pending;
    slot.worker.ref();
    if (slot.ready) arm(slot);
    try {
      slot.worker.postMessage(pending.job);
    } catch (thrown) {
      // The input cannot be copied to a worker (a function, a symbol): the worker is fine.
      settle(slot)?.reject(failure("WORKER_FAILED", `The input cannot be sent: ${String(thrown)}`));
      slot.worker.unref();
    }
  };

  const dispatch = (): void => {
    while (queue.length > 0) {
      let slot = [...slots].find((candidate) => candidate.current === undefined);
      if (slot === undefined) {
        if (slots.size >= size) return;
        slot = start();
      }
      send(slot, queue.shift() as Pending);
    }
  };

  return {
    run(mapping, input) {
      if (closed) return Promise.reject(failure("WORKER_FAILED", "The pool is closed."));
      let known = sources.get(mapping);
      if (known === undefined) {
        const source = canonicalJson(mapping);
        known = { key: createHash("sha256").update(source).digest("hex"), source };
        sources.set(mapping, known);
      }
      const job: Job = { id: nextJob++, key: known.key, source: known.source, input };
      return new Promise((resolve, reject) => {
        queue.push({ job, resolve, reject });
        dispatch();
      });
    },

    async heapUsed() {
      return Promise.all(
        [...slots].map(async (slot) => {
          // An idle worker is unref'd: keep the process up until it answers.
          slot.worker.ref();
          try {
            return (await slot.worker.getHeapStatistics()).used_heap_size;
          } finally {
            if (slot.current === undefined) slot.worker.unref();
          }
        }),
      );
    },

    async compiledMappings() {
      return Promise.all(
        [...slots].map(async (slot) => {
          slot.worker.ref();
          try {
            return await new Promise<number>((resolve) => {
              slot.stats.push(resolve);
              slot.worker.postMessage({ stats: true } satisfies StatsRequest);
            });
          } finally {
            if (slot.current === undefined) slot.worker.unref();
          }
        }),
      );
    },

    async close() {
      closed = true;
      for (const pending of queue.splice(0)) {
        pending.reject(failure("WORKER_FAILED", "The pool is closed."));
      }
      const stopping = [...slots].map((slot) => {
        slots.delete(slot);
        settle(slot)?.reject(failure("WORKER_FAILED", "The pool is closed."));
        return slot.worker.terminate();
      });
      await Promise.all(stopping);
    },
  };
}
