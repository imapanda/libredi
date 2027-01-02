import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import {
  freePort,
  runServiceProcess,
  type ServiceProcess,
} from "@libredi/service-kit/testing-process";
import { afterEach, describe, expect, it } from "vitest";

const main = fileURLToPath(new URL("./main.ts", import.meta.url));
const services: ServiceProcess[] = [];
let api: Server | undefined;
afterEach(async () => {
  for (const { child } of services.splice(0)) child.kill("SIGKILL");
  await new Promise<void>((resolve) => {
    if (api === undefined) return resolve();
    api.close(() => resolve());
    api.closeAllConnections();
  });
});

describe("the MCP server told to stop", () => {
  it("answers the request it is working on, and ends well", async () => {
    const asked: ServerResponse[] = [];
    let onAsked = () => {};
    const working = new Promise<void>((resolve) => {
      onAsked = resolve;
    });
    api = createServer((_request, response) => {
      asked.push(response);
      onAsked();
    });
    await new Promise<void>((resolve) => api?.listen(0, "127.0.0.1", resolve));
    const port = await freePort();
    const service = runServiceProcess(main, {
      PORT: String(port),
      LIBREDI_API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    });
    services.push(service);
    await service.says('"msg":"listening"');
    expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);

    const answer = fetch(`http://127.0.0.1:${port}/`, {
      method: "POST",
      headers: {
        authorization: `Bearer libredi_0000000000000001_${"v".repeat(43)}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    await working;
    service.child.kill("SIGTERM");
    await service.says('"msg":"shutting down"');
    asked[0]?.writeHead(200, { "content-type": "application/json" });
    asked[0]?.end(JSON.stringify({ id: "1", name: "assistant", role: "viewer" }));
    expect((await answer).status).toBe(200);
    expect(await service.exit).toEqual({ code: 0, signal: null });
  });
});
