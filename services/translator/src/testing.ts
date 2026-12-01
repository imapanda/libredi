import type { AddressInfo } from "node:net";
import { type Archive, type ArchiveReference, ArchiveTooLargeError, sha256Of } from "./archive.ts";
import type { Config } from "./config.ts";
import { type App, createApp, createServer } from "./server.ts";

/** Helpers of the tests: an archive in memory, and a replica on a free port. */

export interface MemoryArchive extends Archive {
  readonly files: Map<string, Uint8Array>;
}

export function memoryArchive(): MemoryArchive {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    async get(sha256, maxBytes) {
      const bytes = files.get(sha256);
      if (bytes !== undefined && bytes.byteLength > maxBytes) {
        throw new ArchiveTooLargeError(bytes.byteLength, maxBytes);
      }
      return bytes;
    },
    async put(bytes): Promise<ArchiveReference> {
      const sha256 = sha256Of(bytes);
      files.set(sha256, bytes);
      return { sha256, size: bytes.byteLength };
    },
  };
}

export const testConfig = (changes: Partial<Config> = {}): Config => ({
  archiveDir: undefined,
  poolSize: 2,
  timeoutMs: 300,
  memoryMb: 32,
  maxInFlight: 16,
  maxInputBytes: 1_000_000,
  ...changes,
});

export interface Replica {
  readonly app: App;
  readonly base: string;
  stop(): Promise<void>;
}

/** A replica of the service, with its own pool, listening on a free port of this machine. */
export async function startReplica(
  archive: Archive | undefined,
  changes: Partial<Config> = {},
): Promise<Replica> {
  const app = createApp(testConfig(changes), archive);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    app,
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
