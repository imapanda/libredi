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
  /** Most calls in the replica at once, running or waiting for a worker; the next one is a 503. */
  readonly maxInFlight: number;
  /** Largest input document the translator reads from the archive, in bytes. */
  readonly maxInputBytes: number;
}

export const MAX_REQUEST_BYTES = 1024 * 1024;

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, least: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = /^\d{1,9}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < least) {
    throw new Error(`${name} must be a whole number of at least ${least}, got "${raw}"`);
  }
  return value;
}

/** Reads the settings; a wrong one stops the service at start, not on the first document. */
export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const poolSize = integer(env, "TRANSLATOR_POOL_SIZE", availableParallelism(), 1);
  const archiveDir = env["ARCHIVE_DIR"];
  return {
    archiveDir: archiveDir === undefined || archiveDir === "" ? undefined : archiveDir,
    poolSize,
    timeoutMs: integer(env, "TRANSLATOR_TIMEOUT_MS", 1000, 1),
    memoryMb: integer(env, "TRANSLATOR_MEMORY_MB", 128, 16),
    maxInFlight: integer(env, "TRANSLATOR_MAX_IN_FLIGHT", poolSize * 8, 1),
    maxInputBytes: integer(env, "TRANSLATOR_MAX_INPUT_BYTES", 8 * 1024 * 1024, 1),
  };
}
