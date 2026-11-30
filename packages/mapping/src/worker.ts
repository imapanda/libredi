// A worker thread of the pool (isolation "thread").
import { parentPort, workerData } from "node:worker_threads";
import type { Limits } from "./evaluate.ts";
import { createHandler, type Job } from "./serve.ts";

export type { Job, Reply } from "./serve.ts";

const handle = createHandler(workerData as Limits);

parentPort?.on("message", async (job: Job) => {
  parentPort?.postMessage(await handle(job));
});

// Sent once the code is loaded: the pool starts counting the time of a document from here.
parentPort?.postMessage("ready");
