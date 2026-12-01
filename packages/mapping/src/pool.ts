import { type ChildProcess, fork } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { MappingError, type MappingErrorCode } from "./errors.ts";
import { DEFAULT_LIMITS, type Limits, type Mapping } from "./evaluate.ts";
import type { Job, Reply } from "./worker.ts";

export interface PoolOptions {
  /** Most workers. Default: one per core the process may use. */
  readonly size?: number;
  /** The limits of one document; those not given are {@link DEFAULT_LIMITS}. */
  readonly limits?: Partial<Limits>;
  /**
   * Most heap of a worker, in MiB. Default 128. In a process it is `--max-old-space-size`, in a
   * thread `resourceLimits.maxOldGenerationSizeMb`.
   */
  readonly memoryMb?: number;
  /**
   * How long after `timeoutMs` a worker that has not answered is terminated, in milliseconds.
   * JSONata checks the time limit between two steps and reports it first; this stops a single step
   * that does not end, such as a regular expression that backtracks. Default 100.
   */
  readonly graceMs?: number;
  /**
   * Where a worker runs. Default `"process"`: a document that exhausts the memory of its worker
   * aborts that process, V8 cannot do otherwise, and the pool goes on with a new one; the input and
   * the output go through JSON, which is what the browser preview sees. `"thread"` is lighter (a few
   * MiB per worker, no start-up of a process) but V8 aborts the **whole process** when a worker thread
   * runs out of memory in one allocation, which a hostile mapping can make it do: use it only for
   * mappings you trust.
   */
  readonly isolation?: "process" | "thread";
  /**
   * How long an idle worker is kept, in milliseconds, in a process: about 40 MiB each, which a
   * service that is idle should not hold. 0 keeps them for ever. Default 30 000 for processes; a
   * thread is never retired.
   */
  readonly idleMs?: number;
}

/** Runs mappings in workers that can be stopped: Node.js only. */
export interface MappingPool {
  /**
   * The output of `mapping` for `input`, or a {@link MappingError}. The mapping is read when it is
   * first given: changing the object afterwards changes nothing.
   */
  run(mapping: Mapping, input: unknown): Promise<Record<string, unknown>>;
  /** Stops every worker. The documents not mapped yet fail with `WORKER_FAILED`. */
  close(): Promise<void>;
  /** Workers alive now: they start when a document needs one, and a process is retired when it has been idle. */
  readonly workers: number;
  /** Where the workers run. */
  readonly isolation: "process" | "thread";
  /** The process ids of the workers alive now; none for threads. */
  readonly pids: readonly number[];
}

interface Pending {
  readonly job: Job;
  readonly resolve: (output: Record<string, unknown>) => void;
  readonly reject: (error: MappingError) => void;
}

/** A worker, in a process or in a thread: what the pool needs of either. */
interface Handle {
  /** The process id, for a worker that is one. */
  readonly pid?: number | undefined;
  /** Sends a document; throws when it cannot be sent (a circular input, a function). */
  post(job: Job): void;
  /** Stops the worker whatever it is doing. */
  terminate(): void;
  /** Does not keep the process of the pool alive while it waits for work. */
  ref(): void;
  unref(): void;
}

interface Slot {
  readonly handle: Handle;
  current: Pending | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** The worker has loaded its code: until then, the time it takes to start does not count. */
  ready: boolean;
}

const failure = (code: MappingErrorCode, message: string): MappingError =>
  new MappingError({ code, message, field: null, position: null });

/** What V8 says when it gives up on a worker that has run out of memory, on the error output of a process. */
const OUT_OF_MEMORY = /out of memory|heap limit|allocation failed/i;

export function createMappingPool(options: PoolOptions = {}): MappingPool {
  const size = options.size ?? availableParallelism();
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const memoryMb = options.memoryMb ?? 128;
  const graceMs = options.graceMs ?? 100;
  const isolation = options.isolation ?? "process";
  const idleMs = options.idleMs ?? (isolation === "process" ? 30_000 : 0);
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
    clearTimeout(slot.idleTimer);
    settle(slot)?.reject(error);
    slot.handle.terminate();
    dispatch();
  };

  /** Retires a worker that has had nothing to do for a while: a process is memory held for nothing. */
  const retireWhenIdle = (slot: Slot): void => {
    if (idleMs === 0) return;
    clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => {
      if (slot.current === undefined && slots.delete(slot)) slot.handle.terminate();
    }, idleMs);
    slot.idleTimer.unref();
  };

  const onReply = (slot: Slot, reply: Reply | "ready"): void => {
    if (reply === "ready") {
      slot.ready = true;
      if (slot.current !== undefined) arm(slot);
      return;
    }
    if (slot.current?.job.id !== reply.id) return;
    const pending = settle(slot);
    if (reply.ok) pending?.resolve(reply.output);
    else pending?.reject(new MappingError(reply.error));
    slot.handle.unref();
    retireWhenIdle(slot);
    dispatch();
  };

  const memoryFailure = (): MappingError =>
    failure("OUT_OF_MEMORY", `The document needed more than ${memoryMb} MiB of memory.`);

  const startThread = (slot: { current?: Slot }): Handle => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), {
      workerData: limits,
      resourceLimits: { maxOldGenerationSizeMb: memoryMb },
    });
    worker.on("message", (reply: Reply | "ready") => slot.current && onReply(slot.current, reply));
    worker.on("error", (error: NodeJS.ErrnoException) => {
      if (slot.current === undefined) return;
      discard(
        slot.current,
        error.code === "ERR_WORKER_OUT_OF_MEMORY"
          ? memoryFailure()
          : failure("WORKER_FAILED", `The worker stopped: ${error.message}`),
      );
    });
    worker.on("exit", (code) => {
      if (slot.current === undefined) return;
      discard(slot.current, failure("WORKER_FAILED", `The worker exited with status ${code}.`));
    });
    return {
      post: (job) => worker.postMessage(job),
      terminate: () => void worker.terminate(),
      ref: () => worker.ref(),
      unref: () => worker.unref(),
    };
  };

  const startProcess = (slot: { current?: Slot }): Handle => {
    const child: ChildProcess = fork(
      fileURLToPath(new URL("./worker.ts", import.meta.url)),
      [JSON.stringify(limits)],
      {
        execArgv: [`--max-old-space-size=${memoryMb}`],
        // The standard error is read, to tell a worker that ran out of memory from one that failed.
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        env: { PATH: process.env["PATH"] ?? "" },
      },
    );
    let errors = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errors.length < 4096) errors += chunk.toString();
    });
    child.on("message", (reply: Reply | "ready") => slot.current && onReply(slot.current, reply));
    child.on("error", (error) => {
      if (slot.current === undefined) return;
      discard(slot.current, failure("WORKER_FAILED", `The worker could not run: ${error.message}`));
    });
    child.on("exit", (code, signal) => {
      if (slot.current === undefined) return;
      // V8 aborts a process that has run out of memory (SIGABRT, status 134), saying why on stderr.
      const outOfMemory = OUT_OF_MEMORY.test(errors) || signal === "SIGABRT" || code === 134;
      discard(
        slot.current,
        outOfMemory
          ? memoryFailure()
          : failure("WORKER_FAILED", `The worker exited with ${signal ?? `status ${code}`}.`),
      );
    });
    return {
      pid: child.pid,
      post: (job) =>
        child.send(job, (error) => {
          // The queue of the channel refused it, or the child is gone: the exit says why.
          if (error !== null && slot.current?.current?.job.id === job.id) {
            discard(
              slot.current,
              failure("WORKER_FAILED", `The document could not be sent: ${error.message}`),
            );
          }
        }),
      terminate: () => void child.kill("SIGKILL"),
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
    const holder: { current?: Slot } = {};
    const handle = isolation === "process" ? startProcess(holder) : startThread(holder);
    const slot: Slot = {
      handle,
      current: undefined,
      timer: undefined,
      idleTimer: undefined,
      ready: false,
    };
    holder.current = slot;
    slots.add(slot);
    return slot;
  };

  const arm = (slot: Slot): void => {
    slot.timer = setTimeout(() => {
      discard(slot, failure("TIMEOUT", `The document took longer than ${limits.timeoutMs} ms.`));
    }, limits.timeoutMs + graceMs);
  };

  const send = (slot: Slot, pending: Pending): void => {
    clearTimeout(slot.idleTimer);
    slot.current = pending;
    slot.handle.ref();
    if (slot.ready) arm(slot);
    try {
      slot.handle.post(pending.job);
    } catch (thrown) {
      // The input cannot be sent (a function, a symbol, a circular object, a BigInt): the worker is fine.
      settle(slot)?.reject(failure("WORKER_FAILED", `The input cannot be sent: ${String(thrown)}`));
      slot.handle.unref();
      retireWhenIdle(slot);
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
    get workers() {
      return slots.size;
    },

    isolation,

    get pids() {
      return [...slots].flatMap((slot) => (slot.handle.pid === undefined ? [] : [slot.handle.pid]));
    },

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
      for (const slot of [...slots]) {
        slots.delete(slot);
        clearTimeout(slot.idleTimer);
        settle(slot)?.reject(failure("WORKER_FAILED", "The pool is closed."));
        slot.handle.terminate();
      }
    },
  };
}
