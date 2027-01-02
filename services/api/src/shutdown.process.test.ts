import { request } from "node:http";
import { fileURLToPath } from "node:url";
import {
  freePort,
  runServiceProcess,
  type ServiceProcess,
} from "@libredi/service-kit/testing-process";
import { afterEach, describe, expect, it } from "vitest";

/*
 * The api as its container runs it, told to stop in the middle of its work: a file that is being
 * sent is received whole and recorded, and a caller that comes meanwhile is told to go elsewhere.
 */

const main = fileURLToPath(new URL("./main.ts", import.meta.url));
const TOKEN = `libredi_0123456789abcdef_${"s".repeat(43)}`;
const services: ServiceProcess[] = [];
afterEach(() => {
  for (const { child } of services.splice(0)) child.kill("SIGKILL");
});

async function start() {
  const port = await freePort();
  const service = runServiceProcess(main, { PORT: String(port), LIBREDI_ADMIN_TOKEN: TOKEN });
  services.push(service);
  await service.says('"msg":"listening"');
  const authorization = `Bearer ${TOKEN}`;
  const partner = await fetch(`http://127.0.0.1:${port}/environments/test/partners`, {
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify({ name: "Sample Retail", identifiers: [] }),
  });
  const { id } = (await partner.json()) as { id: string };
  return { service, port, authorization, file: `/messages?environment=test&partnerId=${id}` };
}

describe("the api told to stop", () => {
  it("receives the file that is being sent, takes nothing new, and ends well", async () => {
    const { service, port, authorization, file } = await start();
    const content = Buffer.from("UNB+UNOC:3+A:14+B:14+261201:0100+REF1'UNZ+0+REF1'");
    const sent = request({
      port,
      host: "127.0.0.1",
      method: "POST",
      path: file,
      headers: { authorization, "content-length": String(content.length) },
    });
    const answer = new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      sent.once("error", reject);
      sent.once("response", (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.once("end", () => resolve({ status: response.statusCode, body }));
      });
    });
    sent.write(content.subarray(0, 20));
    // The api has it: its request is logged as it comes.
    await service.says('"method":"POST","url":"/messages"');
    service.child.kill("SIGTERM");
    await service.says('"msg":"shutting down"');
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
    sent.end(content.subarray(20));
    const { status, body } = await answer;
    expect(status).toBe(201);
    expect(JSON.parse(body)).toMatchObject({ state: "received", size: content.length });
    expect(await service.exit).toEqual({ code: 0, signal: null });
  });

  it("stops well while it waits for a database that is not there", async () => {
    const port = await freePort();
    // Port 9 (discard) on loopback refuses connections.
    const service = runServiceProcess(main, {
      PORT: String(port),
      LIBREDI_DATABASE_URL: "postgres://libredi@127.0.0.1:9/libredi",
      LIBREDI_ARCHIVE_DIR: "/tmp",
    });
    services.push(service);
    await service.says('"msg":"waiting for the database to start"');
    service.child.kill("SIGTERM");
    expect(await service.exit).toEqual({ code: 0, signal: null });
    expect(service.output()).not.toContain("cannot start");
  });
});
