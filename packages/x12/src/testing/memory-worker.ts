import { parentPort, workerData } from "node:worker_threads";
import { type AcknowledgementDocument, acknowledge } from "../index.ts";
import { fictitious } from "./fictitious-schema.ts";

/** Checks and answers a file in a thread of its own, whose heap the test limits: see memory.test.ts. */
let number = 0;
const { report } = acknowledge(workerData as Uint8Array, {
  schemas: [fictitious],
  layout: fictitious.document.acknowledgement as AcknowledgementDocument,
  agreement: {
    authorization: { qualifier: "Q0" },
    password: { qualifier: "Q0" },
    acknowledgementRequest: "Q",
  },
  controlNumber: () => String(++number),
  notChecked: "reject",
});
parentPort?.postMessage({ complete: report.complete, errorCount: report.errorCount });
