import { runService } from "@libredi/service-kit";
import { readConfig } from "./config.ts";
import { createApp, createServer, SERVICE } from "./server.ts";

const NOTHING = "0".repeat(64);
const app = createApp(readConfig());
// The service exits once its workers have: closing the server starts closing the pool, and
// onClose waits for it (a worker process left behind would outlive the service).
await runService({
  service: SERVICE,
  createServer: () => createServer(app),
  onClose: () => app.close(),
  // The folder the documents and their results go through: looked up, not read. No object has this
  // address, and a folder that is not there, or that cannot be read, fails.
  readiness: app.archive === undefined ? {} : { archive: async () => app.archive?.has(NOTHING) },
});
