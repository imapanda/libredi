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

async function serve(api: (url: string, init?: RequestInit) => Promise<Response>) {
  const calls = { made: 0 };
  const fake = ((input: unknown, init?: RequestInit) => {
    calls.made += 1;
    return api(String(input), init);
  }) as unknown as typeof globalThis.fetch;
  const server = createServer({}, fake);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const send = (message: object, signal?: AbortSignal) =>
    fetch(`http://127.0.0.1:${port}/`, {
      method: "POST",
      ...(signal === undefined ? {} : { signal }),
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...message }),
    });
  const ping = () => send({ method: "ping" });
  return { calls, ping, send };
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

  it("does not take the clients that leave for an api that fails", async () => {
    let held = 0;
    let waits = true;
    const { calls, send } = await serve(async (url, init) => {
      if (url.includes("/auth/me")) {
        return Response.json({ id: "1", name: "assistant", role: "viewer" });
      }
      if (!waits) return Response.json({ items: [] });
      held += 1;
      return new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    });
    const list = (signal?: AbortSignal) =>
      send({ method: "tools/call", params: { name: "list_mappings", arguments: {} } }, signal);
    // More than the failures in a row that open the circuit.
    for (let client = 1; client <= 12; client++) {
      const left = new AbortController();
      const answer = list(left.signal).catch(() => "left");
      await vi.waitFor(() => expect(held).toBe(client), { timeout: 10_000 });
      left.abort();
      expect(await answer).toBe("left");
    }
    waits = false;
    const before = calls.made;
    const next = await list();
    expect([next.status, await next.text()]).toEqual([200, expect.not.stringContaining("Error")]);
    // The check of the token and the list, and none of the twelve made again.
    expect(calls.made - before).toBe(2);
    expect(held).toBe(12);
  });
});
