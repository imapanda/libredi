import { runService } from "@libredi/service-kit";
import { optionsFrom } from "./config.ts";
import { createServer, SERVICE } from "./server.ts";

const options = await optionsFrom(process.env);
await runService({ service: SERVICE, createServer: () => createServer(options) });
