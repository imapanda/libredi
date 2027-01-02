import { Agent, createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Admission,
  type AdmissionOptions,
  holdPlace,
  limitRequests,
  pathOf,
  retakePlace,
  yieldPlace,
} from "./admission.ts";
import { currentContext } from "./context.ts";
import { Registry } from "./metrics.ts";
import { instrumentServer } from "./observe.ts";

// On real sockets, some of them by the hundred: a busy machine takes its time.
vi.setConfig({ testTimeout: 30_000 });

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
      files: { atOnce: 4, waiting: 8, maxWaitMs: 10_000, untilRead: true },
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
      files: { atOnce: 1, waiting: 4, maxWaitMs: 10_000, untilRead: true },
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
    expect(metric('libredi_http_clients_cut_total{reason="late"}')).toBe(1);
    held[1]?.response.end("next");
    expect((await next.answer).body).toBe("next");
  });

  it("cuts the one that has been reading the longest when others are refused for its place", async () => {
    const { held, given, port, metric } = await setup({
      classes: {
        files: { atOnce: 1, waiting: 1, maxWaitMs: 10_000, untilRead: true },
        console: { atOnce: 1, waiting: 0, maxWaitMs: 0 },
      },
      readingGraceMs: 200,
    });
    const slow = await raw(port);
    slow.socket.pause();
    slow.socket.write("GET /files/large HTTP/1.1\r\nhost: x\r\n\r\n");
    await given(1);
    held[0]?.response.end(Buffer.alloc(32 * 1024 * 1024));
    const next = call(port, "/files/next");
    await until(() => metric('libredi_http_requests_waiting{class="files"}') === 1);
    // Within its grace, it keeps the place.
    expect((await call(port, "/files/refused").answer).status).toBe(503);
    expect(held).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect((await call(port, "/files/refused").answer).status).toBe(503);
    await given(2);
    expect(metric('libredi_http_clients_cut_total{reason="reading"}')).toBe(1);
    held[1]?.response.end("next");
    expect((await next.answer).body).toBe("next");
  });

  it("holds no place for a client that reads slowly an answer that is over", async () => {
    const { held, given, port } = await setup(one);
    const slow = await raw(port);
    slow.socket.pause();
    slow.socket.write("GET /console/large HTTP/1.1\r\nhost: x\r\n\r\n");
    await given(1);
    held[0]?.response.end(Buffer.alloc(32 * 1024 * 1024));
    const next = call(port, "/console/next");
    await given(2);
    held[1]?.response.end("next");
    expect((await next.answer).body).toBe("next");
  });

  it("gives its place back while a client sends its body, and another to go on with the work", async () => {
    const { given, port, metric, handlers } = await setup(one);
    const steps: string[] = [];
    handlers.handle = ({ path, request: incoming, response }) => {
      if (path !== "/files/body") return;
      const work = async () => {
        yieldPlace(incoming);
        let size = 0;
        for await (const chunk of incoming) size += (chunk as Buffer).length;
        steps.push(`read ${size}`);
        steps.push(`goes on: ${await retakePlace(incoming)}`);
        response.end("stored");
      };
      void holdPlace(incoming, work());
    };
    const sender = await raw(port);
    sender.socket.write("POST /files/body HTTP/1.1\r\nhost: x\r\ncontent-length: 10\r\n\r\n01234");
    await given(1);
    expect(metric('libredi_http_places_taken{class="files"}')).toBe(0);
    expect(metric("libredi_http_clients_at_their_pace")).toBe(1);
    sender.socket.write("56789");
    await until(() => sender.text().includes("stored"));
    expect(steps).toEqual(["read 10", "goes on: undefined"]);
    await until(() => metric('libredi_http_places_taken{class="files"}') === 0);
    expect(metric("libredi_http_clients_at_their_pace")).toBe(0);
  });

  it("takes a place again each time it gave one back, and works without one at no time", async () => {
    const { given, port, metric, handlers, held } = await setup(one);
    let working = 0;
    let most = 0;
    const cycles = async (incoming: IncomingMessage) => {
      for (let cycle = 0; cycle < 3; cycle++) {
        yieldPlace(incoming);
        expect(await retakePlace(incoming)).toBeUndefined();
        working += 1;
        most = Math.max(most, working);
        await new Promise((resolve) => setTimeout(resolve, 5));
        working -= 1;
      }
    };
    handlers.handle = ({ request: incoming, response }) => {
      void holdPlace(
        incoming,
        cycles(incoming).then(() => response.end("done")),
      );
    };
    const calls = [1, 2, 3, 4].map(() => call(port, "/files").answer);
    await given(4);
    for (const answer of await Promise.all(calls)) expect(answer.body).toBe("done");
    expect(held).toHaveLength(4);
    expect(most).toBe(1);
    await until(() => metric('libredi_http_places_taken{class="files"}') === 0);
  });

  it("says when the work cannot go on: refused, or its client gone", async () => {
    const { given, port, handlers, admission } = await setup(one);
    const ends: unknown[] = [];
    handlers.handle = ({ path, request: incoming, response }) => {
      if (path === "/files/holds") return;
      yieldPlace(incoming);
      incoming.once("data", async () => {
        ends.push(await retakePlace(incoming));
        response.end("over");
      });
    };
    const post = `POST /files/body HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n`;
    const gone = await raw(port);
    gone.socket.write(post);
    await given(1);
    const stays = await raw(port);
    stays.socket.write(post);
    await given(2);
    const holder = call(port, "/files/holds");
    holder.answer.catch(() => {});
    await given(3);
    gone.socket.write("0");
    stays.socket.write("0");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ends).toEqual([]);
    gone.socket.destroy();
    await until(() => ends.length === 1);
    // The service shuts down: what was started waits for its place all the same, and has it.
    admission.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ends).toEqual(["left"]);
    holder.leave();
    await until(() => ends.length === 2);
    expect(ends).toEqual(["left", undefined]);
  });

  it("takes one place again however many times it is asked to, and none for a client that left", async () => {
    const { given, port, metric, handlers } = await setup(one);
    const ends: unknown[] = [];
    handlers.handle = ({ path, request: incoming }) => {
      if (path === "/files/holds") return;
      yieldPlace(incoming);
      incoming.once("data", async () => {
        ends.push(...(await Promise.all([retakePlace(incoming), retakePlace(incoming)])));
      });
    };
    const gone = await raw(port);
    gone.socket.write("POST /files/body HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n");
    await given(1);
    const holder = call(port, "/files/holds");
    holder.answer.catch(() => {});
    await given(2);
    gone.socket.write("0");
    await until(() => metric('libredi_http_requests_waiting{class="files"}') === 1);
    gone.socket.destroy();
    await until(() => ends.length === 2);
    expect(ends).toEqual(["left", "left"]);
    holder.leave();
    await until(() => metric('libredi_http_places_taken{class="files"}') === 0);
  });

  it("cuts the slowest client past their number, never one that goes on, nor one of the last second", async () => {
    const { given, port, metric, handlers } = await setup({ ...one, slowClients: 2 });
    handlers.handle = (entry) => {
      yieldPlace(entry.request);
      entry.request.resume();
    };
    const send = async (count: number) => {
      const sender = await raw(port);
      sender.socket.write("POST /files HTTP/1.1\r\nhost: x\r\ncontent-length: 1000000\r\n\r\n");
      await given(count);
      return sender;
    };
    // The first is on a slow line, and goes on; the others send nothing more.
    const goesOn = await send(1);
    const feed = setInterval(() => goesOn.socket.write("x".repeat(1_000)), 20);
    cleanups.push(() => clearInterval(feed));
    const stalls = [await send(2), await send(3)];
    // Three at once, one more than may: all began less than a second ago.
    expect(metric("libredi_http_clients_at_their_pace")).toBe(3);
    expect(metric('libredi_http_clients_cut_total{reason="slow"}')).toBeNaN();
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    const last = await send(4);
    await Promise.race(stalls.map((sender) => sender.closed));
    expect(metric('libredi_http_clients_cut_total{reason="slow"}')).toBe(1);
    expect(goesOn.socket.destroyed).toBe(false);
    expect(last.socket.destroyed).toBe(false);
  });

  it("gives the place back of requests that wait for the service, whose clients are not slow", async () => {
    const { given, port, metric, handlers, held } = await setup({ ...one, slowClients: 2 });
    let turn: () => void = () => {};
    const comes = new Promise<void>((resolve) => {
      turn = resolve;
    });
    handlers.handle = ({ path, request: incoming, response }) => {
      if (path !== "/files/waits") return;
      const work = async () => {
        yieldPlace(incoming, "service");
        await comes;
        if ((await retakePlace(incoming)) === undefined) response.end("its turn");
      };
      void holdPlace(incoming, work());
    };
    const waiting: Promise<Answer>[] = [];
    for (let count = 1; count <= 5; count++) {
      waiting.push(call(port, "/files/waits").answer);
      await given(count);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    // More than the slow clients there may be, for longer than one may take: nobody is cut off, and
    // the only place is for a request that has something to do.
    const other = call(port, "/files/other").answer;
    await given(6);
    held[5]?.response.end("done");
    expect((await other).body).toBe("done");
    expect(metric("libredi_http_clients_at_their_pace")).toBe(0);
    turn();
    const answers = await Promise.all(waiting);
    expect(answers.map(({ body }) => body)).toEqual(Array(5).fill("its turn"));
    expect(metric('libredi_http_clients_cut_total{reason="slow"}')).toBeNaN();
  });

  it("keeps no place for a wait that begins once the client has left, and starts nothing after it", async () => {
    const { given, port, metric, handlers } = await setup(one);
    let outcome: unknown;
    handlers.handle = ({ path, request: incoming, response }) => {
      if (path !== "/files/leaves") return;
      const work = async () => {
        await new Promise<void>((resolve) => response.once("close", () => resolve()));
        yieldPlace(incoming, "service");
        expect(metric('libredi_http_places_taken{class="files"}')).toBe(0);
        outcome = await retakePlace(incoming);
      };
      void holdPlace(incoming, work());
    };
    const leaves = call(port, "/files/leaves");
    leaves.answer.catch(() => {});
    await given(1);
    leaves.leave();
    await until(() => outcome !== undefined);
    expect(outcome).toBe("left");
    expect(metric('libredi_http_places_taken{class="files"}')).toBe(0);
  });

  it("no longer counts a client that left, though its request is answered afterwards", async () => {
    const { given, port, metric, handlers } = await setup({ slowClients: 2 });
    let answered = 0;
    handlers.handle = ({ request: incoming, response }) => {
      yieldPlace(incoming);
      incoming.resume();
      // As a framework that answers 400 to a body cut in its middle.
      response.once("close", () => {
        response.statusCode = 400;
        response.end("cut");
        setImmediate(() => answered++);
      });
    };
    for (let client = 1; client <= 6; client++) {
      const sender = await raw(port);
      sender.socket.write("POST /orders HTTP/1.1\r\nhost: x\r\ncontent-length: 1000\r\n\r\nx");
      await given(client);
      sender.socket.destroy();
      await until(() => answered === client);
    }
    expect(metric("libredi_http_clients_at_their_pace")).toBe(0);
    expect(metric('libredi_http_clients_cut_total{reason="slow"}')).toBeNaN();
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

describe("limitRequests, and what HTTP/1.1 lets a client do", () => {
  it("cuts a client that sends a request before the last one is answered", async () => {
    const { held, given, port, metric } = await setup();
    const eager = await raw(port);
    eager.socket.write("GET /files/1 HTTP/1.1\r\nhost: x\r\n\r\n".repeat(3));
    await given(1);
    await eager.closed;
    expect(held).toHaveLength(1);
    expect(metric('libredi_http_clients_cut_total{reason="pipelined"}')).toBe(1);
    await until(() => metric('libredi_http_places_taken{class="files"}') === 0);
  });

  it("never takes a client that waits for its answers for one that does not", async () => {
    const { port, metric, handlers } = await setup({
      classes: {
        files: { atOnce: 8, waiting: 100, maxWaitMs: 10_000, untilRead: true },
        console: { atOnce: 8, waiting: 100, maxWaitMs: 10_000 },
      },
    });
    // Answers of every size, some larger than a socket takes at once.
    handlers.handle = ({ path, response }) =>
      response.end(Buffer.alloc((Number(path.split("/").at(-1)) % 7) * 200_000));
    const agent = new Agent({ keepAlive: true, maxSockets: 8 });
    cleanups.push(() => agent.destroy());
    const statuses = await Promise.all(
      Array.from(
        { length: 1_000 },
        (_, n) =>
          new Promise((resolve, reject) => {
            request({
              port,
              host: "127.0.0.1",
              path: `/${n % 2 ? "files" : "console"}/${n}`,
              agent,
            })
              .once("response", (response) => {
                response.resume();
                response.once("end", () => resolve(response.statusCode));
              })
              .once("error", reject)
              .end();
          }),
      ),
    );
    expect(new Set(statuses)).toEqual(new Set([200]));
    expect(metric('libredi_http_clients_cut_total{reason="pipelined"}')).toBeNaN();
  });

  it("invites a client to send its body only once its request has a place", async () => {
    const { held, given, port } = await setup({
      classes: {
        files: { atOnce: 1, waiting: 1, maxWaitMs: 10_000 },
        console: { atOnce: 1, waiting: 0, maxWaitMs: 0 },
      },
    });
    const asks =
      "POST /files HTTP/1.1\r\nhost: x\r\nexpect: 100-continue\r\ncontent-length: 2\r\n\r\n";
    const first = await raw(port);
    first.socket.write(asks);
    await given(1);
    await until(() => first.text() === "HTTP/1.1 100 Continue\r\n\r\n");
    const second = await raw(port);
    second.socket.write(asks);
    const refused = await raw(port);
    refused.socket.write(asks);
    await until(() => refused.text() !== "");
    expect(refused.text()).toMatch(/^HTTP\/1\.1 503 /);
    expect(second.text()).toBe("");
    held[0]?.response.end("done");
    await given(2);
    await until(() => second.text().startsWith("HTTP/1.1 100 Continue"));
  });

  it.each([
    ["/messages", "/messages"],
    ["/messages?environment=test", "/messages"],
    ["/messages#top", "/messages"],
    ["/%6dessages", "/messages"],
    ["/messages/a%2Fb/content", "/messages/a%2Fb/content"],
    ["http://api:8080/messages?x=1", "/messages"],
    ["HTTP://api/messages", "/messages"],
    ["http://api", "/"],
    ["/%zz", "/%zz"],
    ["", "/"],
  ])("reads the path of %s as %s, as a router does", (url, path) => {
    expect(pathOf({ url } as IncomingMessage)).toBe(path);
  });

  it("limits the requests of a server once", async () => {
    const { server } = await setup();
    expect(() =>
      limitRequests(server, { classes: {}, classOf: () => undefined, answerTimeoutMs: 1 }),
    ).toThrow(/limited already/);
  });
});
