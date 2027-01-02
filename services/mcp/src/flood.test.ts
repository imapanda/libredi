import type { Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createServer, DEFAULT_REQUESTS_AT_ONCE } from "./server.ts";

/*
 * What the MCP server does past its capacity, as service-kit's limitRequests has it: as many
 * requests at once as it has places, a few that wait, 503 for the rest, before the api is asked
 * anything.
 */

const TOKEN = `libredi_0000000000000001_${"v".repeat(43)}`;
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

/** The server over an api that answers when the test lets it. */
async function serve(env: NodeJS.ProcessEnv) {
  const asked: (() => void)[] = [];
  const api = (() =>
    new Promise<Response>((resolve) => {
      asked.push(() => resolve(Response.json({ id: "1", name: "assistant", role: "viewer" })));
    })) as unknown as typeof globalThis.fetch;
  const server = createServer(env, api);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const ping = () =>
    fetch(`http://127.0.0.1:${port}/`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
  return { asked, ping, port };
}

describe("the MCP server under a flood", () => {
  it("asks the api for no more requests at once than it has places, and refuses the rest", async () => {
    const { asked, ping, port } = await serve({
      LIBREDI_MCP_REQUESTS_AT_ONCE: "2",
      // Long: on a busy machine, the ones that wait are not refused for that.
      LIBREDI_MCP_MAX_WAIT_MS: "10000",
    });
    const answers = Array.from({ length: 50 }, ping);
    let refused = 0;
    await new Promise<void>((resolve) => {
      for (const answer of answers) {
        void answer.then(async (response) => {
          if (response.status !== 503) return;
          expect(Number(response.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
          expect(await response.json()).toMatchObject({ status: 503, code: "OVERLOADED" });
          refused += 1;
          // Two have a place, eight wait for one.
          if (refused === 40) resolve();
        });
      }
    });
    await expect.poll(() => asked.length).toBe(2);
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    for (let answered = 0; answered < 10; answered++) {
      await expect.poll(() => asked.length).toBeGreaterThan(answered);
      asked[answered]?.();
    }
    const statuses = (await Promise.all(answers)).map((response) => response.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(10);
    expect(asked).toHaveLength(10);
  });

  it("goes on while clients send their requests slowly: they take no place meanwhile", async () => {
    const { asked, ping, port } = await serve({
      LIBREDI_MCP_REQUESTS_AT_ONCE: "1",
      LIBREDI_MCP_MAX_WAIT_MS: "10000",
    });
    const slow = Array.from({ length: 5 }, () => {
      const socket = connect(port, "127.0.0.1");
      socket.on("error", () => {});
      socket.write(
        `POST / HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${TOKEN}\r\ncontent-length: 1000\r\n\r\n{`,
      );
      return socket;
    });
    // Each has a place while its token is checked, one after the other, and then none.
    for (let n = 0; n < 5; n++) {
      await expect.poll(() => asked.length, { timeout: 5_000 }).toBe(n + 1);
      asked[n]?.();
    }
    const answer = ping();
    await expect.poll(() => asked.length, { timeout: 5_000 }).toBe(6);
    asked[5]?.();
    expect((await answer).status).toBe(200);
    for (const socket of slow) socket.destroy();
  });

  it("refuses a number of places that is none at start-up", () => {
    expect(() => createServer({ LIBREDI_MCP_REQUESTS_AT_ONCE: "none" })).toThrow(
      "LIBREDI_MCP_REQUESTS_AT_ONCE must be a whole number from 1 to 1000",
    );
    // The console keeps as many places of the api (services/api/src/admission.ts has 32).
    expect(DEFAULT_REQUESTS_AT_ONCE).toBe(16);
  });
});

describe("the MCP server and a client that sends slowly", () => {
  it("cuts off one that does not end its headers, or its request, in time", async () => {
    const server = createServer({}, (async () =>
      Response.json({ id: "1", name: "assistant", role: "viewer" })) as typeof globalThis.fetch);
    servers.push(server);
    expect([server.headersTimeout, server.requestTimeout, server.keepAliveTimeout]).toEqual([
      10_000, 60_000, 5_000,
    ]);
    server.headersTimeout = 200;
    server.requestTimeout = 400;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const send = (text: string) =>
      new Promise<string>((resolve) => {
        const socket = connect(port, "127.0.0.1");
        let answer = "";
        socket.on("data", (chunk) => {
          answer += chunk.toString();
        });
        socket.on("error", () => {});
        socket.on("close", () => resolve(answer));
        socket.write(text);
      });
    expect(await send("POST / HTTP/1.1\r\nhost: x\r\n")).toMatch(/^HTTP\/1\.1 408 /);
    const started = performance.now();
    const answer = await send(
      `POST / HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${TOKEN}\r\ncontent-length: 1000\r\n\r\n{`,
    );
    expect(performance.now() - started).toBeGreaterThanOrEqual(400);
    expect(answer).toMatch(/^(?:HTTP\/1\.1 408 |$)/);
  });
});
