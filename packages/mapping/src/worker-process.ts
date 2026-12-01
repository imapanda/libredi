// A worker process of the pool (isolation "process"): the same work as a thread, in a process of
// its own, so that running out of memory ends this process and never the one that runs the pool.
import { getHeapStatistics } from "node:v8";
import type { Limits } from "./evaluate.ts";
import { createHandler, type HeapReply, type HeapRequest, type Job } from "./serve.ts";

const handle = createHandler(JSON.parse(process.env["LIBREDI_MAPPING_LIMITS"] ?? "") as Limits);

process.on("message", async (message: Job | HeapRequest) => {
  if (message === "heap") {
    process.send?.({ heap: getHeapStatistics().used_heap_size } satisfies HeapReply);
    return;
  }
  process.send?.(await handle(message));
});

// Sent once the code is loaded: the pool starts counting the time of a document from here.
process.send?.("ready");
