import { createLogger, readPort, runService } from "@libredi/service-kit";
import { capacityOf, readConfig } from "./config.ts";
import { isReady } from "./readiness.ts";
import { createApp, createServer, READY_PATH, ROUTES, SERVICE } from "./server.ts";

const config = readConfig();
if (process.argv[2] === "healthcheck") {
  // The container is healthy when it can map a document, not when its process runs: nothing restarts
  // or moves a replica for it in Compose, and `docker compose up --wait` and `ps` then tell the truth.
  process.exit((await isReady(`http://127.0.0.1:${readPort()}${READY_PATH}`)) ? 0 : 1);
} else {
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
});
