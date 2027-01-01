import { createLogger, errorDetails, errorFields, runService } from "@libredi/service-kit";
import { ConfigError, readConfig } from "./runtime/config.ts";
import { entriesTo } from "./runtime/log.ts";
import { type RunningWorker, startWorker } from "./runtime/start.ts";
import { createServer, SERVICE } from "./server.ts";

// The lines of every service, with the ids of the job's message (docs/observability.md), from the
// level of LOG_LEVEL up: a debug line can quote a partner's document (#400, ADR 14).
const log = entriesTo(createLogger({ service: SERVICE }));

let worker: RunningWorker | undefined;
if (process.argv[2] !== "healthcheck") {
  try {
    worker = await startWorker(readConfig(process.env), log);
  } catch (error) {
    // A configuration error says what to set; any other is named by its kind, and its text,
    // which says nothing of a document at start-up but may say more than needed, at debug (#400).
    log(
      error instanceof ConfigError
        ? { level: "error", msg: error.message }
        : { level: "error", msg: "cannot start", ...errorFields(error) },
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
