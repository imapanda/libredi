import { fileURLToPath } from "node:url";
import { runService } from "@libredi/service-kit";
import { createStaticServer, loadFiles } from "./static.ts";

// The image puts the built console next to this bundle: /app/main.js and /app/public/.
const root = fileURLToPath(new URL("./public/", import.meta.url));

await runService({
  service: "web",
  createServer: () => createStaticServer({ service: "web", files: loadFiles(root) }),
});
