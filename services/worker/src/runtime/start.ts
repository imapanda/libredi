import { PgMessageStore, PgReferences } from "@libredi/db";
import { consume, type Outcome, type SqlClient } from "@libredi/queue";
import { errorDetails, errorFields } from "@libredi/service-kit";
import pg from "pg";
import { createEventHandler, createPipeline } from "../pipeline/handlers.ts";
import { EVENTS_QUEUE, eventJobs, MESSAGES_QUEUE, pipelineJobs } from "../pipeline/jobs.ts";
import { LocalTranslator } from "../pipeline/memory.ts";
import type { MessageStore, References } from "../pipeline/ports.ts";
import { folderArchive } from "./archive.ts";
import type { WorkerConfig } from "./config.ts";
import { loadRegistries, StoredFlows } from "./flows.ts";
import { ConfigurationListener } from "./invalidation.ts";
import { outcomeEntries } from "./log.ts";
import { HttpTranslator } from "./translator.ts";
import { Wakeup } from "./wakeup.ts";

export type Log = (entry: Record<string, unknown>) => void;

export interface RunningWorker {
  /** Stops taking jobs: each consumer finishes the job in hand and hands the others back. */
  stop(): void;
  /** Resolves once the consumers have stopped and the connections are closed. */
  closed(): Promise<void>;
}

/**
 * Starts the pipeline: the consumers of the `messages` and `worker_events` queues, each on its own
 * connection (and a heartbeat connection for the leases), with the PostgreSQL stores of
 * packages/db. Without a database it starts nothing and says why: the queues are in PostgreSQL.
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
  const events = createEventHandler({ store });
  const running = Promise.all([
    // `concurrency` jobs of the pipeline at a time, one per consumer and connection (ADR 12).
    ...Array.from({ length: config.concurrency }, () =>
      run(MESSAGES_QUEUE, (client, heartbeat) =>
        consume(client, pipelineJobs, MESSAGES_QUEUE, pipeline, {
          signal: stop.signal,
          batch: config.batch,
          visibilitySeconds: 60,
          heartbeat,
          ...waitFor(MESSAGES_QUEUE),
          onOutcome: onOutcome(MESSAGES_QUEUE),
        }),
      ),
    ),
    run(EVENTS_QUEUE, (client, heartbeat) =>
      consume(client, eventJobs, EVENTS_QUEUE, events, {
        signal: stop.signal,
        batch: config.batch,
        heartbeat,
        ...waitFor(EVENTS_QUEUE),
        onOutcome: onOutcome(EVENTS_QUEUE),
      }),
    ),
  ]);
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
      for (const wakeup of wakeups.values()) void wakeup.close();
      void configuration.close();
    },
    closed: async () => {
      await running.catch(() => undefined);
      await Promise.all([...wakeups.values()].map((wakeup) => wakeup.close()));
      await configuration.close();
      await Promise.all(clients.map((client) => client.end().catch(() => undefined)));
    },
  };
}
