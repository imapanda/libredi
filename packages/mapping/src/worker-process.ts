// A worker process of the pool (isolation "process"): the same work as a thread, in a process of
// its own, so that running out of memory ends this process and never the one that runs the pool.
import { getHeapStatistics } from "node:v8";
import { confine } from "./confine.ts";
import type { Limits } from "./limits.ts";
import {
  createHandler,
  type HeapReply,
  type HeapRequest,
  isStatsRequest,
  type Job,
  type StatsRequest,
} from "./serve.ts";

confine(process);

const limits = JSON.parse(process.env["LIBREDI_MAPPING_LIMITS"] ?? "") as Limits;
const handler = createHandler(limits, () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
});

process.on("message", async (message: Job | HeapRequest | StatsRequest) => {
  if (message === "heap") {
    process.send?.({ heap: getHeapStatistics().used_heap_size } satisfies HeapReply);
    return;
  }
  if (isStatsRequest(message)) {
    process.send?.(handler.stats());
    return;
  }
  process.send?.(await handler.run(message));
});

// Sent once the code is loaded: the pool starts counting the time of a document from here.
process.send?.("ready");
