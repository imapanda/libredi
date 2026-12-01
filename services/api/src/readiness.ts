import { connect } from "node:net";

/** Resolves when the dependency is available, rejects with the reason otherwise. */
export type ReadinessCheck = (signal: AbortSignal) => Promise<void>;

export type CheckResults = Record<string, "ok" | "failed">;

const CHECK_TIMEOUT_MS = 2_000;

/** Runs every check in parallel, each within the time limit, and reports failures to `onFailure`. */
export async function runChecks(
  checks: Readonly<Record<string, ReadinessCheck>>,
  onFailure: (name: string, error: unknown) => void,
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<CheckResults> {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]) => {
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        await Promise.race([
          check(signal),
          new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
        ]);
        return [name, "ok"] as const;
      } catch (error) {
        onFailure(name, error);
        return [name, "failed"] as const;
      }
    }),
  );
  return Object.fromEntries(entries);
}

/**
 * Checks that a TCP server accepts connections. The database check uses it until the PostgreSQL
 * client arrives with the M3 schema, which will replace it with a query on the pool.
 */
export function tcpCheck(host: string, port: number): ReadinessCheck {
  return (signal) =>
    new Promise<void>((resolve, reject) => {
      const socket = connect({ host, port, signal });
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", (error) => {
        socket.destroy();
        reject(error);
      });
    });
}

/** The database check, from the standard libpq variables PGHOST and PGPORT. */
export function databaseCheck(env: NodeJS.ProcessEnv = process.env): ReadinessCheck {
  const host = env["PGHOST"] || "postgres";
  const port = Number(env["PGPORT"] || 5432);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PGPORT must be an integer between 1 and 65535, got "${env["PGPORT"]}"`);
  }
  return tcpCheck(host, port);
}
