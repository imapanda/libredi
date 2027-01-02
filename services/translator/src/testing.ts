import type { AddressInfo } from "node:net";
import { type Archive, MemoryArchive } from "@libredi/archive";
import { instrumentServer, Registry } from "@libredi/service-kit";
import type { Config } from "./config.ts";
import { type App, createApp, createServer } from "./server.ts";

/** Helpers of the tests: an archive in memory, and a replica on a free port. */

export interface RecordingArchive extends Archive {
  /** The bytes of every file written, by address, to look at what the service stored. */
  readonly files: Map<string, Uint8Array>;
}

/** The archive of the tests: the `MemoryArchive` of `@libredi/archive`, and a record of its files. */
export function memoryArchive(): RecordingArchive {
  const inner = new MemoryArchive();
  const files = new Map<string, Uint8Array>();
  return {
    files,
    async put(content, options) {
      const result = await inner.put(content, options);
      if (!files.has(result.sha256)) {
        files.set(result.sha256, await inner.get(result.sha256));
      }
      return result;
    },
    get: (sha256) => inner.get(sha256),
    read: (sha256) => inner.read(sha256),
    stat: (sha256) => inner.stat(sha256),
    has: (sha256) => inner.has(sha256),
  };
}

/** An archive that behaves as `base` (an empty one by default) except for what `changes` replaces. */
export function archiveWith(changes: Partial<Archive>, base: Archive = memoryArchive()): Archive {
  return {
    put: (content, options) => base.put(content, options),
    get: (sha256) => base.get(sha256),
    read: (sha256) => base.read(sha256),
    stat: (sha256) => base.stat(sha256),
    has: (sha256) => base.has(sha256),
    ...changes,
  };
}

export const testConfig = (changes: Partial<Config> = {}): Config => ({
  archiveDir: undefined,
  poolSize: 2,
  timeoutMs: 300,
  memoryMb: 32,
  archiveTimeoutMs: 5000,
  // Threads: quicker to start, for the many replicas of the tests. The bundle test runs processes.
  isolation: "thread",
  idleMs: 0,
  maxInFlight: 16,
  maxWaitMs: 5000,
  maxInputBytes: 1_000_000,
  ...changes,
});

export interface Replica {
  readonly app: App;
  /** Its metrics, which are its own. */
  readonly registry: Registry;
  readonly base: string;
  stop(): Promise<void>;
}

/** A replica of the service, with its own pool, listening on a free port of this machine. */
export async function startReplica(
  archive: Archive | undefined,
  changes: Partial<Config> = {},
): Promise<Replica> {
  const registry = new Registry();
  const app = createApp(testConfig(changes), archive, registry);
  const server = createServer(app);
  // As `runService` does: each request runs in the trace of its call.
  instrumentServer(server, { registry: new Registry() });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    app,
    registry,
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export const json = (value: unknown): string => JSON.stringify(value);

export const post = (replica: Replica, body: string, headers: Record<string, string> = {}) =>
  fetch(`${replica.base}/v1/mappings/run`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
