import { databaseFault } from "@libredi/db";
import { createLogger, errorFields, runService } from "@libredi/service-kit";
import { type ApiServer, createApiServer, SERVICE } from "./server.ts";

// Built only when the service starts: `main healthcheck` must stay a cheap probe.
let api: ApiServer | undefined;
await runService({
  service: SERVICE,
  createServer: async () => {
    try {
      api = await createApiServer();
    } catch (error) {
      // What to set, or that the database is down: nothing of a document is known at start-up, so
      // the text is safe to log (ADR 14). The process is started again until it can work.
      const fault = databaseFault(error);
      createLogger({ service: SERVICE }).error("cannot start", {
        reason:
          fault === undefined
            ? error instanceof Error
              ? error.message
              : String(error)
            : `the database cannot be used (${fault})`,
        ...errorFields(error),
      });
      process.exit(2);
    }
    return api.server;
  },
  onShutdown: () => api?.beginShutdown(),
  onClose: async () => {
    await api?.close();
  },
});
