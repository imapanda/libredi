import { once } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
  AT_ONCE,
  AT_ONCE_PER_TOKEN,
  addressKey,
  bound,
  clientAddress,
  createMcpHttpServer,
  KNOWN_CHECKS_AT_ONCE,
  MAX_ENTRIES,
  type McpHttpOptions,
  REFUSALS_PER_MINUTE,
  REFUSED_TOKEN_MS,
  relay,
} from "./http.ts";

const GOOD = `libredi_0000000000000001_${"v".repeat(43)}`;
const bad = (n: number) => `libredi_${String(n).padStart(16, "0")}_${"x".repeat(43)}`;

/** A fake api that answers /auth/me for GOOD only, and keeps who asked, from which address. */
function fakeApi(answer?: (token: string) => Response | undefined) {
  const calls: { path: string; token: string; forwarded: string | null }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const token = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    calls.push({
      path: new URL(String(input)).pathname,
      token,
      forwarded: headers.get("x-forwarded-for"),
    });
    const special = answer?.(token);
    if (special !== undefined) return special;
    return token === GOOD
      ? Response.json({ id: "1", name: "assistant", role: "viewer" })
      : Response.json({ type: "about:blank", title: "Unauthorized", status: 401 }, { status: 401 });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

async function serve(
  fetch: typeof globalThis.fetch,
  clock?: () => number,
  more: Partial<McpHttpOptions> = {},
) {
  const server: Server = createMcpHttpServer({
    service: "mcp",
    apiUrl: "http://api",
    fetch,
    ...(clock === undefined ? {} : { now: clock }),
    ...more,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (token: string, from?: string) =>
    globalThis.fetch(`${base}/`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(from === undefined ? {} : { "x-forwarded-for": from }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return { base, post, close, server };
}

const request = (remoteAddress: string, forwarded?: string) =>
  ({
    socket: { remoteAddress },
    headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded },
  }) as unknown as IncomingMessage;

describe("the address of a client", () => {
  it("is the one the proxy gives, from the private network, and the peer's otherwise", () => {
    expect(clientAddress(request("172.20.0.5", "203.0.113.7"))).toBe("203.0.113.7");
    expect(clientAddress(request("::ffff:10.0.0.2", "198.51.100.1, 203.0.113.7"))).toBe(
      "203.0.113.7",
    );
    expect(clientAddress(request("::1", "2001:db8::5"))).toBe("2001:db8::5");
    // A peer outside the private networks: what it writes is not believed.
    expect(clientAddress(request("203.0.113.9", "10.0.0.1"))).toBe("203.0.113.9");
    // No header, or one that is no address: the peer.
    expect(clientAddress(request("172.20.0.5"))).toBe("172.20.0.5");
    expect(clientAddress(request("172.20.0.5", "nonsense"))).toBe("172.20.0.5");
  });

  it("is the one a named forwarder gives, and any other peer's own (LIBREDI_TRUSTED_FORWARDERS)", () => {
    const proxyOnly = (address: string) => address === "172.20.0.5";
    expect(clientAddress(request("172.20.0.5", "203.0.113.7"), proxyOnly)).toBe("203.0.113.7");
    // Another service of the same private network cannot choose the address it is counted by.
    expect(clientAddress(request("172.20.0.9", "203.0.113.7"), proxyOnly)).toBe("172.20.0.9");
  });

  it("is counted whole for IPv4, and by its /56 for IPv6, as the proxy counts it", () => {
    expect(addressKey("203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("2001:db8:aa:bb12::5")).toBe("2001:db8:aa:bb00::/56");
    expect(addressKey("2001:db8:aa:bbff:1:2:3:4")).toBe("2001:db8:aa:bb00::/56");
    expect(addressKey("2001:db8::5")).toBe("2001:db8:0:0::/56");
    expect(addressKey("::1")).toBe("0:0:0:0::/56");
    expect(addressKey("64:ff9b::192.0.2.1")).toBe("64:ff9b:0:0::/56");
    expect(addressKey("fe80::1%eth0")).toBe("fe80:0:0:0::/56");
  });
});

describe("the tables of refusals", () => {
  it("forget what has expired first, then their oldest entries, and stay bounded", () => {
    const table = new Map<string, number>();
    for (let n = 0; n < MAX_ENTRIES; n++) table.set(`a${n}`, n % 2 === 0 ? 0 : 1);
    bound(table, (value) => value === 0);
    expect(table.size).toBe(MAX_ENTRIES / 2);
    expect(table.has("a1")).toBe(true);

    table.clear();
    for (let n = 0; n < MAX_ENTRIES; n++) table.set(`b${n}`, 1);
    bound(table, () => false);
    expect(table.size).toBeLessThan(MAX_ENTRIES * 0.9);
    expect(table.has("b0")).toBe(false);
    expect(table.has(`b${MAX_ENTRIES - 1}`)).toBe(true);
  });
});

describe("clients that send tokens the api refuses", () => {
  it("tell the api the address of each client, on the check and on every tool call", async () => {
    const api = fakeApi();
    const { base, post, close } = await serve(api.fetch);
    try {
      expect((await post(GOOD, "203.0.113.7")).status).toBe(200);
      expect((await post(GOOD)).status).toBe(200);
      expect(api.calls.map((call) => call.forwarded)).toEqual(["203.0.113.7", "127.0.0.1"]);

      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/`), {
          requestInit: {
            headers: { authorization: `Bearer ${GOOD}`, "x-forwarded-for": "198.51.100.4" },
          },
        }),
      );
      await client.callTool({ name: "list_partners", arguments: { environment: "test" } });
      await client.close();
      const tool = api.calls.filter((call) => call.path !== "/auth/me");
      expect(tool.length).toBeGreaterThan(0);
      expect(tool.every((call) => call.forwarded === "198.51.100.4")).toBe(true);
    } finally {
      await close();
    }
  });

  it("do not ask the api again about a token it refused a moment ago", async () => {
    let clock = 1_000_000;
    const api = fakeApi();
    const { post, close } = await serve(api.fetch, () => clock);
    try {
      expect((await post(bad(1), "203.0.113.7")).status).toBe(401);
      clock += REFUSED_TOKEN_MS - 10_000;
      // A retry from memory does not make the token's time longer.
      expect((await post(bad(1), "203.0.113.7")).status).toBe(401);
      expect(api.calls.filter((call) => call.token === bad(1))).toHaveLength(1);
      clock += 10_000;
      expect((await post(bad(1), "203.0.113.7")).status).toBe(401);
      expect(api.calls.filter((call) => call.token === bad(1))).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it("get 429 from their address once they sent too many, and no other client does", async () => {
    let clock = 1_000_000;
    const api = fakeApi();
    const { post, close } = await serve(api.fetch, () => clock);
    try {
      for (let n = 1; n <= REFUSALS_PER_MINUTE; n++) {
        expect((await post(bad(n), "203.0.113.7")).status).toBe(401);
      }
      const asked = api.calls.length;
      const limited = await post(bad(999), "203.0.113.7");
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
      // Even with a good token: the address is limited, and the api was not asked.
      expect((await post(GOOD, "203.0.113.7")).status).toBe(429);
      expect(api.calls).toHaveLength(asked);
      // Another client is not affected, and the address is let through after its minute.
      expect((await post(GOOD, "198.51.100.1")).status).toBe(200);
      clock += 60_000;
      expect((await post(GOOD, "203.0.113.7")).status).toBe(200);
    } finally {
      await close();
    }
  });

  it("are not limited for retrying one refused token: only the api's refusals count", async () => {
    const api = fakeApi();
    const { post, close } = await serve(api.fetch);
    try {
      for (let n = 0; n < 3 * REFUSALS_PER_MINUTE; n++) {
        expect((await post(bad(1), "203.0.113.7")).status).toBe(401);
      }
      expect(api.calls).toHaveLength(1);
      expect((await post(GOOD, "203.0.113.7")).status).toBe(200);
    } finally {
      await close();
    }
  });

  it("are counted by the /56 of an IPv6 address", async () => {
    const api = fakeApi();
    const { post, close } = await serve(api.fetch);
    try {
      for (let n = 1; n <= REFUSALS_PER_MINUTE; n++) {
        expect((await post(bad(n), `2001:db8:aa:bb00::${n.toString(16)}`)).status).toBe(401);
      }
      expect((await post(GOOD, "2001:db8:aa:bbff::1")).status).toBe(429);
      expect((await post(GOOD, "2001:db8:aa:cc00::1")).status).toBe(200);
    } finally {
      await close();
    }
  });

  it("get 503 when the api cannot be reached, and the token is not held against them", async () => {
    let down = true;
    const api = fakeApi();
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (down) throw new TypeError("fetch failed");
      return api.fetch(input, init);
    }) as typeof globalThis.fetch;
    const { post, close } = await serve(fetch);
    try {
      expect((await post(GOOD, "203.0.113.7")).status).toBe(503);
      down = false;
      expect((await post(GOOD, "203.0.113.7")).status).toBe(200);
    } finally {
      await close();
    }
  });

  it("pass on the api's 429 with its Retry-After, rather than say the api is down", async () => {
    const api = fakeApi(() =>
      Response.json(
        { type: "about:blank", title: "Too Many Requests", status: 429 },
        { status: 429, headers: { "retry-after": "17" } },
      ),
    );
    const { post, close } = await serve(api.fetch);
    try {
      const limited = await post(GOOD, "203.0.113.7");
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBe("17");
    } finally {
      await close();
    }
  });
});

describe("a burst of tokens from one address", () => {
  it("checks a few at a time: a burst sent at once cannot all reach the api", async () => {
    // The api takes 50 ms to refuse: the whole burst arrives before the first refusal.
    const base = fakeApi();
    const slow = (async (input: string | URL | Request, init?: RequestInit) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return base.fetch(input, init);
    }) as typeof globalThis.fetch;
    const { post, close } = await serve(slow);
    try {
      const statuses = await Promise.all(
        Array.from({ length: 3 * REFUSALS_PER_MINUTE }, (_, n) => post(bad(n + 1), "203.0.113.7")),
      );
      expect(base.calls.length).toBeLessThanOrEqual(REFUSALS_PER_MINUTE);
      const counts = statuses.reduce<Record<number, number>>((all, answer) => {
        all[answer.status] = (all[answer.status] ?? 0) + 1;
        return all;
      }, {});
      expect(counts).toEqual({ 401: REFUSALS_PER_MINUTE, 429: 2 * REFUSALS_PER_MINUTE });
    } finally {
      await close();
    }
  });

  it("lets a token the api accepted lately through an address limited for the tokens of others", async () => {
    const OTHER = `libredi_0000000000000002_${"w".repeat(43)}`;
    const api = fakeApi((token) =>
      token === OTHER ? Response.json({ id: "2", name: "colleague", role: "viewer" }) : undefined,
    );
    const { post, close } = await serve(api.fetch);
    try {
      // A user of the office, then someone of the same office with made-up tokens.
      expect((await post(GOOD, "203.0.113.7")).status).toBe(200);
      for (let n = 1; n <= REFUSALS_PER_MINUTE; n++) {
        expect((await post(bad(n), "203.0.113.7")).status).toBe(401);
      }
      // The user goes on; a valid token the server has not seen yet waits for the minute.
      expect((await post(GOOD, "203.0.113.7")).status).toBe(200);
      expect((await post(OTHER, "203.0.113.7")).status).toBe(429);
      // Known, the token is still checked by the api on every request.
      expect(api.calls.filter((call) => call.token === GOOD)).toHaveLength(2);
    } finally {
      await close();
    }
  });
});

describe("a client that leaves during its answer", () => {
  it("stops the work done for it, and the server goes on", async () => {
    const api = fakeApi();
    const slow = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes("/auth/me")) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return api.fetch(input, init);
    }) as typeof globalThis.fetch;
    const { base, post, close } = await serve(slow);
    try {
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/`), {
          requestInit: { headers: { authorization: `Bearer ${GOOD}` } },
        }),
      );
      const leaving = new AbortController();
      setTimeout(() => leaving.abort(), 100);
      await expect(
        client.callTool(
          { name: "list_partners", arguments: { environment: "test" } },
          { signal: leaving.signal },
        ),
      ).rejects.toThrow();
      await client.close().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect((await post(GOOD, "198.51.100.4")).status).toBe(200);
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
    } finally {
      await close();
    }
  });
});

describe("requests at once", () => {
  /** A call of a tool, as a client sends it; the answer comes once the api has answered. */
  const calling = (base: string, token: string, signal?: AbortSignal) =>
    fetch(`${base}/`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        // Each token from an address of its own.
        "x-forwarded-for": `203.0.113.${Number.parseInt(token.slice(8, 24), 10)}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_mappings", arguments: {} },
      }),
      ...(signal === undefined ? {} : { signal }),
    });
  const tokenOf = (n: number) => `libredi_${String(n).padStart(16, "0")}_${"v".repeat(43)}`;

  /** An api that keeps the calls of the tools waiting until they are let go. */
  function waiting() {
    const held: { release: () => void; signal: AbortSignal | null | undefined }[] = [];
    const api = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/auth/me")) {
        return Response.json({ id: "1", name: "assistant", role: "viewer" });
      }
      await new Promise<void>((release, reject) => {
        held.push({ release, signal: init?.signal });
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
      return Response.json({ items: [] });
    }) as typeof globalThis.fetch;
    /** Waits for what must come; a test that waits for what never does fails, and goes on. */
    const see = async (come: () => boolean, what: string) => {
      const deadline = Date.now() + 10_000;
      while (!come()) {
        if (Date.now() > deadline) throw new Error(`never seen: ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const until = (count: number) => see(() => held.length >= count, `${count} calls`);
    return { api, held, until, see };
  }

  it("are bounded for a token, and the others go on", async () => {
    const { api, held, until } = waiting();
    const { base, close } = await serve(api);
    try {
      const running = Array.from({ length: AT_ONCE_PER_TOKEN }, () => calling(base, tokenOf(1)));
      await until(AT_ONCE_PER_TOKEN);
      const more = await calling(base, tokenOf(1));
      expect(more.status).toBe(429);
      expect(more.headers.get("retry-after")).toBe("1");
      const other = calling(base, tokenOf(2));
      await until(AT_ONCE_PER_TOKEN + 1);
      for (const { release } of held) release();
      for (const answer of await Promise.all([...running, other])) expect(answer.status).toBe(200);
      // Their places are free again.
      const next = calling(base, tokenOf(1));
      await until(AT_ONCE_PER_TOKEN + 2);
      held.at(-1)?.release();
      expect((await next).status).toBe(200);
    } finally {
      await close();
    }
  });

  it("are bounded for the replica, which says when to come back", async () => {
    const { api, held, until } = waiting();
    const { base, close } = await serve(api);
    try {
      const running = Array.from({ length: AT_ONCE }, (_, n) =>
        calling(base, tokenOf(1 + Math.floor(n / AT_ONCE_PER_TOKEN))),
      );
      await until(AT_ONCE);
      const more = await calling(base, tokenOf(99));
      expect(more.status).toBe(503);
      expect(more.headers.get("retry-after")).toBe("1");
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
      for (const { release } of held) release();
      await Promise.all(running);
    } finally {
      await close();
    }
  });

  it("stop what they asked of the api when their client leaves, and free their place", async () => {
    const { api, held, until, see } = waiting();
    const errors: unknown[] = [];
    const { base, close } = await serve(api, undefined, { onError: (error) => errors.push(error) });
    try {
      for (let round = 0; round < 3; round++) {
        const leaving = new AbortController();
        const calls = Array.from({ length: AT_ONCE_PER_TOKEN }, () =>
          calling(base, tokenOf(1), leaving.signal).catch(() => "left"),
        );
        await until((round + 1) * AT_ONCE_PER_TOKEN);
        leaving.abort();
        expect(await Promise.all(calls)).toEqual(calls.map(() => "left"));
        await see(() => held.every(({ signal }) => signal?.aborted === true), "calls stopped");
      }
      const next = calling(base, tokenOf(1));
      await until(3 * AT_ONCE_PER_TOKEN + 1);
      held.at(-1)?.release();
      expect((await next).status).toBe(200);
      // A client that leaves is no failure of the server.
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  });
});

describe("a client that is slow on purpose", () => {
  const open = (base: string) =>
    new Promise<Socket>((resolve) => {
      const socket = connect(Number(new URL(base).port), "127.0.0.1", () => resolve(socket));
      socket.on("error", () => {});
    });
  const head = (length: number) =>
    [
      "POST / HTTP/1.1",
      "host: mcp",
      `authorization: Bearer ${GOOD}`,
      "content-type: application/json",
      "accept: application/json, text/event-stream",
      `content-length: ${length}`,
      "",
      "",
    ].join("\r\n");
  const gone = (socket: Socket) =>
    new Promise<void>((resolve, reject) => {
      const never = setTimeout(() => reject(new Error("still connected")), 10_000);
      socket.once("close", () => {
        clearTimeout(never);
        resolve();
      });
    });

  it("does not keep a place by sending its body a byte at a time", async () => {
    const errors: unknown[] = [];
    const { base, post, close } = await serve(fakeApi().fetch, undefined, {
      bodyMs: 200,
      onError: (error) => errors.push(error),
    });
    try {
      const sockets = await Promise.all(
        Array.from({ length: AT_ONCE_PER_TOKEN }, () => open(base)),
      );
      const said = Promise.all(sockets.map((socket) => once(socket, "data")));
      const closed = Promise.all(sockets.map(gone));
      for (const socket of sockets) socket.write(`${head(1_000_000)}{`);
      for (const [answer] of await said) expect(String(answer)).toMatch(/^HTTP\/1\.1 408 /);
      await closed;
      expect((await post(GOOD)).status).toBe(200);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  });

  it("does not keep a place by leaving its answer on the way", async () => {
    const errors: unknown[] = [];
    const { base, post, close, server } = await serve(fakeApi().fetch, undefined, {
      answerMs: 200,
      onError: (error) => errors.push(error),
    });
    // As a connection whose client reads nothing once the system keeps no more for it.
    let full = true;
    server.prependListener("request", (_request, response) => {
      if (full) response.write = () => false;
    });
    try {
      const sockets = await Promise.all(
        Array.from({ length: AT_ONCE_PER_TOKEN }, () => open(base)),
      );
      const closed = Promise.all(sockets.map(gone));
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      for (const socket of sockets) {
        socket.resume();
        socket.write(`${head(Buffer.byteLength(body))}${body}`);
      }
      await closed;
      full = false;
      expect((await post(GOOD)).status).toBe(200);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  });

  it("is not taken for slow while the tool runs", async () => {
    const slow = fakeApi().fetch;
    const api = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes("/auth/me")) await new Promise((done) => setTimeout(done, 600));
      return slow(input, init);
    }) as typeof globalThis.fetch;
    const { base, close } = await serve(api, undefined, { answerMs: 200 });
    try {
      const answer = await globalThis.fetch(`${base}/`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${GOOD}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_mappings", arguments: {} },
        }),
      });
      expect(answer.status).toBe(200);
      expect(await answer.text()).toContain('"result"');
    } finally {
      await close();
    }
  });

  it("is cut at the end of its time, whatever there is left to read", async () => {
    // More than the system keeps for a connection: an answer without an end.
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(64 * 1024)),
    });
    let relayed: Promise<unknown> | undefined;
    const server = createServer((_request, response) => {
      relayed = Promise.all([
        relay(endless, response, 200).then(
          () => "ended",
          (error: { code?: string }) => error.code,
        ),
        once(response, "close"),
      ]);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const socket = await open(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    try {
      socket.pause();
      socket.write("GET / HTTP/1.1\r\nhost: mcp\r\n\r\n");
      await once(server, "request");
      // Cut, in one of the two ways the server takes for a client that left: not a fault of its own.
      const [how] = (await relayed) as [string, unknown[]];
      expect(["ABORT_ERR", "ERR_STREAM_PREMATURE_CLOSE"]).toContain(how);
    } finally {
      socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("tokens the server can tell apart before asking the api", () => {
  it("refuses what has not the form of a token, without asking the api or counting it", async () => {
    const api = fakeApi();
    const { post, close } = await serve(api.fetch);
    try {
      for (let n = 0; n < 3 * REFUSALS_PER_MINUTE; n++) {
        expect((await post(`not-a-token-${n}`, "203.0.113.7")).status).toBe(401);
      }
      expect(api.calls).toHaveLength(0);
      // The address is not limited by them: an unknown, real token is still checked.
      expect((await post(GOOD, "203.0.113.7")).status).toBe(200);
    } finally {
      await close();
    }
  });

  it("bounds the checks of a known token at once too: it may have been revoked since", async () => {
    let revoked = false;
    const api = fakeApi((token) =>
      token === GOOD && revoked
        ? Response.json(
            { type: "about:blank", title: "Unauthorized", status: 401 },
            { status: 401 },
          )
        : undefined,
    );
    // The api answers once those over the limit have their answer, not after a time: on a busy
    // machine they would come when it has refused the token already, and get a 401 from memory.
    const over = 20;
    let answerAll = () => {};
    const answered = new Promise<void>((resolve) => {
      answerAll = resolve;
    });
    let asked = 0;
    const held = (async (input: string | URL | Request, init?: RequestInit) => {
      if (revoked) {
        // More than the limit: no answer is to come first, and the expectations below say it.
        asked += 1;
        if (asked > KNOWN_CHECKS_AT_ONCE) answerAll();
        await answered;
      }
      return api.fetch(input, init);
    }) as typeof globalThis.fetch;
    const { post, close } = await serve(held);
    try {
      expect((await post(GOOD, "203.0.113.7")).status).toBe(200);
      revoked = true;
      let answers = 0;
      const burst = await Promise.all(
        Array.from({ length: KNOWN_CHECKS_AT_ONCE + over }, async () => {
          const answer = await post(GOOD, "203.0.113.7");
          answers += 1;
          if (answers === over) answerAll();
          return answer.status;
        }),
      );
      // KNOWN_CHECKS_AT_ONCE of them reach the api, and the others are refused at once.
      expect(asked).toBe(KNOWN_CHECKS_AT_ONCE);
      expect(burst.filter((status) => status === 429)).toHaveLength(over);
      expect(burst.filter((status) => status === 401)).toHaveLength(KNOWN_CHECKS_AT_ONCE);
    } finally {
      await close();
    }
  });
});
