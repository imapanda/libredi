import { Agent, createServer, get, request, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkHealth,
  REQUESTS_PER_CONNECTION,
  runService,
  SHUTDOWN_MS,
  startService,
} from "./run.ts";

describe("startService", () => {
  it("listens, passes its own health check, then refuses connections once closed", async () => {
    const running = await startService({ service: "demo", port: 0, host: "127.0.0.1" });
    expect(running.port).toBeGreaterThan(0);
    expect(await checkHealth(running.port)).toBe(true);

    await running.close();
    expect(await checkHealth(running.port)).toBe(false);
  });

  it("serves the server it is given, not the default one", async () => {
    const custom = () =>
      createServer((_request, response) => {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("custom");
      });
    const running = await startService({
      service: "demo",
      createServer: custom,
      port: 0,
      host: "127.0.0.1",
    });
    const response = await fetch(`http://127.0.0.1:${running.port}/anything`);
    expect(await response.text()).toBe("custom");
    await running.close();
  });

  it("awaits an asynchronous server factory, and calls onClose once the server has stopped", async () => {
    const events: string[] = [];
    const running = await startService({
      service: "demo",
      createServer: async () => {
        await Promise.resolve();
        const server = createServer((_request, response) => response.end("late"));
        server.on("close", () => events.push("server closed"));
        return server;
      },
      onShutdown: () => events.push("onShutdown"),
      onClose: async () => {
        events.push("onClose");
      },
      port: 0,
      host: "127.0.0.1",
    });
    expect(await (await fetch(`http://127.0.0.1:${running.port}/`)).text()).toBe("late");
    await running.close();
    await running.close();
    expect(events).toEqual(["onShutdown", "server closed", "onClose"]);
  });

  it("closes a connection after its share of requests, so that a busy client finds the new replicas", async () => {
    const replica = (name: string) => {
      const served = { name, connections: 0, requests: 0 };
      const server = createServer((_request, response) => {
        served.requests++;
        response.end(name);
      });
      server.on("connection", () => served.connections++);
      return { served, server };
    };
    const first = replica("first");
    const second = replica("second");
    const start = (server: ReturnType<typeof createServer>, port: number) =>
      startService({ service: "demo", createServer: () => server, port, host: "127.0.0.1" });
    const running = [await start(first.server, 0), await start(second.server, 0)];
    // One connection at a time, kept open, as a consumer of the worker that is always busy. Each
    // new one goes to the next replica, as the addresses of a name do.
    const ports = running.map((service) => service.port);
    let opened = 0;
    class RoundRobin extends Agent {
      override createConnection(...args: Parameters<Agent["createConnection"]>) {
        const [options, callback] = args;
        const port = ports[opened++ % ports.length] as number;
        return super.createConnection({ ...options, port }, callback);
      }
    }
    const agent = new RoundRobin({ keepAlive: true, maxSockets: 1 });
    const request = () =>
      new Promise<number | undefined>((resolve, reject) => {
        get({ agent, host: "127.0.0.1", port: ports[0], path: "/" }, (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode));
        }).on("error", reject);
      });
    try {
      for (let n = 0; n < 2 * REQUESTS_PER_CONNECTION; n++) expect(await request()).toBe(200);
      expect([first.served, second.served]).toEqual([
        { name: "first", connections: 1, requests: REQUESTS_PER_CONNECTION },
        { name: "second", connections: 1, requests: REQUESTS_PER_CONNECTION },
      ]);
    } finally {
      agent.destroy();
      await Promise.all(running.map((service) => service.close()));
    }
  });

  it("keeps the limit a server sets itself", async () => {
    const server = createServer((_request, response) => response.end("own"));
    server.maxRequestsPerSocket = 7;
    const running = await startService({
      service: "demo",
      createServer: () => server,
      port: 0,
      host: "127.0.0.1",
    });
    expect(server.maxRequestsPerSocket).toBe(7);
    await running.close();
  });

  it("can be closed twice", async () => {
    const running = await startService({ service: "demo", port: 0, host: "127.0.0.1" });
    await running.close();
    await expect(running.close()).resolves.toEqual({ cut: 0, unreleased: false });
  });
});

describe("a service, from its start to its end", () => {
  const times = { drain: 200, close: 200, telemetry: 0 };
  const ready = async (port: number) => {
    const response = await fetch(`http://127.0.0.1:${port}/readyz`);
    return { status: response.status, body: await response.json() };
  };
  const deferred = () => {
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  it("is ready once its work has started, as long as what it needs answers, and not as it stops", async () => {
    const work = deferred();
    let database = true;
    const held: ServerResponse[] = [];
    const running = await startService({
      service: "demo",
      port: 0,
      host: "127.0.0.1",
      createServer: () => createServer((_request, response) => void held.push(response)),
      start: () => work.promise,
      readiness: {
        database: async () => {
          if (!database) throw new Error("down");
        },
      },
    });
    const notReady = { status: "not_ready", service: "demo", checks: {} };
    expect(await ready(running.port)).toEqual({ status: 503, body: notReady });
    work.resolve();
    await running.started;
    expect(await ready(running.port)).toEqual({
      status: 200,
      body: { status: "ready", service: "demo", checks: { database: "ok" } },
    });
    database = false;
    // The results of the checks serve a second.
    await expect.poll(async () => (await ready(running.port)).status, { timeout: 3_000 }).toBe(503);

    // Asked on a connection that is open as the service stops: it accepts no other.
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const ask = (path: string) =>
      new Promise<number | undefined>((resolve, reject) => {
        request({ port: running.port, host: "127.0.0.1", path, agent })
          .once("response", (response) => {
            response.resume();
            response.once("end", () => resolve(response.statusCode));
          })
          .once("error", reject)
          .end();
      });
    const working = ask("/work");
    await expect.poll(() => held.length).toBe(1);
    const closing = running.close();
    held[0]?.end("done");
    expect(await working).toBe(200);
    expect(await closing).toEqual({ cut: 0, unreleased: false });
    agent.destroy();
  });

  it("answers the requests it cannot finish, cuts the answers it had begun, and releases what it holds", async () => {
    const events: string[] = [];
    const running = await startService({
      service: "demo",
      port: 0,
      host: "127.0.0.1",
      shutdownMs: times,
      createServer: () =>
        createServer((incoming, response) => {
          // Neither ever ends.
          if (incoming.url === "/begun") response.write("the beginning");
          events.push(incoming.url ?? "");
        }),
      onShutdown: (drainMs) => events.push(`drain ${drainMs}`),
      onClose: async () => void events.push("onClose"),
    });
    const silent = fetch(`http://127.0.0.1:${running.port}/silent`);
    const begun = fetch(`http://127.0.0.1:${running.port}/begun`).then((response) =>
      response.text(),
    );
    begun.catch(() => {});
    await expect.poll(() => events.length).toBe(2);
    expect(await running.close()).toEqual({ cut: 2, unreleased: false });
    const answer = await silent;
    expect(answer.status).toBe(503);
    expect(answer.headers.get("connection")).toBe("close");
    expect(await answer.json()).toMatchObject({ status: 503, code: "INTERRUPTED" });
    await expect(begun).rejects.toThrow();
    expect(events.slice(2)).toEqual(["drain 200", "onClose"]);
  });

  it("gives the work that is not requests the whole drain, and says when it holds on to something", async () => {
    const options = { service: "demo", port: 0, host: "127.0.0.1", shutdownMs: times };
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    // No request holds it: the job in hand has the 200 ms of the drain, and those of the close.
    const busy = await startService({ ...options, onClose: () => sleep(300) });
    expect(await busy.close()).toEqual({ cut: 0, unreleased: false });
    const stuck = await startService({ ...options, onClose: () => new Promise(() => {}) });
    expect(await stuck.close()).toEqual({ cut: 0, unreleased: true });
    const broken = await startService({
      ...options,
      onClose: async () => {
        throw new Error("the pool does not close");
      },
    });
    await expect(broken.close()).rejects.toThrow("the pool does not close");
  });

  it("tells a start under way to stop, and closes what it began only once it is over", async () => {
    const events: string[] = [];
    const running = await startService({
      service: "demo",
      port: 0,
      host: "127.0.0.1",
      start: (signal) =>
        new Promise<void>((_, reject) => {
          signal.addEventListener("abort", () => {
            events.push("told to stop");
            setTimeout(() => {
              events.push("start over");
              reject(signal.reason);
            }, 20);
          });
        }),
      onClose: async () => void events.push("onClose"),
    });
    running.started.catch(() => {});
    await running.close();
    expect(events).toEqual(["told to stop", "start over", "onClose"]);
  });

  it("stays within the time Docker gives it", () => {
    // stop_grace_period of compose.yaml: packages/contracts checks that it is this one.
    const { drain, close, telemetry } = SHUTDOWN_MS;
    expect(drain + close + telemetry).toBeLessThanOrEqual(18_000);
  });
});

describe("checkHealth", () => {
  it("is false when nothing listens on the port", async () => {
    const running = await startService({ service: "demo", port: 0, host: "127.0.0.1" });
    const { port } = running;
    await running.close();
    expect(await checkHealth(port, "127.0.0.1", 500)).toBe(false);
  });
});

describe("runService", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("installs its signal handlers before it says it is listening, and ignores a repeated signal", async () => {
    // A process that has said "listening" but has no handler yet is killed by SIGTERM instead of
    // draining (issue #200): what is checked is the order, not how long anything takes.
    const events: string[] = [];
    const handlers = new Map<string, (signal: NodeJS.Signals) => void>();
    const realOn = process.on.bind(process);
    vi.spyOn(process, "on").mockImplementation(((event: string, listener: never) => {
      if (event !== "SIGTERM" && event !== "SIGINT") {
        return realOn(event, listener);
      }
      events.push(`on ${event}`);
      handlers.set(event, listener);
      return process;
    }) as never);
    vi.spyOn(console, "info").mockImplementation((line: string) => {
      events.push(`log ${(JSON.parse(line) as { msg: string }).msg}`);
    });
    const exits: number[] = [];
    let exited: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      exited = resolve;
    });
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exits.push(code ?? 0);
      exited();
    }) as never);

    await runService({ service: "demo", port: 0, host: "127.0.0.1" }, []);
    expect(events).toEqual(["on SIGTERM", "on SIGINT", "log listening"]);

    const terminate = handlers.get("SIGTERM") as (signal: NodeJS.Signals) => void;
    terminate("SIGTERM");
    terminate("SIGTERM");
    handlers.get("SIGINT")?.("SIGINT");
    await done;
    expect(events.slice(3)).toEqual([
      "log shutting down",
      "log already shutting down",
      "log already shutting down",
    ]);
    // One drain, one exit.
    expect(exits).toEqual([0]);
  });
});
