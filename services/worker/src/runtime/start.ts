import { consoleUrlProblem } from "@libredi/alerts";
import { FilesystemArchive } from "@libredi/archive";
import {
  connectionConfig,
  databaseFault,
  databaseMayPass,
  PgMessageStore,
  PgReferences,
} from "@libredi/db";
import type { Outcome, RetryPolicy, SqlClient } from "@libredi/queue";
import {
  errorDetails,
  errorFields,
  readMetricsPort,
  SHUTDOWN_MS,
  waitFor as waitForDependency,
} from "@libredi/service-kit";
import pg from "pg";
import { createEventHandler, createPipeline } from "../pipeline/handlers.ts";
import {
  EVENTS_QUEUE,
  eventJobs,
  MESSAGES_QUEUE,
  pipelineJobs,
  RETENTION_QUEUE,
  retentionJobs,
  SCHEDULES_QUEUE,
  scheduleJobs,
} from "../pipeline/jobs.ts";
import type { MessageStore, References } from "../pipeline/ports.ts";
import { createDeadLetterHandler } from "../pipeline/stopped.ts";
import { alertResult, createAlertSweep, loadAlertSettings } from "./alerts.ts";
import { folderArchive } from "./archive.ts";
import type { WorkerConfig } from "./config.ts";
import { loadRegistries, StoredFlows } from "./flows.ts";
import { ConfigurationListener } from "./invalidation.ts";
import { deferralNotice, outcomeEntries } from "./log.ts";
import { consumeCounted, watchQueues } from "./metrics.ts";
import { claimArchive } from "./orphans.ts";
import { bundledMappingWorker, ProcessTranslator } from "./process-translator.ts";
import { createRetentionSweep, loadRetentionFile, retentionWarnings } from "./retention.ts";
import { runScheduler } from "./schedules.ts";
import { HttpTranslator } from "./translator.ts";
import { Wakeup } from "./wakeup.ts";

/**
 * The retries of the pipeline's jobs: an outage of the translator, of the archive's disk or of the
 * database, of up to about 50 minutes, needs no person. 16 attempts leave 15 delays: 5, 10, 20, 40,
 * 80 and 160 s (315 s), then 300 s nine times (2 700 s), 3 015 s in all, with the time each attempt
 * takes to fail on top. A job that fails on its data gives up at once (PermanentError).
 */
export const PIPELINE_RETRY: Partial<RetryPolicy> = {
  maxAttempts: 16,
  baseDelaySeconds: 5,
  maxDelaySeconds: 300,
};

/**
 * The retries of the results of deliveries: about three days, every 5 minutes once 5 minutes have
 * passed. A result given up leaves a message that was delivered `mapped` for ever, as nobody else
 * tells what became of it; and a database whose disk is full, which a night may last, refuses the
 * dead letter too. Recording one twice changes nothing, and one that can never be recorded (a
 * message that is not known) is given up at once (PermanentError).
 */
export const RESULTS_RETRY: Partial<RetryPolicy> = { ...PIPELINE_RETRY, maxAttempts: 875 };

export type Log = (entry: Record<string, unknown>) => void;

export interface RunningWorker {
  /**
   * Stops taking jobs: each consumer finishes the job in hand and hands the others back. A job that
   * is not over after `drainMs` is told to stop and handed back too, as if it had not been read.
   */
  stop(drainMs?: number): void;
  /** Resolves once the consumers have stopped and the connections are closed. */
  closed(): Promise<void>;
  /** Rejects when the worker cannot use its database now (/readyz). */
  ready(): Promise<void>;
}

/**
 * The pool of a replica for the heartbeats of its leases, the scheduler and, with metrics, the depth
 * of its queues: short statements.
 */
export const SHARED_CONNECTIONS = 2;

/**
 * How long a statement of the worker may run (docs/failure-modes.md): those of a message are short,
 * those of the alert and retention sweeps read more, and the shared pool's are the heartbeats of
 * the leases, which must fail well within a lease to be tried again.
 */
const STATEMENT_MS = { message: 60_000, sweep: 240_000, shared: 10_000 };

/**
 * Longest a transaction of a job may wait with no statement running: the 5 minutes of a job's time
 * limit and its grace, and a margin. PostgreSQL then ends the session of a replica that froze or
 * that the network cut off, and its locks with it.
 */
const IDLE_IN_TRANSACTION_MS = 6 * 60_000;

/**
 * The PostgreSQL connections a replica holds (docs/operations.md#connections): one per consumer,
 * held for the transaction of each job (`concurrency` of the pipeline, one each for the events,
 * the schedules and the retention); the shared pool; a LISTEN for the configuration, and one per
 * notified queue.
 */
export function connectionsOf(config: Pick<WorkerConfig, "concurrency" | "notify">): number {
  return config.concurrency + 3 + SHARED_CONNECTIONS + 1 + (config.notify ? 2 : 0);
}

/**
 * Starts the pipeline: the consumers of the `messages`, `worker_events`, `worker_schedules` and
 * `worker_retention` queues, each on its own connection, with the PostgreSQL stores of
 * packages/db; the scheduler, which sends the jobs of worker.schedules (the alert and retention
 * sweeps); and, every hour, the clean-up of what interrupted writes left in the archive. The
 * heartbeats of the leases, the scheduler and the queues' gauges share a pool of
 * SHARED_CONNECTIONS. Without a database it starts nothing and says why: the queues are in
 * PostgreSQL.
 */
export async function startWorker(
  config: WorkerConfig,
  log: Log,
  /** For the tests. */
  options: {
    /** What a consumer that fails does. By default the process exits, and is started again. */
    readonly failed?: () => void;
    /** Ends the wait for the database: the service is told to stop. */
    readonly signal?: AbortSignal;
    readonly statementMs?: typeof STATEMENT_MS;
  } = {},
): Promise<RunningWorker> {
  const failed = options.failed ?? (() => process.exit(1));
  const limits = options.statementMs ?? STATEMENT_MS;
  if (config.databaseUrl === undefined) {
    log({
      level: "warn",
      msg: "no LIBREDI_DATABASE_URL: the worker takes no job (its queues are in PostgreSQL); it only answers its health check",
    });
    return { stop() {}, closed: async () => {}, ready: async () => {} };
  }
  for (const name of config.ignored) {
    log({
      level: "warn",
      msg: `${name} is no longer read: the worker runs the flows the api stores. Import the flow folders through the api (libredi flow import, docs/upgrades.md)`,
    });
  }
  const archive = await folderArchive(config.archiveDir);
  const alertSettings = await loadAlertSettings(config.alertsFile);
  if (alertSettings === undefined) {
    log({
      level: "warn",
      msg: "no alert settings file: only the environments whose alert settings were saved through the api tell anyone of a failed, stuck or unacknowledged message (docs/operations.md#alerts)",
      file: config.alertsFile,
    });
  } else {
    log({
      level: "info",
      // Settings saved through the api take the place of the file's, environment by environment.
      msg: "alert settings loaded",
      channels: Object.fromEntries(
        [...alertSettings].map(([environment, settings]) => [
          environment,
          settings.channels.length,
        ]),
      ),
    });
    // Used all the same: a link over http is better than no alert (#634).
    for (const [environment, settings] of alertSettings) {
      const problem = consoleUrlProblem(settings.consoleUrl);
      if (problem === undefined) continue;
      log({
        level: "warn",
        msg: `alert settings of ${environment}: ${problem}. Its alerts are sent with that address: change it (docs/operations.md#alerts)`,
        file: config.alertsFile,
      });
    }
  }
  const retentionPolicy = await loadRetentionFile(config.retentionFile);
  log({
    level: "info",
    msg: config.retentionApply
      ? "retention applied: what is past its retention is removed every hour"
      : "retention is a dry run: what is past its retention is only reported (LIBREDI_RETENTION_APPLY=on removes it)",
    policy: retentionPolicy === undefined ? "Libredi's defaults" : config.retentionFile,
  });
  for (const warning of retentionPolicy === undefined ? [] : retentionWarnings(retentionPolicy)) {
    log({ level: "warn", msg: `retention policy: ${warning}`, file: config.retentionFile });
  }
  const registries = await loadRegistries(config.registriesDir);
  // The flows the api stores, read with each job and kept until the configuration changes.
  const flows = new StoredFlows(registries);
  log({
    level: registries.length === 0 ? "warn" : "info",
    msg:
      registries.length === 0
        ? "no registry (LIBREDI_REGISTRIES_DIR): every flow fails with FLOW_NOT_CONFIGURED until the directories are built and the worker is restarted (docs/install.md)"
        : "registries loaded",
    registries: registries.map(({ directory: d }) => `${d.version}.${d.release} (${d.agency})`),
  });
  const local =
    config.translatorUrl === undefined
      ? new ProcessTranslator(archive, bundledMappingWorker(import.meta.url))
      : undefined;
  const translator =
    local ??
    new HttpTranslator(config.translatorUrl as string, undefined, {
      onChange: (state, openMs) =>
        log(
          state === "open"
            ? {
                level: "warn",
                msg: "the translator keeps failing: it is left alone for a while, and the messages to map wait for it",
                dependency: "translator",
                openMs,
              }
            : {
                level: "info",
                msg:
                  state === "closed" ? "the translator works again" : "trying the translator again",
                dependency: "translator",
              },
        ),
    });
  if (local !== undefined) {
    log({
      level: "warn",
      msg: "no LIBREDI_TRANSLATOR_URL: mappings run one at a time, in a process of this worker",
    });
  }

  // The temporary files of writes that a stopped process left in the archive: every replica can
  // remove them, so every replica does, now and every hour.
  const files = await FilesystemArchive.open(config.archiveDir);
  const removeLeftovers = () =>
    files
      .removeLeftovers()
      .then((removed) => {
        if (removed > 0) log({ level: "info", msg: "removed leftovers of the archive", removed });
      })
      .catch((error: unknown) =>
        log({ level: "warn", msg: "cannot clean the archive's tmp/", error: String(error) }),
      );
  void removeLeftovers();
  const cleaning = setInterval(removeLeftovers, 3_600_000);
  cleaning.unref();

  const stop = new AbortController();
  // The end of the time the jobs in hand have once the worker stops.
  const handBack = new AbortController();
  let handingBack: ReturnType<typeof setTimeout> | undefined;
  const store: MessageStore = new PgMessageStore();
  const references: References = new PgReferences();
  const databaseUrl = config.databaseUrl;
  const connect = async (statementMs: number = limits.message) => {
    const client = new pg.Client(
      connectionConfig(databaseUrl, { statementMs, idleInTransactionMs: IDLE_IN_TRANSACTION_MS }),
    );
    // Before it connects: PostgreSQL may end the session as soon as it has opened it, and an event
    // without a listener stops the process. The next statement of the connection then fails.
    client.on("error", () => undefined);
    await client.connect();
    return client;
  };
  // A database that is not there yet, or not any more: waited for here, rather than by stopping and
  // being started again until it is.
  await waitForDependency(async () => (await connect()).end(), {
    what: "database",
    mayPass: databaseMayPass,
    signal: options.signal,
    logger: {
      debug: (msg, fields) => log({ level: "debug", msg, ...fields }),
      info: (msg, fields) => log({ level: "info", msg, ...fields }),
      warn: (msg, fields) => log({ level: "warn", msg, ...fields }),
    },
  });
  const clients: pg.Client[] = [];
  const run = async (
    name: string,
    start: (client: SqlClient) => Promise<void>,
    statementMs?: number,
  ) => {
    const client = await connect(statementMs);
    clients.push(client);
    // A connection that ends is told as an event too, and one without a listener would stop the
    // process with the driver's own text. It fails the consumer at once, even between two jobs.
    const lost = new Promise<never>((_, reject) => client.on("error", reject));
    log({ level: "info", msg: "consuming", queue: name });
    return Promise.race([start(client as unknown as SqlClient), lost]);
  };
  const tellDeferral = deferralNotice(log);
  const onOutcome = (queue: string) => (outcome: Outcome) => {
    for (const entry of outcomeEntries(queue, outcome)) log(entry);
    tellDeferral(queue, outcome);
  };
  const pipeline = createPipeline({
    store,
    archive,
    translator,
    flows,
    references,
    mappingsAtOnce: config.concurrency,
  });
  const configuration = new ConfigurationListener(
    connect,
    (cause) => {
      flows.invalidate();
      log({ level: "debug", msg: "configuration changed: flows are read again", cause });
    },
    log,
  );
  await configuration.start();
  // Woken by pgmq's notifications as soon as a job is sent; polling when they are off or lost.
  const wakeups = config.notify
    ? new Map(
        [MESSAGES_QUEUE, EVENTS_QUEUE].map((queue) => [queue, new Wakeup(connect, queue, log)]),
      )
    : new Map<string, Wakeup>();
  await Promise.all([...wakeups.values()].map((wakeup) => wakeup.start()));
  const waitFor = (queue: string) => {
    const wakeup = wakeups.get(queue);
    return wakeup === undefined ? {} : { wait: wakeup.wait };
  };
  // The heartbeats of every lease of the replica, one short UPDATE per job every third of its
  // lease, and the scheduler: a connection of their own each would sit idle (#557). Opened once
  // the listeners have started: a start that fails before leaves nothing open.
  const shared = new pg.Pool({
    // A database that does not answer fails the heartbeat, which is tried again, rather than
    // holding it forever.
    ...connectionConfig(databaseUrl, { statementMs: limits.shared }),
    max: SHARED_CONNECTIONS,
    idleTimeoutMillis: 60_000,
  });
  // A connection that PostgreSQL ends while idle in the pool: the pool drops it, the next
  // statement opens another.
  shared.on("error", (error) =>
    log({ level: "warn", msg: "a shared connection failed", ...errorFields(error) }),
  );
  await checkConnections(shared, connectionsOf(config), log);
  const heartbeat = shared as unknown as SqlClient;
  // Now, and not at the first sweep of retention only: from here on, another database that uses this
  // archive removes none of the files that this one stores.
  void claimArchive(heartbeat, files).catch((error: unknown) =>
    log({
      level: "error",
      msg: "the archive is not this database's alone, or does not say",
      error: String(error),
    }),
  );
  const events = createEventHandler({ store, alertResult: alertResult(log) });
  const sweep = createAlertSweep({ settings: alertSettings ?? new Map(), archive, log });
  const retention = createRetentionSweep({
    ...(retentionPolicy === undefined ? {} : { policy: retentionPolicy }),
    apply: config.retentionApply,
    archive: files,
    orphans: { archive: files },
    log,
  });
  const consumers = [
    // `concurrency` jobs of the pipeline at a time, one per consumer and connection (ADR 12).
    ...Array.from({ length: config.concurrency }, () =>
      run(MESSAGES_QUEUE, (client) =>
        consumeCounted(client, pipelineJobs, MESSAGES_QUEUE, pipeline, {
          signal: stop.signal,
          handBack: handBack.signal,
          batch: config.batch,
          visibilitySeconds: 60,
          heartbeat,
          retry: PIPELINE_RETRY,
          // A job given up fails its message, in the transaction of the letter. Not for
          // EVENTS_QUEUE below: its jobs are transport results, whose failure has another meaning.
          onDeadLetter: createDeadLetterHandler({ store, log }),
          ...waitFor(MESSAGES_QUEUE),
          onOutcome: onOutcome(MESSAGES_QUEUE),
        }),
      ),
    ),
    run(EVENTS_QUEUE, (client) =>
      consumeCounted(client, eventJobs, EVENTS_QUEUE, events, {
        signal: stop.signal,
        handBack: handBack.signal,
        batch: config.batch,
        heartbeat,
        retry: RESULTS_RETRY,
        ...waitFor(EVENTS_QUEUE),
        onOutcome: onOutcome(EVENTS_QUEUE),
      }),
    ),
    // One job every minute per environment: polling is enough.
    run(
      SCHEDULES_QUEUE,
      (client) =>
        consumeCounted(client, scheduleJobs, SCHEDULES_QUEUE, sweep, {
          signal: stop.signal,
          handBack: handBack.signal,
          batch: 1,
          heartbeat,
          idleMs: 2000,
          onOutcome: onOutcome(SCHEDULES_QUEUE),
        }),
      limits.sweep,
    ),
    // Retention on a queue of its own (#456), so that the alert sweeps never wait behind it: a job
    // an hour per environment, and its follow-ups.
    run(
      RETENTION_QUEUE,
      (client) =>
        consumeCounted(client, retentionJobs, RETENTION_QUEUE, retention, {
          signal: stop.signal,
          handBack: handBack.signal,
          batch: 1,
          heartbeat,
          idleMs: 5000,
          onOutcome: onOutcome(RETENTION_QUEUE),
        }),
      limits.sweep,
    ),
  ];
  const running = Promise.all(consumers);
  const scheduler = runScheduler({
    database: shared,
    log,
    signal: stop.signal,
    intervalMs: config.schedulerSeconds * 1000,
  });
  // The depth and age of the worker's queues, for LibrediQueueStuck: only when metrics are served.
  const watching =
    readMetricsPort() === undefined
      ? Promise.resolve()
      : watchQueues({
          database: heartbeat,
          queues: [MESSAGES_QUEUE, EVENTS_QUEUE, SCHEDULES_QUEUE, RETENTION_QUEUE],
          intervalMs: 30_000,
          signal: stop.signal,
          log,
        });
  // A consumer that fails (the database went away) stops the service: the orchestrator restarts it.
  running.catch((error: unknown) => {
    if (stop.signal.aborted) {
      // Stopping already: a job that did not stop in time, or a database that went meanwhile. Its
      // job comes back to another worker, at once or when its lease ends.
      log({ level: "warn", msg: "a job was left to its lease", ...errorFields(error) });
      log({ level: "debug", msg: "a job was left to its lease", ...errorDetails(error) });
      return;
    }
    // The kind of error at error level; its text, which a handler's error could take from a
    // document, at debug only (#400).
    const fault = databaseFault(error);
    log({
      level: "error",
      msg:
        fault === undefined
          ? "a consumer stopped"
          : "the database cannot be used: the worker stops, and is started again until it can",
      ...(fault === undefined ? {} : { dependency: "database", fault }),
      ...errorFields(error),
    });
    log({ level: "debug", msg: "a consumer stopped", ...errorDetails(error) });
    failed();
  });
  return {
    stop: (drainMs = SHUTDOWN_MS.drain) => {
      stop.abort();
      handingBack = setTimeout(() => {
        log({ level: "warn", msg: "the jobs in hand take too long: handed back", drainMs });
        handBack.abort();
      }, drainMs);
      clearInterval(cleaning);
      for (const wakeup of wakeups.values()) void wakeup.close();
      void configuration.close();
    },
    closed: async () => {
      // Each of them: one that failed must not hide a job another still works on.
      await Promise.allSettled(consumers);
      clearTimeout(handingBack);
      await scheduler;
      await watching.catch(() => undefined);
      await Promise.all([...wakeups.values()].map((wakeup) => wakeup.close()));
      await configuration.close();
      await local?.close();
      await Promise.all(clients.map((client) => client.end().catch(() => undefined)));
      await shared.end().catch(() => undefined);
    },
    ready: async () => {
      await shared.query("SELECT 1");
    },
  };
}

/**
 * Says at start how many connections the replica takes, and warns when PostgreSQL has fewer free
 * for the services: its consumers would then fail to connect, and the replica restart in a loop,
 * or take the last connections of the api and the connectors (docs/operations.md#connections).
 */
async function checkConnections(database: pg.Pool, needed: number, log: Log): Promise<void> {
  try {
    const { rows } = await database.query<{ usable: number; used: number }>(
      `SELECT current_setting('max_connections')::int
          - current_setting('superuser_reserved_connections')::int
          - current_setting('reserved_connections')::int AS usable,
        (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend')::int AS used`,
    );
    const { usable, used } = rows[0] ?? { usable: 0, used: 0 };
    // The query's own connection is counted in `used`, and is one of `needed`.
    const free = usable - used + 1;
    log({ level: "info", msg: "PostgreSQL connections", replica: needed, usable, used });
    if (free < needed) {
      log({
        level: "warn",
        msg: "PostgreSQL has fewer connections free than this replica takes: run fewer replicas, a lower LIBREDI_WORKER_CONCURRENCY, or raise LIBREDI_POSTGRES_MAX_CONNECTIONS (docs/operations.md#connections)",
        replica: needed,
        free,
      });
    }
  } catch (error) {
    log({ level: "warn", msg: "cannot count PostgreSQL's connections", ...errorFields(error) });
  }
}
