import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkHealth, runService, startService } from "./run.ts";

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

  it("can be closed twice", async () => {
    const running = await startService({ service: "demo", port: 0, host: "127.0.0.1" });
    await running.close();
    await expect(running.close()).resolves.toBeUndefined();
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
