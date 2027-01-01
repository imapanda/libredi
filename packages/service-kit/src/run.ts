import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { admissionOf } from "./admission.ts";
import { readPort } from "./config.ts";
import { createHealthServer } from "./health.ts";
import { errorDetails, errorFields } from "./log.ts";
import { instrumentServer, startObservability } from "./observe.ts";

export interface ServiceOptions {
  /** Name reported by /healthz and in logs, for example "api". */
  readonly service: string;
  /** Builds the HTTP server. Defaults to a server that only answers /healthz. */
  readonly createServer?: () => Server | Promise<Server>;
  /**
   * Called once, synchronously, as shutdown begins and before the server stops accepting
   * connections: the service starts refusing new requests (503) while those in flight finish.
   */
  readonly onShutdown?: () => void;
  /**
   * Releases what the service holds (application hooks, pools) once the server has stopped and
   * the requests in flight have finished.
   */
  readonly onClose?: () => Promise<void>;
  /**
   * What a promise that fails with nothing waiting for it does. `log` (the default): logged, and
   * the service goes on, for a service whose work is requests, where one request is what failed.
   * `exit`: logged, then the service stops as on SIGTERM and exits with 1, for a service whose work
   * is held between requests (a job, a lease), which a restart recovers better than going on.
   */
  readonly onUnhandledRejection?: "log" | "exit";
  /** Port to listen on; 0 picks a free one. Defaults to the PORT variable, then 8080. */
  readonly port?: number;
  /** Interface to listen on. Defaults to every interface (needed inside a container). */
  readonly host?: string;
  /**
   * The paths the server answers, which label its request metrics and name its spans. Any other
   * path is counted as `other`.
   */
  readonly routes?: readonly string[];
  /**
   * Connections open at once, {@link MAX_CONNECTIONS} by default: past them, a new one is closed. A
   * last resort that keeps the process within its memory: `limitRequests` refuses requests long
   * before, and says so to the client, which a closed connection cannot.
   */
  readonly maxConnections?: number;
}

/** See `ServiceOptions.maxConnections`: about 70 MiB of memory when all of them are idle. */
export const MAX_CONNECTIONS = 4_000;

export interface RunningService {
  readonly port: number;
  /** Stops accepting connections, lets requests in flight finish, then resolves. */
  close(): Promise<void>;
}

/**
 * Requests a client sends on one connection before the server closes it. A client keeps its
 * connections for as long as it is busy, and looks the service's name up, which the DNS of
 * Compose answers with every replica in turn, only when it opens one: without a limit, a replica
 * added under load never gets a request, and four connections may all stay with one of two.
 */
export const REQUESTS_PER_CONNECTION = 100;

// Both stay below the 20 s stop grace period of compose.yaml, so a replica always gets to exit.
const FORCE_CLOSE_AFTER_MS = 8_000;
const SHUTDOWN_TIMEOUT_MS = 10_000;

function listeningPort(server: Server): number {
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("the server is not listening on a TCP port");
  }
  return (address as AddressInfo).port;
}

export async function startService(options: ServiceOptions): Promise<RunningService> {
  const server =
    (await options.createServer?.()) ?? createHealthServer({ service: options.service });
  instrumentServer(server, { routes: options.routes ?? [] });
  server.maxConnections = options.maxConnections ?? MAX_CONNECTIONS;
  // A server that sets its own limit keeps it.
  server.maxRequestsPerSocket ||= REQUESTS_PER_CONNECTION;
  const port = options.port ?? readPort();
  const host = options.host ?? "0.0.0.0";

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  let closing: Promise<void> | undefined;
  return {
    port: listeningPort(server),
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
        options.onShutdown?.();
        admissionOf(server)?.close();
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections();
        setTimeout(() => server.closeAllConnections(), FORCE_CLOSE_AFTER_MS).unref();
      }).then(() => options.onClose?.());
      return closing;
    },
  };
}

/** True when `GET /healthz` answers 200 in time. Used by the container HEALTHCHECK. */
export async function checkHealth(
  port: number,
  host = "127.0.0.1",
  timeoutMs = 2_000,
): Promise<boolean> {
  try {
    const response = await fetch(`http://${host}:${port}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Entry point shared by every TypeScript service.
 *
 * - `main healthcheck` probes the local /healthz and exits 0 or 1 (container HEALTHCHECK).
 * - otherwise it serves until SIGTERM or SIGINT, then drains and exits 0.
 */
export async function runService(
  options: ServiceOptions,
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  if (argv[0] === "healthcheck") {
    process.exitCode = (await checkHealth(options.port ?? readPort())) ? 0 : 1;
    return;
  }

  // Before the service listens: a wrong OTEL_* or METRICS_PORT setting stops it at start.
  const observability = await startObservability(options.service);
  const { logger } = observability;
  const running = await startService(options);

  let shuttingDown = false;
  let exitCode = 0;
  const shutdown = (signal: NodeJS.Signals): void => {
    // A repeated signal is ignored, and said so, instead of killing the drain.
    if (shuttingDown) {
      logger.info("already shutting down", { signal });
      return;
    }
    shuttingDown = true;
    logger.info("shutting down", { signal });
    setTimeout(() => {
      logger.error("shutdown timed out");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();
    // The spans of the last requests are sent once the last request is answered.
    running
      .close()
      .then(() => observability.stop())
      .then(
        () => process.exit(exitCode),
        (error: unknown) => {
          logger.error("shutdown failed", errorFields(error));
          logger.debug("shutdown failed", errorDetails(error));
          process.exit(1);
        },
      );
  };
  // The handlers come first: "listening" is what an orchestrator, or a test, waits for before it
  // sends SIGTERM, and a process that has said it is listening but has no handler yet is killed by
  // the signal instead of draining (issue #200).
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  // A promise that fails with nothing waiting for it would stop Node.js at once, and with it every
  // request the service is serving: it is logged (its name and code, ADR 14), then the service goes
  // on, or drains and exits with 1 (onUnhandledRejection).
  process.on("unhandledRejection", (reason) => {
    logger.error("unhandled rejection", errorFields(reason));
    logger.debug("unhandled rejection", errorDetails(reason));
    if (options.onUnhandledRejection === "exit") {
      exitCode = 1;
      shutdown("SIGTERM");
    }
  });
  logger.info("listening", { port: running.port });
}
