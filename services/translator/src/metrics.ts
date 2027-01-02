import { DEFAULT_LIMITS, type LimitName } from "@libredi/mapping";
import type { MappingPool, WorkerEnd } from "@libredi/mapping/pool";
import type { Registry } from "@libredi/service-kit";
import type { FairPlaces } from "./places.ts";

/**
 * What a replica says of its work, besides the requests that service-kit counts. The labels are
 * names of this service, never something a mapping, a document or a caller holds.
 */
export interface TranslatorMetrics {
  /** A document has waited for its turn, in seconds. */
  waited(seconds: number): void;
  /** A document has been in a worker, in seconds. */
  ran(seconds: number): void;
  limited(limit: LimitName): void;
  workerEnded(reason: WorkerEnd): void;
}

const ENDS: readonly WorkerEnd[] = ["idle", "time", "memory", "failed", "closed"];
const LIMITS: ReadonlySet<string> = new Set([
  ...Object.keys(DEFAULT_LIMITS),
  "memoryMb",
  "residentMb",
]);

/** A document that maps takes a few milliseconds, and the longest a few seconds. */
const SECONDS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export function translatorMetrics(
  registry: Registry,
  { pool, places, workers }: { pool: MappingPool; places: FairPlaces; workers: number },
): TranslatorMetrics {
  registry
    .gauge("libredi_translator_workers_max", "Workers this replica may run at once.")
    .set(undefined, workers);
  registry.gauge(
    "libredi_translator_workers",
    "Workers of this replica, by state: busy with a document, idle, or stopping.",
    ["state"],
    (gauge) => {
      for (const [state, count] of Object.entries(pool.workers())) gauge.set({ state }, count);
    },
  );
  registry.gauge(
    "libredi_translator_documents_waiting",
    "Documents that wait for their turn.",
    [],
    (gauge) => gauge.set(undefined, places.waiting),
  );
  const waits = registry.histogram(
    "libredi_translator_wait_seconds",
    "Time a document waited for its turn.",
    [],
    SECONDS,
  );
  const runs = registry.histogram(
    "libredi_translator_run_seconds",
    "Time a document was in the pool of workers, whether it was mapped or not.",
    [],
    SECONDS,
  );
  const limits = registry.counter(
    "libredi_translator_limits_reached_total",
    "Documents stopped by a limit, by the name of the limit.",
    ["limit"],
  );
  const ends = registry.counter(
    "libredi_translator_workers_ended_total",
    "Workers that ended: idle for a while, stopped for their time or their memory, failed by themselves, or closed with the service.",
    ["reason"],
  );
  // Written at zero, so that a rate sees the first one.
  for (const reason of ENDS) ends.inc({ reason }, 0);
  for (const limit of ["timeoutMs", "memoryMb", "residentMb"]) limits.inc({ limit }, 0);
  return {
    waited: (seconds) => waits.observe(undefined, seconds),
    ran: (seconds) => runs.observe(undefined, seconds),
    // The name comes from a worker, which runs what it is given.
    limited: (limit) => limits.inc({ limit: LIMITS.has(limit) ? limit : "other" }),
    workerEnded: (reason) => ends.inc({ reason }),
  };
}
