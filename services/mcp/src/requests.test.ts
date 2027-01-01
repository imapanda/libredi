import { type Server, request as send } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createMcpHttpServer } from "./http.ts";

/*
 * Requests the server cannot serve as it means to: a method that is not MCP's, a client that
 * leaves in the middle of its request. Each is answered, or its connection closed, and reported;
 * the server goes on serving the others.
 */

const TOKEN = `libredi_0000000000000001_${"v".repeat(43)}`;
const api = (async () =>
  Response.json({ id: "1", name: "assistant", role: "viewer" })) as typeof globalThis.fetch;

async function serve() {
  const errors: unknown[] = [];
  const server: Server = createMcpHttpServer({
    service: "mcp",
    apiUrl: "http://api",
    fetch: api,
    onError: (error) => errors.push(error),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const healthy = async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).status === 200;
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return { port, errors, healthy, close };
}

/** A raw request, as a client that does not follow the rules can send it. */
function raw(port: number, method: string, body?: string, length?: number) {
  return new Promise<{ status: number; allow: string | undefined } | "closed">((resolve) => {
    const request = send({
      host: "127.0.0.1",
      port,
      path: "/",
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        ...(length === undefined ? {} : { "content-length": String(length) }),
      },
    });
    request.on("response", (response) => {
      response.resume();
      resolve({ status: response.statusCode ?? 0, allow: response.headers.allow });
    });
    request.on("error", () => resolve("closed"));
    if (body === undefined) {
      request.end();
    } else {
      request.write(body);
      // The client leaves before the end of the body it announced.
      setTimeout(() => request.destroy(), 50);
    }
  });
}

describe("requests the server cannot serve as it means to", () => {
  it.each(["TRACE", "PUT", "PATCH", "OPTIONS"])(
    "answers %s with 405, before it reads anything, and goes on",
    async (method) => {
      const { port, healthy, close } = await serve();
      try {
        expect(await raw(port, method)).toEqual({ status: 405, allow: "GET, POST, DELETE" });
        expect(await healthy()).toBe(true);
      } finally {
        await close();
      }
    },
  );

  it("closes, reports and survives a request whose body never ends", async () => {
    const { port, errors, healthy, close } = await serve();
    try {
      expect(await raw(port, "POST", '{"jsonrpc":', 100_000)).toBe("closed");
      await expect.poll(() => errors.length, { timeout: 5_000 }).toBeGreaterThan(0);
      expect(await healthy()).toBe(true);
      // And the next client is served.
      const next = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(next.status).toBe(200);
    } finally {
      await close();
    }
  });
});
