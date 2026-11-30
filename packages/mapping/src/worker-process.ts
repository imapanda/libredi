// A worker process of the pool (isolation "process"): the same work as a thread, in a process of
// its own, so that running out of memory ends this process and never the one that runs the pool.
import type { Limits } from "./evaluate.ts";
import { createHandler, type Job } from "./serve.ts";

const handle = createHandler(JSON.parse(process.env["LIBREDI_MAPPING_LIMITS"] ?? "") as Limits);

process.on("message", async (job: Job) => {
  process.send?.(await handle(job));
});

// Sent once the code is loaded: the pool starts counting the time of a document from here.
process.send?.("ready");
