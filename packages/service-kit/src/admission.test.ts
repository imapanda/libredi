import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { type Admission, type AdmissionOptions, holdPlace, limitRequests } from "./admission.ts";
import { currentContext } from "./context.ts";
import { Registry } from "./metrics.ts";
import { instrumentServer } from "./observe.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Held {
  readonly path: string;
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
}

/** A server whose requests wait for the test to answer them, behind the limits given. */
async function setup(options: Partial<AdmissionOptions<"files" | "console">> = {}) {
  const held: Held[] = [];
  const waiters: { count: number; resolve: () => void }[] = [];
  const registry = new Registry();
  const handlers = {
    handle: (_held: Held): void => {},
  };
  const server = createServer({ connectionsCheckingInterval: 100 }, (incoming, response) => {
    if (incoming.url === "/healthz" || incoming.url === "/free") {
      response.end("ok");
      return;
    }
    const entry = { path: incoming.url ?? "", request: incoming, response };
    held.push(entry);
    handlers.handle(entry);
    for (const waiter of waiters.splice(0)) {
      if (held.length >= waiter.count) waiter.resolve();
      else waiters.push(waiter);
    }
  });
  const admission: Admission = limitRequests(server, {
    classes: {
      files: { atOnce: 4, waiting: 8, maxWaitMs: 10_000 },
      console: { atOnce: 2, waiting: 0, maxWaitMs: 0 },
    },
    classOf: (_method, path) =>
      path.startsWith("/files") ? "files" : path === "/free" ? undefined : "console",
    answerTimeoutMs: 10_000,
    registry,
    ...options,
  });
  instrumentServer(server, { registry });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  /** Resolves once the service was given `count` requests in all. */
  const given = (count: number) =>
    new Promise<void>((resolve) => {
      if (held.length >= count) resolve();
      else waiters.push({ count, resolve });
    });
  const metric = (line: string) =>
    Number(
      registry
        .render()
        .split("\n")
        .find((entry) => entry.startsWith(`${line} `))
        ?.slice(line.length + 1) ?? Number.NaN,
    );
  return { server, admission, held, given, port, metric, handlers };
}

interface Answer {
  readonly status: number;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
}

function call(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): { answer: Promise<Answer>; leave: () => void } {
  const outgoing = request({
    port,
    host: "127.0.0.1",
    path,
    method: options.method ?? "GET",
    headers: options.headers ?? {},
    agent: false,
  });
  const answer = new Promise<Answer>((resolve, reject) => {
    outgoing.once("error", reject);
    outgoing.once("response", (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        body += chunk;
      });
      response.once("end", () =>
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body }),
      );
      response.once("error", reject);
    });
  });
  outgoing.end(options.body);
  return { answer, leave: () => outgoing.destroy() };
}

/** Waits until `condition` holds: for what has no event to wait for. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** A raw connection: what a well-behaved client never sends. */
async function raw(
  port: number,
): Promise<{ socket: Socket; text: () => string; closed: Promise<void> }> {
  const socket = connect(port, "127.0.0.1");
  let text = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    text += chunk;
  });
  socket.on("error", () => {});
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  cleanups.push(() => void socket.destroy());
  return { socket, text: () => text, closed };
}

describe("limitRequests, under a flood", () => {
  it("gives the service as much as it can handle, and refuses the rest without waiting for it", async () => {
    const { held, given, port, metric } = await setup();
    const calls = Array.from({ length: 120 }, () => call(port, "/files").answer);
    await given(4);
    // 108 are answered while nothing that was started has ended.
    const refused: Answer[] = [];
    await new Promise<void>((resolve) => {
      for (const answer of calls) {
        void answer.then((value) => {
          if (value.status === 503 && refused.push(value) === 108) resolve();
        });
      }
    });
    expect(held).toHaveLength(4);
    for (const answer of refused) {
      expect(answer.headers["content-type"]).toBe("application/problem+json; charset=utf-8");
      expect(answer.headers["cache-control"]).toBe("no-store");
      const seconds = Number(answer.headers["retry-after"]);
      expect(seconds).toBeGreaterThanOrEqual(1);
      expect(seconds).toBeLessThanOrEqual(5);
      expect(JSON.parse(answer.body)).toMatchObject({
        type: "about:blank",
        status: 503,
        code: "OVERLOADED",
      });
    }
    // Their clients are not asked to come back all together.
    expect(new Set(refused.map((answer) => answer.headers["retry-after"])).size).toBeGreaterThan(1);
    expect(metric('libredi_http_requests_refused_total{class="files",reason="full"}')).toBe(108);
    expect(metric('libredi_http_places_taken{class="files"}')).toBe(4);
    expect(metric('libredi_http_requests_waiting{class="files"}')).toBe(8);

    // The eight that wait take the places as they are given back, one for one.
    for (let ended = 0; ended < 12; ended++) {
      held[ended]?.response.end("done");
      await given(Math.min(12, 5 + ended));
      expect(held.length).toBe(Math.min(12, 5 + ended));
    }
    const answers = await Promise.all(calls);
    expect(answers.filter((answer) => answer.status === 200)).toHaveLength(12);
    await until(() => metric('libredi_http_places_taken{class="files"}') === 0);
    expect(metric('libredi_http_place_wait_seconds_count{class="files"}')).toBe(8);
  });

  it("keeps answering the probes, the other classes and what has no class", async () => {
    const { held, given, port } = await setup();
    const flood = Array.from({ length: 60 }, () => call(port, "/files"));
    for (const { answer } of flood) answer.catch(() => {});
    await given(4);
    expect((await call(port, "/healthz").answer).status).toBe(200);
    expect((await call(port, "/free").answer).status).toBe(200);
    const screen = call(port, "/messages");
    await given(5);
    held[4]?.response.end("a page of the console");
    expect(await screen.answer).toMatchObject({ status: 200, body: "a page of the console" });
  });

  it("runs a request that waited in its own trace, not in that of the request it follows", async () => {
    const { held, given, port, handlers } = await setup({
      classes: {
        files: { atOnce: 1, waiting: 1, maxWaitMs: 10_000 },
        console: { atOnce: 1, waiting: 0, maxWaitMs: 0 },
      },
    });
    const traces: (string | undefined)[] = [];
    handlers.handle = () => traces.push(currentContext()?.traceId);
    const first = call(port, "/files", {
      headers: { traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01` },
    });
    await given(1);
    const second = call(port, "/files");
    void given(2).then(() => held[1]?.response.end());
    held[0]?.response.end();
    await Promise.all([first.answer, second.answer]);
    expect(traces[0]).toBe("a".repeat(32));
    expect(traces[1]).toMatch(/^[0-9a-f]{32}$/);
    expect(traces[1]).not.toBe(traces[0]);
  });
});

describe("limitRequests, and clients that leave or are slow", () => {
  const one = {
    classes: {
      files: { atOnce: 1, waiting: 4, maxWaitMs: 10_000 },
      console: { atOnce: 1, waiting: 0, maxWaitMs: 0 },
    },
  };

  it("never starts the request of a client that left while it waited", async () => {
    const { held, given, port, metric } = await setup(one);
    const first = call(port, "/files/first");
    await given(1);
    const gone = call(port, "/files/gone");
    gone.answer.catch(() => {});
    await until(() => metric('libredi_http_requests_waiting{class="files"}') === 1);
    const last = call(port, "/files/last");
    await until(() => metric('libredi_http_requests_waiting{class="files"}') === 2);
    gone.leave();
    await until(() => metric('libredi_http_requests_waiting{class="files"}') === 1);
    held[0]?.response.end();
    await given(2);
    held[1]?.response.end();
    expect((await first.answer).status).toBe(200);
    expect((await last.answer).status).toBe(200);
    expect(held.map((entry) => entry.path)).toEqual(["/files/first", "/files/last"]);
  });

  it("keeps the place of work that goes on after its client left, until that work ends", async () => {
    const { given, port, metric, handlers } = await setup(one);
    let end: () => void = () => {};
    const work = new Promise<void>((resolve) => {
      end = resolve;
    });
    handlers.handle = (entry) => void holdPlace(entry.request, work);
    const impatient = call(port, "/files/impatient");
    impatient.answer.catch(() => {});
    await given(1);
    impatient.leave();
    // Another client of the class waits: the query of the first one still runs.
    const second = call(port, "/files/second");
    second.answer.catch(() => {});
    await until(() => metric('libredi_http_requests_waiting{class="files"}') === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(metric('libredi_http_places_taken{class="files"}')).toBe(1);
    expect(metric('libredi_http_requests_waiting{class="files"}')).toBe(1);
    end();
    await given(2);
  });

  it("cuts an answer that is not over in time, and gives its place back", async () => {
    const { held, given, port, metric } = await setup({ ...one, answerTimeoutMs: 300 });
    const slow = await raw(port);
    slow.socket.pause();
    slow.socket.write("GET /files/large HTTP/1.1\r\nhost: x\r\n\r\n");
    await given(1);
    // More than the sockets of the two ends hold: the rest waits for a client that reads nothing.
    held[0]?.response.end(Buffer.alloc(32 * 1024 * 1024));
    const next = call(port, "/files/next");
    await given(2);
    expect(metric('libredi_http_answers_cut_total{class="files"}')).toBe(1);
    held[1]?.response.end("next");
    expect((await next.answer).body).toBe("next");
  });

  it("gives back the place of a handler that never ends, though its answer was sent", async () => {
    const { given, port, handlers } = await setup({ ...one, answerTimeoutMs: 200 });
    handlers.handle = (entry) => {
      void holdPlace(entry.request, new Promise(() => {}));
      entry.response.end("sent");
    };
    expect((await call(port, "/files").answer).status).toBe(200);
    expect((await call(port, "/files").answer).status).toBe(200);
    await given(2);
  });

  it("answers a refused client that is still sending its file, then stops reading it", async () => {
    const { held, given, port } = await setup({
      classes: {
        files: { atOnce: 1, waiting: 0, maxWaitMs: 0 },
        console: { atOnce: 1, waiting: 0, maxWaitMs: 0 },
      },
    });
    const first = call(port, "/files");
    await given(1);
    const sender = await raw(port);
    sender.socket.write(
      "POST /files HTTP/1.1\r\nhost: x\r\nx-request-id: file-7\r\ncontent-length: 50000000\r\n\r\n",
    );
    const trickle = setInterval(() => sender.socket.write("some of the file "), 20);
    await sender.closed;
    clearInterval(trickle);
    expect(sender.text()).toMatch(/^HTTP\/1\.1 503 Service Unavailable\r\n/);
    expect(sender.text()).toContain("x-request-id: file-7");
    expect(JSON.parse(sender.text().split("\r\n\r\n")[1] ?? "")).toMatchObject({
      code: "OVERLOADED",
      requestId: "file-7",
    });
    expect(held).toHaveLength(1);
    held[0]?.response.end();
    await first.answer;
  });
});

describe("limitRequests, as the service shuts down", () => {
  it("refuses what waits and what comes, and lets what was started end", async () => {
    const { admission, held, given, port, metric } = await setup();
    const started = Array.from({ length: 4 }, () => call(port, "/files").answer);
    await given(4);
    const waiting = call(port, "/files").answer;
    await until(() => metric('libredi_http_requests_waiting{class="files"}') === 1);
    admission.close();
    for (const answer of [await waiting, await call(port, "/files").answer]) {
      expect(answer.status).toBe(503);
      expect(answer.headers["connection"]).toBe("close");
      expect(JSON.parse(answer.body)).toMatchObject({ code: "SHUTTING_DOWN" });
    }
    for (const entry of held) entry.response.end("done");
    for (const answer of await Promise.all(started)) expect(answer.status).toBe(200);
  });
});
