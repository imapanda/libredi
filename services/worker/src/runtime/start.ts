import { FilesystemArchive } from "@libredi/archive";
import { PgMessageStore, PgReferences } from "@libredi/db";
import type { Outcome, RetryPolicy, SqlClient } from "@libredi/queue";
import { errorDetails, errorFields, readMetricsPort } from "@libredi/service-kit";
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
import { LocalTranslator } from "../pipeline/memory.ts";
import type { MessageStore, References } from "../pipeline/ports.ts";
import { createDeadLetterHandler } from "../pipeline/stopped.ts";
import { alertResult, createAlertSweep, loadAlertSettings } from "./alerts.ts";
import { folderArchive } from "./archive.ts";
import type { WorkerConfig } from "./config.ts";
import { loadRegistries, StoredFlows } from "./flows.ts";
import { ConfigurationListener } from "./invalidation.ts";
import { outcomeEntries } from "./log.ts";
import { consumeCounted, watchQueues } from "./metrics.ts";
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

export type Log = (entry: Record<string, unknown>) => void;

export interface RunningWorker {
  /** Stops taking jobs: each consumer finishes the job in hand and hands the others back. */
  stop(): void;
  /** Resolves once the consumers have stopped and the connections are closed. */
  closed(): Promise<void>;
}

/**
 * Starts the pipeline: the consumers of the `messages`, `worker_events`, `worker_schedules` and
 * `worker_retention` queues, each on its own connection (and a heartbeat connection for the leases), with the
 * PostgreSQL stores of packages/db; the scheduler, which sends the jobs of worker.schedules (the
 * alert and retention sweeps); and, every hour, the clean-up of what interrupted writes left in the
 * archive.
 * Without a database it starts nothing and says why: the queues are in PostgreSQL.
 */
export async function startWorker(config: WorkerConfig, log: Log): Promise<RunningWorker> {
  if (config.databaseUrl === undefined) {
    log({
      level: "warn",
      msg: "no LIBREDI_DATABASE_URL: the worker takes no job (its queues are in PostgreSQL); it only answers its health check",
    });
    return { stop() {}, closed: async () => {} };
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
      msg: "no alert settings: nobody is told of a failed, stuck or unacknowledged message (docs/operations.md#alerts)",
      file: config.alertsFile,
    });
  } else {
    log({
      level: "info",
      msg: "alert settings loaded",
      channels: Object.fromEntries(
        [...alertSettings].map(([environment, settings]) => [
          environment,
          settings.channels.length,
        ]),
      ),
    });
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
  log({ level: "info", msg: "registries loaded", registries: registries.length });
  const translator =
    config.translatorUrl === undefined
      ? new LocalTranslator(archive)
      : new HttpTranslator(config.translatorUrl);
  if (config.translatorUrl === undefined) {
    log({ level: "warn", msg: "no LIBREDI_TRANSLATOR_URL: mappings run in the worker's process" });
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
  const store: MessageStore = new PgMessageStore();
  const references: References = new PgReferences();
  const connect = async () => {
    const client = new pg.Client({ connectionString: config.databaseUrl });
    await client.connect();
    return client;
  };
  const clients: pg.Client[] = [];
  const run = async (
    name: string,
    start: (client: SqlClient, heartbeat: SqlClient) => Promise<void>,
  ) => {
    const client = await connect();
    const heartbeat = await connect();
    clients.push(client, heartbeat);
    log({ level: "info", msg: "consuming", queue: name });
    return start(client as unknown as SqlClient, heartbeat as unknown as SqlClient);
  };
  const onOutcome = (queue: string) => (outcome: Outcome) => {
    for (const entry of outcomeEntries(queue, outcome)) log(entry);
  };
  const pipeline = createPipeline({ store, archive, translator, flows, references });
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
  const events = createEventHandler({ store, alertResult: alertResult(log) });
  const sweep = createAlertSweep({ settings: alertSettings ?? new Map(), archive, log });
  const retention = createRetentionSweep({
    ...(retentionPolicy === undefined ? {} : { policy: retentionPolicy }),
    apply: config.retentionApply,
    archive: files,
    log,
  });
  const running = Promise.all([
    // `concurrency` jobs of the pipeline at a time, one per consumer and connection (ADR 12).
    ...Array.from({ length: config.concurrency }, () =>
      run(MESSAGES_QUEUE, (client, heartbeat) =>
        consumeCounted(client, pipelineJobs, MESSAGES_QUEUE, pipeline, {
          signal: stop.signal,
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
    run(EVENTS_QUEUE, (client, heartbeat) =>
      consumeCounted(client, eventJobs, EVENTS_QUEUE, events, {
        signal: stop.signal,
        batch: config.batch,
        heartbeat,
        ...waitFor(EVENTS_QUEUE),
        onOutcome: onOutcome(EVENTS_QUEUE),
      }),
    ),
    // One job every minute per environment: polling is enough.
    run(SCHEDULES_QUEUE, (client, heartbeat) =>
      consumeCounted(client, scheduleJobs, SCHEDULES_QUEUE, sweep, {
        signal: stop.signal,
        batch: 1,
        heartbeat,
        idleMs: 2000,
        onOutcome: onOutcome(SCHEDULES_QUEUE),
      }),
    ),
    // Retention on a queue of its own (#456), so that the alert sweeps never wait behind it: a job
    // an hour per environment, and its follow-ups.
    run(RETENTION_QUEUE, (client, heartbeat) =>
      consumeCounted(client, retentionJobs, RETENTION_QUEUE, retention, {
        signal: stop.signal,
        batch: 1,
        heartbeat,
        idleMs: 5000,
        onOutcome: onOutcome(RETENTION_QUEUE),
      }),
    ),
  ]);
  const scheduler = runScheduler({
    connect,
    log,
    signal: stop.signal,
    intervalMs: config.schedulerSeconds * 1000,
  });
  // The depth and age of the worker's queues, for LibrediQueueStuck: only when metrics are served.
  const watching =
    readMetricsPort() === undefined
      ? Promise.resolve()
      : watchQueues({
          connect,
          queues: [MESSAGES_QUEUE, EVENTS_QUEUE, SCHEDULES_QUEUE, RETENTION_QUEUE],
          intervalMs: 30_000,
          signal: stop.signal,
          log,
        });
  // A consumer that fails (the database went away) stops the service: the orchestrator restarts it.
  running.catch((error: unknown) => {
    // The kind of error at error level; its text, which a handler's error could take from a
    // document, at debug only (#400).
    log({ level: "error", msg: "a consumer stopped", ...errorFields(error) });
    log({ level: "debug", msg: "a consumer stopped", ...errorDetails(error) });
    process.exit(1);
  });
  return {
    stop: () => {
      stop.abort();
      clearInterval(cleaning);
      for (const wakeup of wakeups.values()) void wakeup.close();
      void configuration.close();
    },
    closed: async () => {
      await running.catch(() => undefined);
      await scheduler;
      await watching.catch(() => undefined);
      await Promise.all([...wakeups.values()].map((wakeup) => wakeup.close()));
      await configuration.close();
      await Promise.all(clients.map((client) => client.end().catch(() => undefined)));
    },
  };
}
