import { runService } from "@libredi/service-kit";
import { type ApiServer, createApiServer, SERVICE } from "./server.ts";

// Built only when the service starts: `main healthcheck` must stay a cheap probe.
let api: ApiServer | undefined;
await runService({
  service: SERVICE,
  createServer: async () => {
    api = await createApiServer();
    return api.server;
  },
  onShutdown: () => api?.beginShutdown(),
  onClose: async () => {
    await api?.close();
  },
});
