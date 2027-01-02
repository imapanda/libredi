import { parentPort, workerData } from "node:worker_threads";
import { validate } from "../index.ts";
import { fictitious } from "./fictitious-schema.ts";

/** Checks a file in a thread of its own, whose heap the test limits: see memory.test.ts. */
const report = validate(workerData as Uint8Array, { schemas: [fictitious], summary: true });
parentPort?.postMessage({ complete: report.complete, errorCount: report.errorCount });
