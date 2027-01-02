import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "./server.ts";

/*
 * The MCP server when the api keeps failing: an assistant is told at once, and when to come back,
 * instead of waiting for a time limit in a place that others wait for.
 */

const TOKEN = `libredi_0000000000000001_${"v".repeat(43)}`;
const servers: Server[] = [];
// The clock of the circuit stands still, so that it does not try the api again on a slow machine.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

async function serve(api: () => Promise<Response>) {
  const calls = { made: 0 };
  const fake = (() => {
    calls.made += 1;
    return api();
  }) as unknown as typeof globalThis.fetch;
  const server = createServer({}, fake);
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
  return { calls, ping };
}

describe("the MCP server when the api keeps failing", () => {
  it("leaves it alone after a few calls, and says when to come back", async () => {
    const { calls, ping } = await serve(() => Promise.reject(new TypeError("fetch failed")));
    // Each is tried three times: ten failures in a row come before the last of the twelve.
    const first = await Promise.all([ping(), ping(), ping(), ping()]);
    expect(first.map((answer) => answer.status)).toEqual([503, 503, 503, 503]);
    const made = calls.made;
    expect(made).toBeGreaterThanOrEqual(10);
    expect(made).toBeLessThanOrEqual(12);

    const answer = await ping();
    expect(answer.status).toBe(503);
    expect(answer.headers.get("retry-after")).toBe("5");
    expect(calls.made).toBe(made);
  });

  it("says why the api cannot answer, and when to come back", async () => {
    const { ping } = await serve(async () =>
      Response.json(
        { type: "about:blank", title: "No", status: 503, code: "DATABASE_UNAVAILABLE" },
        { status: 503, headers: { "retry-after": "9" } },
      ),
    );
    const answer = await ping();
    expect([answer.status, answer.headers.get("retry-after")]).toEqual([503, "9"]);
    expect(await answer.json()).toMatchObject({
      status: 503,
      code: "DATABASE_UNAVAILABLE",
      detail: "The API cannot check the token for now. Retry later.",
    });
  });

  it("does not take a token that is refused, or a limit, for an api that fails", async () => {
    const { calls, ping } = await serve(async () =>
      Response.json(
        { type: "about:blank", title: "Too Many Requests", status: 429, code: "RATE_LIMITED" },
        { status: 429, headers: { "retry-after": "30" } },
      ),
    );
    for (let request = 1; request <= 12; request++) {
      const answer = await ping();
      expect([answer.status, answer.headers.get("retry-after")]).toEqual([429, "30"]);
      // Every one was asked: the api answers, whatever it answers.
      expect(calls.made).toBe(request);
    }
  });
});
