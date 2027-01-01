import { errorDetails, errorFields, runService } from "@libredi/service-kit";
import { readConfig } from "./runtime/config.ts";
import { leveled } from "./runtime/log.ts";
import { type RunningWorker, startWorker } from "./runtime/start.ts";
import { startFailure } from "./runtime/start-failure.ts";
import { createServer, SERVICE } from "./server.ts";

// From the level of LOG_LEVEL up: a debug line can quote a partner's document (#400, ADR 14).
const log = leveled((entry: Record<string, unknown>) =>
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), service: SERVICE, ...entry })}\n`,
  ),
);

let worker: RunningWorker | undefined;
if (process.argv[2] !== "healthcheck") {
  try {
    worker = await startWorker(readConfig(process.env), log);
  } catch (error) {
    // A configuration error says what to set; any other is named by its kind, and its text,
    // which says nothing of a document at start-up but may say more than needed, at debug (#400).
    const reason = startFailure(error);
    log(
      reason === undefined
        ? { level: "error", msg: "cannot start", ...errorFields(error) }
        : { level: "error", msg: reason },
    );
    log({ level: "debug", msg: "cannot start", ...errorDetails(error) });
    process.exit(2);
  }
}

await runService({
  service: SERVICE,
  createServer,
  onShutdown: () => worker?.stop(),
  onClose: async () => worker?.closed(),
  // A job or a lease left half done is recovered by a restart, not by going on.
  onUnhandledRejection: "exit",
});
