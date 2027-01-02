import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import nodeModule from "node:module";
import { availableParallelism } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { type LimitName, MappingError, type MappingErrorCode, overLimit } from "./errors.ts";
import type { Mapping } from "./evaluate.ts";
import { DEFAULT_LIMITS, type Limits } from "./limits.ts";
import type { HeapReply, HeapRequest, Job, Reply, StatsReply, StatsRequest } from "./serve.ts";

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
   * Most documents waiting for a worker; one more is refused with `BUSY` at once, so that a flood
   * of slow documents cannot hold the memory of the caller. Default: no limit.
   */
  readonly maxQueue?: number;
  /**
   * Where each worker runs. `thread` (the default): a worker thread, light (about 55 MiB once it
   * has worked) and quick to start, but a document that exhausts its heap can now and then abort
   * the whole process instead of the worker alone. `process`: a child process of its own (about
   * 100 MiB), whose end never takes the pool down and which can reach nothing; use it where hostile
   * mappings run, as in the translator.
   */
  readonly isolation?: "thread" | "process";
  /**
   * The script of a worker thread. Default: `worker.ts` next to this file. A service bundled with
   * esbuild bundles `worker.ts` as a second entry point and gives its location here.
   */
  readonly workerUrl?: URL;
  /** The script of a worker process (isolation `process`), likewise. Default: `worker-process.ts`. */
  readonly processUrl?: URL;
  /**
   * How long a worker may have nothing to do before it is stopped, in milliseconds. A process holds
   * tens of MiB for nothing while a service is idle, and the next document starts a new one, which
   * takes a few tens of milliseconds. 0 keeps the workers for ever. Default 30 000 for
   * `process`, 0 for `thread` (a thread is light).
   */
  readonly idleMs?: number;
  /**
   * How long a worker may take to load its code, in milliseconds, before it is given up and its
   * document fails with `WORKER_FAILED`. Default 30 000: a worker starts in tens of milliseconds.
   */
  readonly startMs?: number;
}

/** Runs mappings in worker threads that can be stopped: Node.js only. */
export interface MappingPool {
  /**
   * The output of `mapping` for `input`, or a {@link MappingError}. The mapping is read when it is
   * first given: changing the object afterwards changes nothing.
   */
  run(mapping: Mapping, input: unknown): Promise<Record<string, unknown>>;
  /**
   * Stops every worker, and resolves once each has exited. The documents not mapped yet fail with
   * `WORKER_FAILED`. Called again, it gives the same promise: every caller waits for the workers.
   */
  close(): Promise<void>;
  /** The heap each running worker uses, in bytes: for metrics and tests. */
  heapUsed(): Promise<number[]>;
  /** How many mappings each running worker keeps compiled: for metrics and tests. */
  compiledMappings(): Promise<number[]>;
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
  /** The heap the worker uses, in bytes. */
  heapUsed(): Promise<number>;
  /** How many mappings the worker keeps compiled. */
  compiledMappings(): Promise<number>;
}

/** What V8 writes when a process runs out of heap. */
const HEAP_EXHAUSTED = /heap limit|heap out of memory/i;

const isStatsReply = (message: unknown): message is StatsReply =>
  typeof message === "object" && message !== null && "stats" in message;

interface Events {
  message(reply: Reply | "ready"): void;
  /** The worker cannot go on: it crashed, ran out of memory or exited. */
  failure(error: MappingError): void;
}

interface Slot {
  readonly worker: Runner;
  current: Pending | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Stops the worker when it has been idle for `idleMs`. */
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Questions that the pool has put to the worker (its heap, its compiled mappings), not answered. */
  asking: number;
  /** The worker has loaded its code: until then, the time it takes to start does not count. */
  ready: boolean;
  /** Gives the worker up when it does not become ready. */
  startTimer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Why a value is not JSON data, or undefined when it is. A worker receives the input by structured
 * clone, which also accepts cycles, Maps, Dates and big integers that the browser preview, which
 * reads JSON, never sees: both must see the same document.
 */
function notJson(value: unknown): string | undefined {
  const stack: [unknown, string][] = [[value, "the input"]];
  const ancestors = new Set<object>();
  const leaving = Symbol("leaving");
  while (stack.length > 0) {
    const [item, path] = stack.pop() as [unknown, string];
    if (item === leaving) {
      ancestors.delete(stack.pop()?.[0] as object);
      continue;
    }
    if (item === null || typeof item === "string" || typeof item === "boolean") continue;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) return `${path} is ${item}`;
      continue;
    }
    if (typeof item !== "object")
      return `${path} is ${typeof item === "undefined" ? "undefined" : `a ${typeof item}`}`;
    if (ancestors.has(item)) return `${path} contains itself`;
    const prototype = Object.getPrototypeOf(item);
    if (!Array.isArray(item) && prototype !== Object.prototype && prototype !== null) {
      return `${path} is a ${prototype?.constructor?.name ?? "special object"}`;
    }
    ancestors.add(item);
    stack.push([item, path], [leaving, path]);
    if (Array.isArray(item)) {
      for (let i = item.length - 1; i >= 0; i--) {
        if (!(i in item)) return `${path}[${i}] is missing`;
        stack.push([item[i], `${path}[${i}]`]);
      }
    } else {
      for (const [key, child] of Object.entries(item)) {
        if (child !== undefined) stack.push([child, `${path}.${key}`]);
      }
    }
  }
  return undefined;
}

const failure = (code: MappingErrorCode, message: string, limit?: LimitName): MappingError =>
  new MappingError({ code, message, field: null, position: null, ...(limit ? { limit } : {}) });

/** The file a path leads to, or the path itself when there is none: the worker then says so. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The options of Node.js that take from a worker process what no mapping needs, so that an
 * expression that got out of JSONata would still find nothing to reach: no file but its own code, no
 * process, no thread, no native addon, no text run as code, and no network (from Node.js 25).
 */
function confinement(processUrl: URL | undefined): string[] {
  // A bundle is one file. From the sources, the worker reads this package and JSONata.
  const readable =
    processUrl === undefined
      ? [
          fileURLToPath(new URL("..", import.meta.url)),
          // Not by its name alone: a bundle may declare `createRequire` in its banner, as the api's.
          dirname(
            realpathSync(nodeModule.createRequire(import.meta.url).resolve("jsonata/package.json")),
          ),
        ]
      : [realPath(fileURLToPath(processUrl))];
  return [
    "--permission",
    ...readable.map((path) => `--allow-fs-read=${path}`),
    "--disallow-code-generation-from-strings",
  ];
}

export function createMappingPool(options: PoolOptions = {}): MappingPool {
  const size = options.size ?? availableParallelism();
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const memoryMb = options.memoryMb ?? 128;
  const graceMs = options.graceMs ?? 100;
  const maxQueue = options.maxQueue ?? Number.POSITIVE_INFINITY;
  const isolation = options.isolation ?? "thread";
  const idleMs = options.idleMs ?? (isolation === "process" ? 30_000 : 0);
  const startMs = options.startMs ?? 30_000;
  const workerUrl = options.workerUrl ?? new URL("./worker.ts", import.meta.url);
  const processUrl = options.processUrl ?? new URL("./worker-process.ts", import.meta.url);
  if (!Number.isSafeInteger(size) || size < 1) {
    throw new RangeError(`The pool needs at least one worker, not ${size}`);
  }

  // The mapping as JSON, taken when it is first given, and a key for the workers' caches.
  // The key is the SHA-256 of that JSON, as written: it names the content and its order (the order
  // of the fields is the order of the output, #533), not the object. A service that parses its
  // mapping again for each document (the translator, from each request) still gets one compiled
  // copy per worker, as long as the mapping is written in one order. Keyed by object, each worker compiled and kept a copy per
  // document, until its heap ran out and the document in hand failed with OUT_OF_MEMORY.
  const sources = new WeakMap<Mapping, { key: string; source: string }>();
  let nextJob = 0;
  const slots = new Set<Slot>();
  const queue: Pending[] = [];
  let closed = false;
  let closing: Promise<void> | undefined;

  /** The workers that are being stopped: `close` waits for them too. */
  const ending = new Set<Promise<void>>();
  const stop = (slot: Slot): void => {
    const ended = slot.worker.terminate().finally(() => ending.delete(ended));
    ending.add(ended);
  };

  const settle = (slot: Slot): Pending | undefined => {
    const pending = slot.current;
    clearTimeout(slot.timer);
    slot.current = undefined;
    slot.timer = undefined;
    return pending;
  };

  /** Stops a worker that has had nothing to do for a while: a process is memory held for nothing. */
  const retireWhenIdle = (slot: Slot, after = idleMs): void => {
    if (idleMs === 0) return;
    clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => {
      if (slot.current !== undefined) return;
      // Not while the pool is waiting for an answer of the worker: a worker that is stopped does
      // not answer, and `heapUsed()` would wait for ever.
      if (slot.asking > 0) {
        retireWhenIdle(slot, 100);
        return;
      }
      if (slots.delete(slot)) stop(slot);
    }, after);
    // An idle worker must not keep the process of the service alive either.
    slot.idleTimer.unref();
  };

  /** Removes a worker that cannot go on, fails its document, and starts the next one. */
  const discard = (slot: Slot, error: MappingError): void => {
    if (!slots.delete(slot)) return;
    clearTimeout(slot.idleTimer);
    clearTimeout(slot.startTimer);
    settle(slot)?.reject(error);
    stop(slot);
    dispatch();
  };

  const outOfMemory = () =>
    failure(
      "OUT_OF_MEMORY",
      `The document needed more than ${memoryMb} MiB of memory (limit memoryMb)`,
      "memoryMb",
    );

  const thread = (events: Events): Runner => {
    const worker = new Worker(workerUrl, {
      workerData: limits,
      // A thread shares the process of the pool, but not its environment.
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: memoryMb },
    });
    // Answers to stats requests come in the order they were asked, between the replies to jobs.
    const statsAsked: ((compiled: number) => void)[] = [];
    worker.on("message", (message: Reply | "ready" | StatsReply) => {
      if (isStatsReply(message)) statsAsked.shift()?.(message.stats.compiled);
      else events.message(message);
    });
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
      heapUsed: async () => (await worker.getHeapStatistics()).used_heap_size,
      compiledMappings: () =>
        new Promise((resolve) => {
          statsAsked.push(resolve);
          worker.postMessage({ stats: true } satisfies StatsRequest);
        }),
    };
  };

  let confined: readonly string[] | undefined;
  const childProcess = (events: Events): Runner => {
    confined ??= confinement(options.processUrl);
    // Nothing of the environment of the pool reaches the process but its limits: no secret.
    const child = fork(fileURLToPath(processUrl), [], {
      execArgv: [`--max-old-space-size=${memoryMb}`, ...confined],
      env: { LIBREDI_MAPPING_LIMITS: JSON.stringify(limits) },
      serialization: "advanced",
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    // Whether the process ran out of heap, read from its standard error as it comes. V8 writes
    // the message before a native trace that can be long (it holds the path of node), so a window
    // over the end of the output can miss it; the last bytes of each chunk are carried over, so
    // that a message cut between two chunks is still found.
    let heapExhausted = false;
    let carry = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = carry + chunk.toString("utf8");
      if (HEAP_EXHAUSTED.test(text)) heapExhausted = true;
      carry = text.slice(-64);
    });
    // The heap is asked over the same channel as the jobs; its answers are told apart by their shape.
    const heapAsked: ((bytes: number) => void)[] = [];
    const statsAsked: ((compiled: number) => void)[] = [];
    child.on("message", (message: Reply | "ready" | HeapReply | StatsReply) => {
      if (typeof message === "object" && "heap" in message) heapAsked.shift()?.(message.heap);
      else if (isStatsReply(message)) statsAsked.shift()?.(message.stats.compiled);
      else events.message(message);
    });
    /** Sends a request over the channel; the answer reaches the first of `asked`. */
    const ask = <T>(asked: ((value: T) => void)[], request: HeapRequest | StatsRequest) =>
      new Promise<T>((resolve, reject) => {
        asked.push(resolve);
        child.send(request, (error) => {
          if (error) {
            asked.splice(asked.indexOf(resolve), 1);
            reject(error);
          }
        });
      });
    child.on("error", (error) => {
      events.failure(failure("WORKER_FAILED", `The worker process failed: ${error.message}`));
    });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    // Classified on close, once its standard error has been read to the end: exit can come first.
    child.on("close", (code, signal) => {
      events.failure(
        heapExhausted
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
      heapUsed: () => ask(heapAsked, "heap"),
      compiledMappings: () => ask(statsAsked, { stats: true }),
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
    const slot: Slot = {
      worker,
      current: undefined,
      timer: undefined,
      idleTimer: undefined,
      asking: 0,
      ready: false,
      startTimer: undefined,
    };
    self = slot;
    slot.startTimer = setTimeout(() => {
      discard(slot, failure("WORKER_FAILED", `The worker did not start within ${startMs} ms.`));
    }, startMs);
    slot.startTimer.unref();
    slots.add(slot);
    return slot;
  };

  const onMessage = (slot: Slot, reply: Reply | "ready"): void => {
    if (reply === "ready") {
      slot.ready = true;
      clearTimeout(slot.startTimer);
      if (slot.current !== undefined) arm(slot);
      return;
    }
    if (slot.current?.job.id !== reply.id) return;
    const pending = settle(slot);
    if (reply.ok) pending?.resolve(reply.output);
    else pending?.reject(new MappingError(reply.error));
    slot.worker.unref();
    retireWhenIdle(slot);
    dispatch();
  };

  const arm = (slot: Slot): void => {
    slot.timer = setTimeout(() => {
      discard(slot, overLimit("timeoutMs", limits));
    }, limits.timeoutMs + graceMs);
  };

  const send = (slot: Slot, pending: Pending): void => {
    clearTimeout(slot.idleTimer);
    slot.current = pending;
    slot.worker.ref();
    if (slot.ready) arm(slot);
    try {
      slot.worker.post(pending.job);
    } catch (thrown) {
      // The input cannot be copied to a worker (a function, a symbol): the worker is fine.
      settle(slot)?.reject(failure("WORKER_FAILED", `The input cannot be sent: ${String(thrown)}`));
      slot.worker.unref();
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
    run(mapping, input) {
      if (closed) return Promise.reject(failure("WORKER_FAILED", "The pool is closed."));
      if (queue.length >= maxQueue) {
        return Promise.reject(failure("BUSY", `${queue.length} documents are already waiting.`));
      }
      const problem = notJson(input);
      if (problem !== undefined) {
        return Promise.reject(failure("INVALID_INPUT", `The input is not JSON data: ${problem}.`));
      }
      let known = sources.get(mapping);
      if (known === undefined) {
        // As written: the order of the fields is the order of the output (#533), so two orders
        // are two mappings, compiled and cached apart.
        const source = JSON.stringify(mapping);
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
          slot.asking += 1;
          try {
            return await slot.worker.heapUsed();
          } finally {
            slot.asking -= 1;
            if (slot.current === undefined) slot.worker.unref();
          }
        }),
      );
    },

    async compiledMappings() {
      return Promise.all(
        [...slots].map(async (slot) => {
          // An idle worker is unref'd: keep the process up until it answers.
          slot.worker.ref();
          slot.asking += 1;
          try {
            return await slot.worker.compiledMappings();
          } finally {
            slot.asking -= 1;
            if (slot.current === undefined) slot.worker.unref();
          }
        }),
      );
    },

    close() {
      // A second call (the server closing, then the service's own shutdown) must not resolve
      // before the workers the first one stops have exited.
      closing ??= (async () => {
        closed = true;
        for (const pending of queue.splice(0)) {
          pending.reject(failure("WORKER_FAILED", "The pool is closed."));
        }
        for (const slot of [...slots]) {
          slots.delete(slot);
          clearTimeout(slot.idleTimer);
          clearTimeout(slot.startTimer);
          settle(slot)?.reject(failure("WORKER_FAILED", "The pool is closed."));
          stop(slot);
        }
        await Promise.all(ending);
      })();
      return closing;
    },
  };
}
