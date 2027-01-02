import { PgMessageStore, PgReferences } from "@libredi/db";
import { consume, type Outcome, type SqlClient } from "@libredi/queue";
import { ConfigurationListener } from "@libredi/worker/configuration";
import { StoredFlows } from "@libredi/worker/flows";
import {
  createDeadLetterHandler,
  createEventHandler,
  createPipeline,
  EVENTS_QUEUE,
  eventJobs,
  MESSAGES_QUEUE,
  pipelineJobs,
} from "@libredi/worker/pipeline";
import { PIPELINE_RETRY, RESULTS_RETRY } from "@libredi/worker/start";
import { Wakeup } from "@libredi/worker/wakeup";
import type pg from "pg";
import type { SimProcess } from "../core/simulation.ts";
import { SimClient, SimPool } from "../postgres/client.ts";
import { registries } from "./files.ts";
import type { World } from "./world.ts";

/** The connections of a replica for the heartbeats of its leases (services/worker, start.ts). */
const SHARED_CONNECTIONS = 2;

/**
 * A replica of the worker: what `startWorker` starts, on the simulated database. The pipeline, the
 * stores, the flows, the consumers of the queues, their wake-ups and the handler of dead letters
 * are those of the service; only its connections, its archive and its translator are simulated.
 * It ends, to be started again, when a consumer fails, as the service does.
 */
export async function runWorker(world: World, process: SimProcess): Promise<void> {
  const { simulation, database, archive } = world;
  const signal = process.stopping.signal;
  const store = new PgMessageStore();
  const flows = new StoredFlows(registries);
  const connect = async () => new SimClient(database, process) as unknown as pg.Client;
  const configuration = new ConfigurationListener(
    connect,
    () => flows.invalidate(),
    () => {},
  );
  await configuration.start();
  const pipeline = createPipeline({
    store,
    archive: {
      put: (bytes) => archive.store(bytes),
      get: (sha256) => archive.read(sha256),
      has: async (sha256) => (await archive.sizeOf(sha256)) !== undefined,
    },
    translator: world.translator,
    flows,
    references: new PgReferences(),
    chainSteps: world.options.chainSteps,
  });
  const events = createEventHandler({ store });
  const heartbeat = new SimPool(database, process, SHARED_CONNECTIONS);

  // Each queue has its wake-up: `consume` would otherwise wait on a timer of the machine.
  const wakeupOf = (queue: string) => new Wakeup(connect, queue, () => {});
  const wakeups = { messages: wakeupOf(MESSAGES_QUEUE), events: wakeupOf(EVENTS_QUEUE) };
  await Promise.all([wakeups.messages.start(), wakeups.events.start()]);
  signal.addEventListener("abort", () => {
    void wakeups.messages.close();
    void wakeups.events.close();
    void configuration.close();
  });

  const told = (queue: string) => (outcome: Outcome) => {
    simulation.count(`${queue} ${outcome.result}`);
    if (outcome.result === "retry") world.onError(process.name, outcome.error);
    simulation.note(process.name, () =>
      outcome.result === "retry" || outcome.result === "dead"
        ? `${queue} job ${outcome.msgId}: ${outcome.result} (${outcome.error.slice(0, 120)})`
        : `${queue} job ${outcome.msgId}: ${outcome.result}`,
    );
  };
  const common = (queue: string, { wait }: Wakeup) => ({
    signal,
    heartbeat,
    wait,
    onOutcome: told(queue),
  });
  const connection = (): SqlClient => new SimClient(database, process);

  await Promise.all([
    ...Array.from({ length: world.options.workerConcurrency }, () =>
      consume(connection(), pipelineJobs, MESSAGES_QUEUE, pipeline, {
        ...common(MESSAGES_QUEUE, wakeups.messages),
        batch: world.options.workerBatch,
        visibilitySeconds: 60,
        retry: PIPELINE_RETRY,
        onDeadLetter: createDeadLetterHandler({ store }),
      }),
    ),
    consume(connection(), eventJobs, EVENTS_QUEUE, events, {
      ...common(EVENTS_QUEUE, wakeups.events),
      retry: RESULTS_RETRY,
    }),
  ]);
}
