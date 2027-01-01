import { type AddressInfo, connect, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PLACES, limitApi } from "./admission.ts";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { MAPPING_VERSION_BYTES } from "./configuration/routes.ts";
import { DEFAULT_LIMITS } from "./limits.ts";
import { INTAKE_LIMIT_BYTES } from "./messages/routes.ts";

/*
 * Clients that send slowly or too much, on a real port: each is cut off or refused, and holds
 * nothing meanwhile. The times are short here; docs/operations.md has the real ones.
 */

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function serve() {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const { secret } = await tokens.create({ name: "admin", role: "admin" });
  const limits = { ...DEFAULT_LIMITS, headersTimeoutMs: 200, requestTimeoutMs: 400 };
  const app = buildApp({ tokens, limits });
  await app.ready();
  limitApi(app.server, { ...DEFAULT_PLACES, intake: 1, maxWaitMs: 10_000 }, limits);
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    app.server.closeAllConnections();
    await app.close();
  });
  const port = (app.server.address() as AddressInfo).port;
  /** What the api answers to this text, once it has closed the connection. */
  const send = (head: string, feed?: (socket: Socket) => void) =>
    new Promise<string>((resolve) => {
      const socket = connect(port, "127.0.0.1");
      let answer = "";
      socket.on("data", (chunk) => {
        answer += chunk.toString();
      });
      socket.on("error", () => {});
      socket.on("close", () => resolve(answer));
      socket.write(head);
      feed?.(socket);
    });
  const post = (path: string, length: string) =>
    `POST ${path} HTTP/1.1\r\nhost: api\r\nauthorization: Bearer ${secret}\r\ncontent-type: application/json\r\n${length}\r\n\r\n`;
  return { port, secret, send, post };
}

describe("a client that sends slowly", () => {
  it("is cut off when its headers do not end in time", async () => {
    const { send } = await serve();
    const started = performance.now();
    expect(await send("GET /messages HTTP/1.1\r\nhost: api\r\n")).toMatch(/^HTTP\/1\.1 408 /);
    expect(performance.now() - started).toBeGreaterThanOrEqual(200);
  });

  it("is cut off when its body does not end in time, and gives its place to the next file", async () => {
    const { port, secret, send, post } = await serve();
    const path = "/messages?environment=test&partnerId=1";
    const slow = send(post(path, "content-length: 1000"), (socket) => {
      const trickle = setInterval(() => socket.write("U"), 50);
      socket.once("close", () => clearInterval(trickle));
    });
    // One file at a time here: the next one waits for the slow one to be cut off.
    const next = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body: "UNB+UNOC:3",
    });
    expect(next.status).not.toBe(503);
    expect(await slow).toMatch(/^(?:HTTP\/1\.1 408 |$)/);
  });
});

describe("a client that sends too much", () => {
  // Every route has the 1 MiB of an ordinary request unless it says otherwise, on purpose.
  it.each([
    ["/tokens", DEFAULT_LIMITS.bodyBytes],
    ["/mappings/1/versions", MAPPING_VERSION_BYTES],
    ["/messages?environment=test&partnerId=1", INTAKE_LIMIT_BYTES],
  ])("is refused on %s over %i bytes, before it sends them", async (path, most) => {
    const { send, post } = await serve();
    const answer = await send(post(path, `content-length: ${most + 1}`));
    expect(answer).toMatch(/^HTTP\/1\.1 413 /);
    expect(answer).toContain("application/problem+json");
  });

  it("is refused as soon as it passes the limit when it does not say how much it sends", async () => {
    const { send, post } = await serve();
    let sent = 0;
    const answer = await send(post("/tokens", "transfer-encoding: chunked"), (socket) => {
      const chunk = "x".repeat(64 * 1024);
      const more = () => {
        if (socket.destroyed) return;
        sent += chunk.length;
        socket.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`, () => setImmediate(more));
      };
      more();
    });
    expect(answer).toMatch(/^HTTP\/1\.1 413 /);
    // Far from all it would have sent: what the sockets held when the limit was passed, at most.
    expect(sent).toBeLessThan(32 * DEFAULT_LIMITS.bodyBytes);
  });
});
