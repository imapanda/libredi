import { parentPort, workerData } from "node:worker_threads";
import { type OverridesView, type RegistryView, validate } from "@libredi/edifact";

/*
 * The worker thread that validates samples (#141): the validator of @libredi/edifact is
 * synchronous, and a pathological file of 1 MiB takes it hundreds of milliseconds and tens of MiB,
 * so it runs here, apart from the event loop of the api, under the time and memory limits the
 * SampleValidator sets. The registries and overrides come once, at start.
 */

interface Library {
  readonly registries: readonly RegistryView[];
  readonly overrides: readonly (readonly [string, OverridesView])[];
  readonly maxIssues: number;
}
export interface Job {
  readonly id: number;
  readonly bytes: Uint8Array;
  readonly named: readonly string[];
}

const library = workerData as Library;
const overrides = new Map(library.overrides);

parentPort?.on("message", (job: Job) => {
  try {
    const report = validate(job.bytes, {
      maxIssues: library.maxIssues,
      registries: library.registries,
      overrides: job.named.map((name) => overrides.get(name) as OverridesView),
    });
    parentPort?.postMessage({ id: job.id, report });
  } catch (error) {
    parentPort?.postMessage({ id: job.id, error: String(error) });
  }
});
