import { createLogger, runService } from "@libredi/service-kit";
import { capacityOf, readConfig } from "./config.ts";
import { createApp, createServer, ROUTES, SERVICE } from "./server.ts";

const config = readConfig();
if (process.argv[2] !== "healthcheck") {
  const { fits, fields } = capacityOf(config);
  const logger = createLogger({ service: SERVICE });
  if (fits) logger.info("capacity", fields);
  else logger.warn("the workers may take more memory than there is: fewer, or more memory", fields);
}
const app = createApp(config);
// The service exits once its workers have: closing the server starts closing the pool, and
// onClose waits for it (a worker process left behind would outlive the service).
await runService({
  service: SERVICE,
  routes: ROUTES,
  createServer: () => createServer(app),
  onShutdown: () => app.drain(),
  onClose: () => app.close(),
  // Its own (server.ts): it looks at the archive and at the workers.
  readiness: false,
});
