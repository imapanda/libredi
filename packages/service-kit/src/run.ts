import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { admissionOf } from "./admission.ts";
import { readPort } from "./config.ts";
import { createHealthServer } from "./health.ts";
import { createLogger, errorDetails, errorFields } from "./log.ts";
import { instrumentServer, startObservability } from "./observe.ts";
import {
  answerReadiness,
  type ReadinessCheck,
  type ServicePhase,
  sharedChecks,
} from "./readiness.ts";

/**
 * How long each stage of a shutdown may take, in milliseconds. Docker kills the process when the
 * `stop_grace_period` of compose.yaml (20 s) is over: the sum stays below it, so that a service
 * always ends by itself (packages/contracts/src/compose.test.ts).
 *
 * 1. `drain`: the requests being answered and the work in hand end. What cannot is then cut: the
 *    client of a request is told so, a job goes back to its queue.
 * 2. `close`: what the service holds is released: its pools, its workers.
 * 3. `telemetry`: the last spans are sent.
 */
export const SHUTDOWN_MS = { drain: 12_000, close: 4_000, telemetry: 1_500 } as const;

export type ShutdownTimes = { readonly [stage in keyof typeof SHUTDOWN_MS]: number };

export interface ServiceOptions {
  /** Name reported by /healthz and in logs, for example "api". */
  readonly service: string;
  /**
   * Builds the HTTP server; the signal is aborted when the service is told to stop meanwhile.
   * Defaults to a server that only answers /healthz and /readyz.
   */
  readonly createServer?: (signal: AbortSignal) => Server | Promise<Server>;
  /**
   * Starts the work that is not requests (the consumers of a queue), once the server listens and the
   * signals are heard: until it resolves, /healthz answers and /readyz says the service is not
   * ready. The signal is aborted when the service is told to stop meanwhile.
   */
  readonly start?: (signal: AbortSignal) => Promise<void>;
  /**
   * What the service needs to do its work, by name: /readyz checks it. `false` for a server that
   * answers /readyz itself (the api and the translator, whose contracts have it).
   */
  readonly readiness?: Readonly<Record<string, ReadinessCheck>> | false;
  /**
   * Called once, synchronously, as shutdown begins and before the server stops accepting
   * connections: the service starts refusing new requests (503) and takes no more work, while what
   * it has in hand ends. It has `drainMs` for it: work that is not over by then is to be handed back.
   */
  readonly onShutdown?: (drainMs: number) => void;
  /**
   * Releases what the service holds (application hooks, pools) once the server has stopped and the
   * requests in flight have finished, or were cut.
   */
  readonly onClose?: () => Promise<void>;
  /** For the tests: {@link SHUTDOWN_MS} otherwise. */
  readonly shutdownMs?: ShutdownTimes;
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

/** What a shutdown had to cut short; all zero or false for a clean one. */
export interface StopReport {
  /** Requests that were not answered by the end of the drain: each got a 503, or its connection cut. */
  readonly cut: number;
  /** What the service holds was not released in time. */
  readonly unreleased: boolean;
}

export interface RunningService {
  readonly port: number;
  /** Resolves once `start` has, and rejects when it fails. */
  readonly started: Promise<void>;
  /**
   * Stops the service: it is no longer ready, accepts no connection, ends what it has in hand
   * within the times of `shutdownMs`, and releases what it holds. Rejects when that fails.
   */
  close(): Promise<StopReport>;
}

/**
 * Requests a client sends on one connection before the server closes it. A client keeps its
 * connections for as long as it is busy, and looks the service's name up, which the DNS of
 * Compose answers with every replica in turn, only when it opens one: without a limit, a replica
 * added under load never gets a request, and four connections may all stay with one of two.
 */
export const REQUESTS_PER_CONNECTION = 100;

function listeningPort(server: Server): number {
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("the server is not listening on a TCP port");
  }
  return (address as AddressInfo).port;
}

/** Resolves with what `work` gives, or with `late` after `ms`. */
async function within<T, L>(work: Promise<T>, ms: number, late: L): Promise<T | L> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<L>((resolve) => {
        timer = setTimeout(() => resolve(late), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Keeps the answers that are not over yet, so that none is left without a word at the end. */
function trackAnswers(server: Server): Set<ServerResponse> {
  const open = new Set<ServerResponse>();
  server.prependListener("request", (_request: IncomingMessage, response: ServerResponse) => {
    open.add(response);
    response.once("close", () => {
      open.delete(response);
      // A server that stops waits for its connections, and a client keeps its own for the next
      // request: closed as soon as its answer is over, rather than when it has been idle long enough.
      if (!server.listening) setImmediate(() => server.closeIdleConnections());
    });
  });
  return open;
}

/** Tells the client of a request that the service stops before its end, when nothing was sent yet. */
function interrupt(response: ServerResponse): void {
  if (response.headersSent || response.destroyed) return;
  const body = JSON.stringify({
    type: "about:blank",
    title: "Service Unavailable",
    status: 503,
    code: "INTERRUPTED",
    detail:
      "This replica stopped before the end of the request. A change it asked for may be done: check before you send it again, or send it with its Idempotency-Key.",
  });
  response.writeHead(503, {
    "content-type": "application/problem+json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "retry-after": "5",
    connection: "close",
  });
  response.end(body);
}

/** How long the answers of interrupted requests have to leave. */
const INTERRUPT_MS = 250;

export async function startService(
  options: ServiceOptions,
  stopping: AbortController = new AbortController(),
): Promise<RunningService> {
  const times = options.shutdownMs ?? SHUTDOWN_MS;
  const server =
    (await options.createServer?.(stopping.signal)) ??
    createHealthServer({ service: options.service });
  let phase: ServicePhase = "starting";
  if (options.readiness !== false) {
    const logger = createLogger({ service: options.service });
    answerReadiness(server, {
      service: options.service,
      phase: () => phase,
      checks: sharedChecks(options.readiness ?? {}, (name, error) => {
        logger.warn("readiness check failed", { check: name, ...errorFields(error) });
        logger.debug("readiness check failed", { check: name, ...errorDetails(error) });
      }),
    });
  }
  instrumentServer(server, { routes: options.routes ?? [] });
  const answers = trackAnswers(server);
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

  const started = (async () => {
    await options.start?.(stopping.signal);
    if (phase === "starting") phase = "working";
  })();
  // Its failure is for whoever waits for it; here, only that it is over.
  const startOver = started.then(
    () => undefined,
    () => undefined,
  );

  const stop = async (): Promise<StopReport> => {
    const began = performance.now();
    phase = "stopping";
    stopping.abort(new Error(`${options.service} is stopping`));
    let fault: unknown;
    try {
      options.onShutdown?.(times.drain);
    } catch (error) {
      // Said at the end: what is in hand still ends, and what is held is still released.
      fault = error;
    }
    admissionOf(server)?.close();
    const closed = new Promise<void>((resolve) => {
      // Its only error is that it does not listen any more: closed as well.
      server.close(() => resolve());
      server.closeIdleConnections();
    });
    // 1. What is in hand ends. A request that waits for nothing but its client is over as well.
    const drained = await within(
      closed.then(() => true),
      times.drain,
      false,
    );
    const cut = drained ? 0 : answers.size;
    if (!drained) {
      for (const response of answers) interrupt(response);
      await within(closed, INTERRUPT_MS, undefined);
      server.closeAllConnections();
      await closed;
    }
    // 2. The rest of the work ends, and what is held is released. A start that was under way is over
    // first: it may hold something.
    const released = (async () => {
      await startOver;
      await options.onClose?.();
      return true;
    })();
    // What the drain did not use is left to it: the work that is not requests ends here.
    const left = began + times.drain + times.close - performance.now();
    const unreleased = !(await within(released, Math.max(0, left), false));
    if (fault !== undefined) throw fault;
    return { cut, unreleased };
  };

  let closing: Promise<StopReport> | undefined;
  return {
    port: listeningPort(server),
    started,
    close() {
      closing ??= stop();
      return closing;
    },
  };
}

/**
 * True when the service answers 200 in time, on /healthz by default: its process answers. On /readyz,
 * it can do its work, which is what the container HEALTHCHECK asks.
 */
export async function checkHealth(
  port: number,
  host = "127.0.0.1",
  timeoutMs = 2_000,
  path: "/healthz" | "/readyz" = "/healthz",
): Promise<boolean> {
  try {
    const response = await fetch(`http://${host}:${port}${path}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Under the 3 s that Docker gives the health check, and over the 2 s a check of /readyz may take. */
const READY_TIMEOUT_MS = 2_500;

/**
 * Entry point shared by every TypeScript service.
 *
 * - `main healthcheck` asks the service whether it is ready, and exits 0 or 1 (container HEALTHCHECK).
 * - otherwise it serves until SIGTERM or SIGINT, then ends what it has in hand and exits: with 0,
 *   even when something had to be cut or handed back, since nothing is lost by it; with 1 when the
 *   service failed, to start, to run or to close.
 */
export async function runService(
  options: ServiceOptions,
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  if (argv[0] === "healthcheck") {
    const ready = await checkHealth(
      options.port ?? readPort(),
      "127.0.0.1",
      READY_TIMEOUT_MS,
      "/readyz",
    );
    process.exitCode = ready ? 0 : 1;
    return;
  }

  // Before the service listens: a wrong OTEL_* or METRICS_PORT setting stops it at start.
  const observability = await startObservability(
    options.service,
    process.env,
    undefined,
    (options.shutdownMs ?? SHUTDOWN_MS).telemetry,
  );
  const { logger } = observability;
  const times = options.shutdownMs ?? SHUTDOWN_MS;
  const stopping = new AbortController();
  /** The service, as soon as it listens; undefined when it could not. */
  let starting: Promise<RunningService | undefined> = Promise.resolve(undefined);
  let shuttingDown = false;
  let exitCode = 0;

  const fail = (msg: string, error: unknown): void => {
    exitCode = 1;
    logger.error(msg, errorFields(error));
    logger.debug(msg, errorDetails(error));
  };
  const stop = async (): Promise<void> => {
    try {
      // Told to stop before it listens, it is closed once it does: it may have begun its work.
      const running = await starting;
      const { cut, unreleased } = (await running?.close()) ?? { cut: 0, unreleased: false };
      if (cut > 0) logger.warn("requests were cut: they were not over in time", { cut });
      if (unreleased) {
        // After a cut, it is the work that was cut that still holds something; otherwise, a fault.
        logger.warn("closed without waiting for what was still held", { cut });
        if (cut === 0) exitCode = 1;
      }
    } catch (error) {
      fail("shutdown failed", error);
    }
    // The spans of the last requests are sent once the last request is answered.
    await observability.stop();
  };
  const shutdown = (cause: { readonly signal: NodeJS.Signals } | { readonly because: string }) => {
    // A repeated signal is ignored, and said so, instead of killing the drain.
    if (shuttingDown) {
      logger.info("already shutting down", cause);
      return;
    }
    shuttingDown = true;
    logger.info("shutting down", cause);
    stopping.abort(new Error(`${options.service} is stopping`));
    // Every stage above has its time: this is for a fault of the shutdown itself.
    setTimeout(
      () => {
        logger.error("shutdown timed out");
        process.exit(1);
      },
      times.drain + times.close + times.telemetry + 1_000,
    ).unref();
    void stop().then(() => process.exit(exitCode));
  };
  // The handlers come first: "listening" is what an orchestrator, or a test, waits for before it
  // sends SIGTERM, and a process that has said it is listening but has no handler yet is killed by
  // the signal instead of draining (issue #200). And a service told to stop while it still waits for
  // its database ends at once, and well.
  process.on("SIGTERM", (signal) => shutdown({ signal }));
  process.on("SIGINT", (signal) => shutdown({ signal }));
  // A promise that fails with nothing waiting for it would stop Node.js at once, and with it every
  // request the service is serving: it is logged (its name and code, ADR 14), then the service goes
  // on, or drains and exits with 1 (onUnhandledRejection).
  process.on("unhandledRejection", (reason) => {
    logger.error("unhandled rejection", errorFields(reason));
    logger.debug("unhandled rejection", errorDetails(reason));
    if (options.onUnhandledRejection === "exit") {
      exitCode = 1;
      shutdown({ because: "unhandled rejection" });
    }
  });

  try {
    const listening = startService(options, stopping);
    starting = listening.catch(() => undefined);
    const service = await listening;
    logger.info("listening", { port: service.port });
    await service.started;
    if (options.start !== undefined && !shuttingDown) logger.info("working");
  } catch (error) {
    // Told to stop: what the start threw is that, and not a failure.
    if (stopping.signal.aborted && error === stopping.signal.reason) return;
    exitCode = 1;
    // Nothing of a document is known at start-up: what is wrong is a setting, and its text says it.
    const reason = error instanceof Error ? error.message : String(error);
    logger.error("cannot start", { reason, ...errorFields(error) });
    logger.debug("cannot start", errorDetails(error));
    if (!shuttingDown) shutdown({ because: "cannot start" });
  }
}
