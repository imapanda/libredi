import { fork } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { MappingError, type MappingErrorCode } from "./errors.ts";
import { DEFAULT_LIMITS, type Limits, type Mapping } from "./evaluate.ts";
import type { Job, Reply } from "./serve.ts";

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
   * Where each worker runs. `thread` (the default): a worker thread, light (about 16 MiB) and
   * quick to start, but a document that exhausts its heap can now and then abort the whole
   * process instead of the worker alone. `process`: a child process of its own (about 40 MiB),
   * whose end never takes the pool down; use it where hostile mappings run, as in the translator.
   */
  readonly isolation?: "thread" | "process";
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
}

interface Pending {
  readonly job: Job;
  readonly resolve: (output: Record<string, unknown>) => void;
  readonly reject: (error: MappingError) => void;
}

/** A worker, thread or process, as the pool drives it. */
interface Runner {
  /** Throws when the job cannot be sent, such as an input that cannot be copied. */
  post(job: Job): void;
  /** Stops the worker; resolves once it is gone. */
  terminate(): Promise<void>;
  ref(): void;
  unref(): void;
}

interface Events {
  message(reply: Reply | "ready"): void;
  /** The worker cannot go on: it crashed, ran out of memory or exited. */
  failure(error: MappingError): void;
}

interface Slot {
  readonly worker: Runner;
  current: Pending | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The worker has loaded its code: until then, the time it takes to start does not count. */
  ready: boolean;
}

const failure = (code: MappingErrorCode, message: string): MappingError =>
  new MappingError({ code, message, field: null, position: null });

export function createMappingPool(options: PoolOptions = {}): MappingPool {
  const size = options.size ?? availableParallelism();
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const memoryMb = options.memoryMb ?? 128;
  const graceMs = options.graceMs ?? 100;
  const isolation = options.isolation ?? "thread";
  if (!Number.isSafeInteger(size) || size < 1) {
    throw new RangeError(`The pool needs at least one worker, not ${size}`);
  }

  // The mapping as JSON, taken when it is first given, and a key for the workers' caches.
  const sources = new WeakMap<Mapping, { key: number; source: string }>();
  let nextKey = 0;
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

  const outOfMemory = () =>
    failure("OUT_OF_MEMORY", `The document needed more than ${memoryMb} MiB of memory.`);

  const thread = (events: Events): Runner => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), {
      workerData: limits,
      resourceLimits: { maxOldGenerationSizeMb: memoryMb },
    });
    worker.on("message", events.message);
    worker.on("error", (error: NodeJS.ErrnoException) => {
      events.failure(
        error.code === "ERR_WORKER_OUT_OF_MEMORY"
          ? outOfMemory()
          : failure("WORKER_FAILED", `The worker stopped: ${error.message}`),
      );
    });
    worker.on("exit", (code) => {
      events.failure(failure("WORKER_FAILED", `The worker exited with status ${code}.`));
    });
    return {
      post: (job) => worker.postMessage(job),
      terminate: async () => {
        await worker.terminate();
      },
      ref: () => worker.ref(),
      unref: () => worker.unref(),
    };
  };

  const childProcess = (events: Events): Runner => {
    // Nothing of the environment of the pool reaches the process but its limits: no secret.
    const child = fork(fileURLToPath(new URL("./worker-process.ts", import.meta.url)), [], {
      execArgv: [`--max-old-space-size=${memoryMb}`],
      env: { LIBREDI_MAPPING_LIMITS: JSON.stringify(limits) },
      serialization: "advanced",
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    // The end of what the process wrote on its standard error says why it stopped.
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4096);
    });
    child.on("message", events.message);
    child.on("error", (error) => {
      events.failure(failure("WORKER_FAILED", `The worker process failed: ${error.message}`));
    });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.on("exit", (code, signal) => {
      events.failure(
        /heap limit|heap out of memory/i.test(stderr)
          ? outOfMemory()
          : failure(
              "WORKER_FAILED",
              `The worker process exited with ${signal ?? `status ${code}`}.`,
            ),
      );
    });
    return {
      post: (job) => {
        child.send(job);
      },
      terminate: async () => {
        if (child.exitCode === null && child.signalCode === null) {
          // Held, so that the event loop waits for the exit of an idle (unreferenced) process.
          child.ref();
          child.kill("SIGKILL");
        }
        await exited;
      },
      ref: () => {
        child.ref();
        child.channel?.ref();
      },
      unref: () => {
        child.unref();
        child.channel?.unref();
      },
    };
  };

  const start = (): Slot => {
    // The events reach the slot, which holds the worker that sends them.
    let self: Slot | undefined;
    const events: Events = {
      message: (reply) => {
        if (self) onMessage(self, reply);
      },
      failure: (error) => {
        if (self) discard(self, error);
      },
    };
    const worker = isolation === "process" ? childProcess(events) : thread(events);
    const slot: Slot = { worker, current: undefined, timer: undefined, ready: false };
    self = slot;
    slots.add(slot);
    return slot;
  };

  const onMessage = (slot: Slot, reply: Reply | "ready"): void => {
    if (reply === "ready") {
      slot.ready = true;
      if (slot.current !== undefined) arm(slot);
      return;
    }
    if (slot.current?.job.id !== reply.id) return;
    const pending = settle(slot);
    if (reply.ok) pending?.resolve(reply.output);
    else pending?.reject(new MappingError(reply.error));
    slot.worker.unref();
    dispatch();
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
      slot.worker.post(pending.job);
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
        known = { key: nextKey++, source: JSON.stringify(mapping) };
        sources.set(mapping, known);
      }
      const job: Job = { id: nextJob++, key: known.key, source: known.source, input };
      return new Promise((resolve, reject) => {
        queue.push({ job, resolve, reject });
        dispatch();
      });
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
