import { runService } from "@libredi/service-kit";
import { readConfig } from "./config.ts";
import { createApp, createServer, SERVICE } from "./server.ts";

const app = createApp(readConfig());
// The service exits once its workers have: closing the server starts closing the pool, and
// onClose waits for it (a worker process left behind would outlive the service).
await runService({
  service: SERVICE,
  createServer: () => createServer(app),
  routes: ["/v1/mappings/run"],
  onClose: () => app.close(),
});
