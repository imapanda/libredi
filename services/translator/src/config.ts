import { availableParallelism } from "node:os";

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
  /** Largest input document the translator reads from the archive, in bytes. */
  readonly maxInputBytes: number;
}

const MIB = 1024 * 1024;
export const MAX_REQUEST_BYTES = MIB;

/**
 * The longest a limit of time may be set to, for one step of a call. The worker gives a call up after
 * 30 s and sends it again: a step that could last longer would be running twice, then three times.
 */
const LONGEST_MS = 25_000;
const MOST_WORKERS = 64;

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
  const cores = Math.min(availableParallelism(), MOST_WORKERS);
  const poolSize = integer(env, "TRANSLATOR_POOL_SIZE", cores, [1, MOST_WORKERS]);
  const archiveDir = env["ARCHIVE_DIR"];
  return {
    archiveDir: archiveDir === undefined || archiveDir === "" ? undefined : archiveDir,
    poolSize,
    timeoutMs: integer(env, "TRANSLATOR_TIMEOUT_MS", 1000, [10, LONGEST_MS]),
    memoryMb: integer(env, "TRANSLATOR_MEMORY_MB", 128, [16, 2048]),
    archiveTimeoutMs: integer(env, "TRANSLATOR_ARCHIVE_TIMEOUT_MS", 10_000, [10, LONGEST_MS]),
    isolation: isolation(env),
    idleMs: integer(env, "TRANSLATOR_IDLE_MS", 30_000, [0, 24 * 3600 * 1000]),
    maxInFlight: integer(env, "TRANSLATOR_MAX_IN_FLIGHT", poolSize * 8, [1, 1024]),
    maxInputBytes: integer(env, "TRANSLATOR_MAX_INPUT_BYTES", 8 * MIB, [1, 64 * MIB]),
  };
}
