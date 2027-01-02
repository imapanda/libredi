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
import { processorMs, residentBytes, stopFirst } from "./resident.ts";
import type {
  HeapReply,
  HeapRequest,
  Job,
  Output,
  Reply,
  StatsReply,
  StatsRequest,
} from "./serve.ts";

export interface PoolOptions {
  /** Most worker threads. Default: one per core the process may use. */
  readonly size?: number;
  /** The limits of one document; those not given are {@link DEFAULT_LIMITS}. */
  readonly limits?: Partial<Limits>;
  /** Most heap of a worker, in MiB (`resourceLimits.maxOldGenerationSizeMb`). Default 128. */
  readonly memoryMb?: number;
  /**
   * Most memory of a worker process as a whole, in MiB: its heap, and all that lives outside it,
   * which `memoryMb` does not count. Past it the process is stopped and its document fails with
   * `OUT_OF_MEMORY`. Default: {@link processMemoryMb} of `memoryMb`. Isolation `process` on Linux
   * only: the memory of a thread is that of the whole service.
   */
  readonly residentMb?: number;
  /**
   * How long after `timeoutMs` a worker that has not answered is terminated, in milliseconds.
   * JSONata checks the time limit between two steps and reports it first; this stops a single step
   * that does not end, such as a regular expression that backtracks. Default 100.
   */
  readonly graceMs?: number;
  /**
   * Longest a document may be in a worker by the clock, in milliseconds. `timeoutMs` counts the time
   * the processor gives to a document, where the system says it (a process, on Linux), so that a
   * machine with too much to do does not fail the documents it is slow on. Past ten times its
   * `timeoutMs` (5 s at least), or this if it is less, the document fails with `WORKER_FAILED`, to be sent again
   * when the machine is free. Default: no more than the ten times.
   */
  readonly longestMs?: number;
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
  /**
   * Told of each worker that ends, for metrics, and for a log when one failed by itself: its
   * document may run again and succeed, and nobody else would hear of it. `error` quotes nothing of
   * a document.
   */
  readonly onWorkerEnd?: (reason: WorkerEnd, error?: MappingError) => void;
  /** Told of each document a worker has answered, mapped or not: the workers work. */
  readonly onAnswer?: () => void;
}

/**
 * What a worker process may hold besides its heap, in MiB: Node.js and the code (about 80), the young
 * generation of V8 (48), the document on its way in and out, the stack of a regular expression.
 */
const OUTSIDE_THE_HEAP_MB = 160;

/**
 * The semi-spaces of the young generation, in MiB: there are three. Node.js gives them as much as the
 * machine allows, whatever the limit on the heap: a worker of 128 MiB of heap took 350 MiB at its
 * limit, and takes 230 with this.
 */
const SEMI_SPACE_MB = 16;

/** The most a worker process of a pool takes, in MiB, for a heap of `memoryMb`: to size a service. */
export const processMemoryMb = (memoryMb: number): number => memoryMb + OUTSIDE_THE_HEAP_MB;

/**
 * The least the clock gives a document, whatever its time: a machine may stop for a second, and a
 * document that was given 50 ms is not to be blamed for it, nor given back.
 */
const LEAST_PATIENCE_MS = 5_000;

/** A document this quick is not worth a look at its memory: most end within a few milliseconds. */
const WATCH_EVERY_MS = 25;

/**
 * A mapping as the workers receive it: its JSON as written, and the SHA-256 of it that names it in
 * their caches. It is all a caller needs to keep of a mapping between two documents.
 */
export interface MappingSource {
  readonly key: string;
  readonly source: string;
}

/**
 * The source of a mapping. As written: the order of the fields is the order of the output (#533), so
 * two orders are two mappings, compiled and cached apart.
 */
export function mappingSource(mapping: Mapping): MappingSource {
  const source = JSON.stringify(mapping);
  return { key: createHash("sha256").update(source).digest("hex"), source };
}

/**
 * Why a worker ended: it had nothing to do (`idle`), it was stopped for the `time` or the `memory` of
 * its document, it ended or never started by itself (`failed`), or the pool closed.
 */
export type WorkerEnd = "idle" | "time" | "memory" | "failed" | "closed";

/** The workers of a pool, by what they do. */
export interface WorkerCounts {
  readonly busy: number;
  readonly idle: number;
  /** Told to stop, and not gone yet: they still have their memory and their place. */
  readonly stopping: number;
}

/** What a limit of time is given for: most documents are smaller, and have it whole. */
const TIMED_BYTES = 1024 * 1024;

/**
 * The time of a document of so many bytes: `timeoutMs` for each MiB, and for one at least. Mapping
 * takes as long as the document is long. With one limit for all, either an honest file of 20,000
 * lines fails for good, or a small one may loop for as long as that takes.
 */
export const timeFor = (bytes: number, timeoutMs: number = DEFAULT_LIMITS.timeoutMs): number =>
  Math.ceil(timeoutMs * Math.max(1, bytes / TIMED_BYTES));

export interface DocumentOptions {
  /** The time of this document, in milliseconds, when it is not that of the limits of the pool. */
  readonly timeoutMs?: number;
  /**
   * When the caller stops waiting for it, as `performance.now()` gives it: a document still in a worker
   * then is given back with `WORKER_FAILED`.
   */
  readonly until?: number;
  /** Called when a worker takes the document: what it waited is not what it cost. */
  readonly onStart?: () => void;
}

/** Runs mappings in worker threads that can be stopped: Node.js only. */
export interface MappingPool {
  /**
   * The output of `mapping` for `input`, or a {@link MappingError}. The mapping is read when it is
   * first given: changing the object afterwards changes nothing.
   */
  run(mapping: Mapping, input: unknown): Promise<Record<string, unknown>>;
  /**
   * The same for a document that is still a file: `input` is JSON in UTF-8, and so is the output.
   * The worker reads the one and writes the other, within the limits of the document, so that the
   * process of the pool never holds more of a document than its bytes, whatever they say: a few
   * megabytes of brackets are gigabytes of lists. Bytes that are not JSON fail with `INVALID_INPUT`.
   * An output that is not the canonical document that `flow` says the mapping gives fails with
   * `CANONICAL_INVALID` (#638): what this returns is stored, and the next mapping reads it.
   */
  runJson(
    mapping: MappingSource,
    input: Uint8Array,
    options?: DocumentOptions,
  ): Promise<Uint8Array>;
  /**
   * Stops every worker, and resolves once each has exited. The documents not mapped yet fail with
   * `WORKER_FAILED`. Called again, it gives the same promise: every caller waits for the workers.
   */
  close(): Promise<void>;
  /** How many workers there are now, by what they do: for metrics. */
  workers(): WorkerCounts;
  /** The heap each running worker uses, in bytes: for tests. */
  heapUsed(): Promise<number[]>;
  /** How many mappings each running worker keeps compiled: for metrics and tests. */
  compiledMappings(): Promise<number[]>;
}

interface Pending {
  readonly job: Job;
  /**
   * It was in a worker that ended, and it is not known whether the document was the cause: it runs
   * again, once, in a worker that has done nothing else.
   */
  alone?: true;
  readonly resolve: (output: Output) => void;
  readonly reject: (error: MappingError) => void;
  readonly until: number;
  readonly onStart: (() => void) | undefined;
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
  /** The whole memory of the worker, in bytes, where it has one of its own and the system says. */
  residentBytes?(): number | undefined;
  /** The time of a processor the worker has used, in milliseconds, likewise. */
  processorMs?(): number | undefined;
}

/** What V8 writes when a process runs out of heap. */
const HEAP_EXHAUSTED = /heap limit|out of memory/i;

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
  /** Looks at the memory of the worker while it has a document. */
  watch: ReturnType<typeof setInterval> | undefined;
  /** Stops the worker when it has been idle for `idleMs`. */
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Questions that the pool has put to the worker (its heap, its compiled mappings), not answered. */
  asking: number;
  /** The worker has loaded its code: until then, the time it takes to start does not count. */
  ready: boolean;
  /** Documents given to it. */
  given: number;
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

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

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
 * What a worker process reads from the sources: this package, JSONata, and the check of a canonical
 * document with the two helpers of Ajv that its generated validators call (#638).
 */
function sourcesOfWorker(): string[] {
  // Not by its name alone: a bundle may declare `createRequire` in its banner, as the api's.
  const from = (file: string | URL) => nodeModule.createRequire(file);
  const here = from(import.meta.url);
  const check = realpathSync(here.resolve("@libredi/contracts/canonical-check"));
  return [
    fileURLToPath(new URL("..", import.meta.url)),
    dirname(realpathSync(here.resolve("jsonata/package.json"))),
    dirname(dirname(check)),
    ...["ajv", "ajv-formats"].map((name) =>
      dirname(realpathSync(from(check).resolve(`${name}/package.json`))),
    ),
  ];
}

/**
 * The options of Node.js that take from a worker process what no mapping needs, so that an
 * expression that got out of JSONata would still find nothing to reach: no file but its own code, no
 * process, no thread, no native addon, no text run as code, and no network (from Node.js 25).
 */
function confinement(processUrl: URL | undefined): string[] {
  // A bundle is one file.
  const readable =
    processUrl === undefined ? sourcesOfWorker() : [realPath(fileURLToPath(processUrl))];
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
  const residentMb = options.residentMb ?? processMemoryMb(memoryMb);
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

  // The mapping as JSON, taken when it is first given, and a key for the workers' caches: it names
  // the content, not the object. A caller that parses its mapping again for each document still gets
  // one compiled copy per worker. Keyed by object, each worker compiled and kept a copy per document,
  // until its heap ran out and the document in hand failed with OUT_OF_MEMORY.
  const sources = new WeakMap<Mapping, MappingSource>();
  let nextJob = 0;
  const slots = new Set<Slot>();
  /** Workers told to stop that have not exited yet: they still hold their memory. */
  const stopping = new Set<Promise<void>>();
  const queue: Pending[] = [];
  let closed = false;
  let closing: Promise<void> | undefined;

  const settle = (slot: Slot): Pending | undefined => {
    const pending = slot.current;
    clearTimeout(slot.timer);
    clearInterval(slot.watch);
    slot.current = undefined;
    slot.timer = undefined;
    slot.watch = undefined;
    return pending;
  };

  /**
   * Stops a worker. Its place in the pool is free once it has exited, not before: a worker that is
   * stopped for its memory holds it until then, and the next one would add its own.
   */
  const stop = (slot: Slot, reason: WorkerEnd, error?: MappingError): void => {
    const gone = slot.worker.terminate().catch(() => undefined);
    stopping.add(gone);
    void gone.then(() => {
      stopping.delete(gone);
      dispatch();
    });
    options.onWorkerEnd?.(reason, error);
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
      if (slots.delete(slot)) stop(slot, "idle");
    }, after);
    // An idle worker must not keep the process of the service alive either.
    slot.idleTimer.unref();
  };

  /** Removes a worker that cannot go on and fails its document; another one takes its place. */
  const discard = (
    slot: Slot,
    error: MappingError,
    reason: WorkerEnd = error.code === "OUT_OF_MEMORY" ? "memory" : "failed",
  ): void => {
    if (!slots.delete(slot)) return;
    clearTimeout(slot.idleTimer);
    clearTimeout(slot.startTimer);
    const pending = settle(slot);
    // A document fails for its own doing only. The memory may be what the documents before it left,
    // and a caller that is told OUT_OF_MEMORY does not send the document again; a worker that ended by
    // itself may have been killed from outside.
    const doubt = reason === "failed" || (reason === "memory" && slot.given > 1);
    if (doubt && pending !== undefined && !pending.alone && !closed) {
      pending.alone = true;
      queue.unshift(pending);
    } else {
      pending?.reject(error);
    }
    stop(slot, reason, error);
  };

  const outOfMemory = (limit: "memoryMb" | "residentMb" = "memoryMb") =>
    failure(
      "OUT_OF_MEMORY",
      `The document needed more than ${limit === "memoryMb" ? memoryMb : residentMb} MiB of memory (limit ${limit})`,
      limit,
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
          : // Its name only: the text of an error can quote the document (ADR 14).
            failure("WORKER_FAILED", `The worker stopped: ${error.name}.`),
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
      execArgv: [
        `--max-old-space-size=${memoryMb}`,
        `--max-semi-space-size=${SEMI_SPACE_MB}`,
        ...confined,
      ],
      env: { LIBREDI_MAPPING_LIMITS: JSON.stringify(limits) },
      serialization: "advanced",
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    if (child.pid !== undefined) stopFirst(child.pid);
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
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      // A process that could not be started (the limit of processes, no memory) has no exit.
      child.once("error", () => {
        if (child.pid === undefined) resolve();
      });
    });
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
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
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
      residentBytes: () => (child.pid === undefined ? undefined : residentBytes(child.pid)),
      processorMs: () => (child.pid === undefined ? undefined : processorMs(child.pid)),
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
      watch: undefined,
      idleTimer: undefined,
      asking: 0,
      ready: false,
      given: 0,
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
    options.onAnswer?.();
  };

  /** The worker has loaded its code and has a document: its time and its memory count from now. */
  const arm = (slot: Slot): void => {
    slot.current?.onStart?.();
    const timeoutMs = slot.current?.job.timeoutMs ?? limits.timeoutMs;
    const since = performance.now();
    const longestMs = Math.min(
      Math.max(timeoutMs * 10, LEAST_PATIENCE_MS),
      options.longestMs ?? Number.POSITIVE_INFINITY,
      Math.max(0, (slot.current?.until ?? Number.POSITIVE_INFINITY) - since),
    );
    const before = slot.worker.processorMs?.();
    const look = () => {
      const now = slot.worker.processorMs?.();
      // Known before and not now: the process is gone, and its end, which says why, comes next.
      // Not known at all (a thread, or not Linux): the clock is all there is.
      const clocked = performance.now() - since;
      const used = before === undefined ? clocked : (now ?? before) - before;
      const left = timeoutMs - used;
      const clock = longestMs - clocked;
      if (left <= 0) {
        discard(slot, overLimit("timeoutMs", { ...limits, timeoutMs }), "time");
      } else if (clock > 0) {
        slot.timer = setTimeout(look, Math.min(now === undefined ? 0 : left, clock) + graceMs);
      } else {
        const message = `The machine did not give the document its time within ${Math.round(longestMs)} ms.`;
        discard(slot, failure("WORKER_FAILED", message), "time");
      }
    };
    slot.timer = setTimeout(look, Math.min(timeoutMs + graceMs, longestMs));
    if (slot.worker.residentBytes === undefined) return;
    slot.watch = setInterval(() => {
      if ((slot.worker.residentBytes?.() ?? 0) > residentMb * 1024 * 1024) {
        discard(slot, outOfMemory("residentMb"));
      }
    }, WATCH_EVERY_MS);
  };

  const send = (slot: Slot, pending: Pending): void => {
    clearTimeout(slot.idleTimer);
    slot.current = pending;
    slot.given += 1;
    slot.worker.ref();
    if (slot.ready) arm(slot);
    try {
      slot.worker.post(pending.job);
    } catch {
      // The input cannot be copied to a worker, which is fine: a document nested too deeply, which
      // it would be again at the next try.
      settle(slot)?.reject(
        failure("INVALID_INPUT", "The input cannot be given to a worker: it nests too deeply."),
      );
      slot.worker.unref();
      retireWhenIdle(slot);
    }
  };

  /** Takes the next document that one of the workers, or a new one, can run now. */
  const dispatch = (): void => {
    for (let i = 0; i < queue.length; ) {
      const pending = queue[i] as Pending;
      if (pending.until <= performance.now()) {
        // Nobody waits for it any more: a worker would be stopped for it, and have to start again.
        queue.splice(i, 1);
        pending.reject(
          failure("WORKER_FAILED", "No worker was free before the document was given up."),
        );
        continue;
      }
      let slot = [...slots].find(
        ({ current, given }) => current === undefined && (given === 0 || !pending.alone),
      );
      if (slot === undefined) {
        if (slots.size + stopping.size >= size) {
          // No place for a worker of its own yet: those behind it can use the idle ones.
          if (!pending.alone) return;
          i += 1;
          continue;
        }
        try {
          slot = start();
        } catch {
          // The system refuses a worker (no memory, too many processes or files): the caller is told
          // to send the document again later. The next one tries again.
          queue.splice(i, 1);
          const error = failure("WORKER_FAILED", "The system could not start a worker.");
          pending.reject(error);
          options.onWorkerEnd?.("failed", error);
          continue;
        }
      }
      queue.splice(i, 1);
      send(slot, pending);
    }
  };

  /** Why a document cannot be taken at all, before anything is spent on it. */
  const refusal = (): MappingError | undefined => {
    if (closed) return failure("WORKER_FAILED", "The pool is closed.");
    if (queue.length < maxQueue) return undefined;
    return failure("BUSY", `${queue.length} documents are already waiting.`);
  };

  const enqueue = (
    job: DistributiveOmit<Job, "id">,
    { until = Number.POSITIVE_INFINITY, onStart }: DocumentOptions = {},
  ): Promise<Output> =>
    new Promise((resolve, reject) => {
      queue.push({ job: { ...job, id: nextJob++ }, resolve, reject, until, onStart });
      dispatch();
    });

  return {
    async run(mapping, input) {
      const refused = refusal();
      if (refused !== undefined) throw refused;
      const problem = notJson(input);
      if (problem !== undefined) {
        throw failure("INVALID_INPUT", `The input is not JSON data: ${problem}.`);
      }
      let known = sources.get(mapping);
      if (known === undefined) {
        known = mappingSource(mapping);
        sources.set(mapping, known);
      }
      return (await enqueue({ ...known, input })) as Record<string, unknown>;
    },

    async runJson({ key, source }, json, options = {}) {
      const refused = refusal();
      if (refused !== undefined) throw refused;
      const { timeoutMs } = options;
      if (timeoutMs === undefined) {
        return (await enqueue({ key, source, json }, options)) as Uint8Array;
      }
      if (!(timeoutMs > 0 && Number.isFinite(timeoutMs))) {
        throw new RangeError(
          `The time of a document is a number of milliseconds, not ${timeoutMs}`,
        );
      }
      return (await enqueue({ key, source, json, timeoutMs }, options)) as Uint8Array;
    },

    workers() {
      const busy = [...slots].filter(({ current }) => current !== undefined).length;
      return { busy, idle: slots.size - busy, stopping: stopping.size };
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
        for (const slot of slots) {
          slots.delete(slot);
          clearTimeout(slot.idleTimer);
          clearTimeout(slot.startTimer);
          settle(slot)?.reject(failure("WORKER_FAILED", "The pool is closed."));
          stop(slot, "closed");
        }
        // With those stopped before, for a document that reached a limit as the service was closing.
        await Promise.all(stopping);
      })();
      return closing;
    },
  };
}
