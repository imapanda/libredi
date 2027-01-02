import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMcpHttpServer, REFUSALS_PER_MINUTE } from "./http.ts";

/*
 * What a client of the MCP server gets while the api fails (docs/failure-modes.md): a 503 that says
 * when to come back, in time, and the server works again by itself. The api is a server of the test
 * that fails as asked.
 */

const token = (n: number) => `libredi_${String(n).padStart(16, "0")}_${"v".repeat(43)}`;

describe("the MCP server while the api fails", () => {
  let answer: (response: ServerResponse) => void;
  const works = (response: ServerResponse) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: "1", name: "assistant", role: "viewer" }));
  };
  let api: Server;
  let server: Server;
  const listen = (on: Server) =>
    new Promise<number>((resolve) =>
      on.listen(0, "127.0.0.1", () => resolve((on.address() as AddressInfo).port)),
    );
  const close = (one: Server) =>
    new Promise<void>((resolve) => {
      one.close(() => resolve());
      one.closeAllConnections();
    });

  beforeEach(async () => {
    answer = works;
    api = createServer((request, response) => {
      request.resume();
      answer(response);
    });
    server = createMcpHttpServer({
      service: "mcp",
      apiUrl: `http://127.0.0.1:${await listen(api)}`,
      checkTimeoutMs: 300,
    });
    await listen(server);
  });
  afterEach(async () => {
    await close(server);
    await close(api);
  });

  const ping = (n = 1) =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token(n)}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      signal: AbortSignal.timeout(4_000),
    });

  it.each([
    ["hangs", () => undefined],
    ["resets the connection", (response: ServerResponse) => response.socket?.resetAndDestroy()],
    ["answers something else", (response: ServerResponse) => response.end("<html>")],
    ["cuts its answer", (response: ServerResponse) => void response.socket?.end("HTTP/1.1 200")],
  ])(
    "answers 503, with a time to come back, when the api %s, then works again",
    async (_, fails) => {
      answer = fails;
      const refused = await ping();
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBe("10");
      answer = works;
      expect((await ping()).status).toBe(200);
    },
  );

  it("passes on the time the api asks for", async () => {
    answer = (response) => {
      response.writeHead(503, { "content-type": "application/problem+json", "retry-after": "7" });
      response.end(JSON.stringify({ type: "about:blank", title: "Unavailable", status: 503 }));
    };
    expect((await ping()).headers.get("retry-after")).toBe("7");
  });

  it("lets go of the checks of an api that hangs: they hold no place of their address", async () => {
    answer = () => undefined;
    const held = await Promise.all(Array.from({ length: REFUSALS_PER_MINUTE }, (_, n) => ping(n)));
    expect(new Set(held.map(({ status }) => status))).toEqual(new Set([503]));
    answer = works;
    expect((await ping(REFUSALS_PER_MINUTE)).status).toBe(200);
  });
});
