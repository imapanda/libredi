// A worker thread of the pool (isolation "thread").
import { parentPort, workerData } from "node:worker_threads";
import type { Limits } from "./limits.ts";
import { createHandler, isStatsRequest, type Job, type StatsRequest } from "./serve.ts";

export type { Job, Reply, StatsReply, StatsRequest } from "./serve.ts";

// By the clock, as the pool sees a thread from outside: with the two apart, the pool would stop a
// worker that was about to say which field it was at.
const handler = createHandler(workerData as Limits);

parentPort?.on("message", async (message: Job | StatsRequest) => {
  if (isStatsRequest(message)) {
    parentPort?.postMessage(handler.stats());
    return;
  }
  parentPort?.postMessage(await handler.run(message));
});

// Sent once the code is loaded: the pool starts counting the time of a document from here.
parentPort?.postMessage("ready");
