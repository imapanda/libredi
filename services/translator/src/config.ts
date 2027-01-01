import { availableParallelism, totalmem } from "node:os";
import { processMemoryMb } from "@libredi/mapping/pool";

/** What a replica of the translator is told by its environment. */
export interface Config {
  /** Where the content-addressed archive is: a directory. Without it, no mapping can run. */
  readonly archiveDir: string | undefined;
  /** Worker threads of the pool: documents that are mapped at the same time. */
  readonly poolSize: number;
  /** Most time for one document, in milliseconds. */
  readonly timeoutMs: number;
  /** Most heap of one worker, in MiB. */
  readonly memoryMb: number;
  /** Most time for one read or one write of the archive, in milliseconds. */
  readonly archiveTimeoutMs: number;
  /**
   * Where a worker runs: `process` (the default), a process of its own, which V8 can abort for a
   * document that exhausts its heap without taking the replica down; or `thread`, lighter but
   * trusting the mappings.
   */
  readonly isolation: "process" | "thread";
  /** How long a worker may have nothing to do before it is stopped, in milliseconds; 0 keeps it. */
  readonly idleMs: number;
  /** Most calls in the replica at once, running or waiting for a worker; the next one is a 503. */
  readonly maxInFlight: number;
  /** Longest a call waits for its turn, in milliseconds; past it, it is a 503. */
  readonly maxWaitMs: number;
  /** Largest input document the translator reads from the archive, in bytes. */
  readonly maxInputBytes: number;
}

const MIB = 1024 * 1024;
export const MAX_REQUEST_BYTES = MIB;

/**
 * The longest a limit of time may be set to, for one step of a call. The worker gives a call up after
 * 30 s and sends it again: a step that could last longer would be running twice, then three times.
 */
export const LONGEST_MS = 25_000;
const MOST_WORKERS = 64;

/**
 * What the service's own process takes, in MiB, with every call it may hold: 85 at rest, the bytes of
 * the documents that have a place, and the mappings of those that wait.
 */
const SERVICE_MB = 192;

/** The memory this process and its workers may use, in MiB: the container's limit, or the machine's. */
function memoryLimitMb(): number {
  const limit = process.constrainedMemory();
  return Math.floor(Math.min(limit > 0 ? limit : Number.POSITIVE_INFINITY, totalmem()) / MIB);
}

/** What a replica takes at its worst, in MiB: every worker at its limit, and the service full. */
export const mostMemoryMb = ({ poolSize, memoryMb }: Pick<Config, "poolSize" | "memoryMb">) =>
  SERVICE_MB + poolSize * processMemoryMb(memoryMb);

/**
 * The workers of a replica: one for each core, since a mapping does nothing but compute, and no more
 * than fit in the memory with each at its limit. Past that, the kernel would stop workers, and fail
 * documents that did nothing wrong.
 */
export function workersFor(cores: number, limitMb: number, memoryMb: number): number {
  const fitting = Math.floor((limitMb - SERVICE_MB) / processMemoryMb(memoryMb));
  return Math.max(1, Math.min(cores, fitting, MOST_WORKERS));
}

/** The least and the most a setting may be, both allowed. */
type Bounds = readonly [least: number, most: number];

function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  [least, most]: Bounds,
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = /^\d{1,9}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < least || value > most) {
    throw new Error(`${name} must be a whole number from ${least} to ${most}, got "${raw}"`);
  }
  return value;
}

function isolation(env: NodeJS.ProcessEnv): "process" | "thread" {
  const raw = env["TRANSLATOR_ISOLATION"];
  if (raw === undefined || raw === "") {
    return "process";
  }
  if (raw !== "process" && raw !== "thread") {
    throw new Error(`TRANSLATOR_ISOLATION must be "process" or "thread", got "${raw}"`);
  }
  return raw;
}

/** Reads the settings; a wrong one stops the service at start, not on the first document. */
export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const memoryMb = integer(env, "TRANSLATOR_MEMORY_MB", 128, [16, 2048]);
  const workers = workersFor(availableParallelism(), memoryLimitMb(), memoryMb);
  const poolSize = integer(env, "TRANSLATOR_POOL_SIZE", workers, [1, MOST_WORKERS]);
  const archiveDir = env["ARCHIVE_DIR"];
  return {
    archiveDir: archiveDir === undefined || archiveDir === "" ? undefined : archiveDir,
    poolSize,
    timeoutMs: integer(env, "TRANSLATOR_TIMEOUT_MS", 1000, [10, LONGEST_MS]),
    memoryMb,
    archiveTimeoutMs: integer(env, "TRANSLATOR_ARCHIVE_TIMEOUT_MS", 10_000, [10, LONGEST_MS]),
    isolation: isolation(env),
    idleMs: integer(env, "TRANSLATOR_IDLE_MS", 30_000, [0, 24 * 3600 * 1000]),
    maxInFlight: integer(env, "TRANSLATOR_MAX_IN_FLIGHT", Math.min(poolSize * 32, 1024), [1, 1024]),
    maxWaitMs: integer(env, "TRANSLATOR_MAX_WAIT_MS", 5000, [0, LONGEST_MS]),
    maxInputBytes: integer(env, "TRANSLATOR_MAX_INPUT_BYTES", 8 * MIB, [1, 64 * MIB]),
  };
}

/** The capacity of this replica, for its log: and whether its memory is too small for it. */
export function capacityOf(config: Config, limitMb = memoryLimitMb()) {
  const needed = mostMemoryMb(config);
  return {
    fits: needed <= limitMb,
    fields: {
      workers: config.poolSize,
      callsAtOnce: config.maxInFlight,
      memoryNeededMb: needed,
      memoryLimitMb: limitMb,
    },
  };
}
