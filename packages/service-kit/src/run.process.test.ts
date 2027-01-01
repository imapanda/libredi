import { type ChildProcess, spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkHealth } from "./run.ts";

const fixture = fileURLToPath(new URL("./fixtures/run-service.ts", import.meta.url));
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
  }
});

async function freePort(): Promise<number> {
  const probe = createTcpServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  if (typeof address !== "object" || address === null) {
    throw new Error("no port");
  }
  return address.port;
}

function run(env: Record<string, string>, args: string[] = []) {
  const child = spawn(process.execPath, [fixture, ...args], {
    env: { PATH: process.env["PATH"] ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let stdout = "";
  let stderr = "";
  const waiting: { text: string; resolve: () => void }[] = [];
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
    for (const waiter of waiting.splice(0)) {
      if (stdout.includes(waiter.text)) {
        waiter.resolve();
      } else {
        waiting.push(waiter);
      }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  /**
   * Resolves when the child has written `text` to its standard output, and fails if it exits first:
   * the test goes on from what the child says about itself, not from a delay.
   */
  const says = (text: string): Promise<void> => {
    const found = new Promise<void>((resolve) => {
      if (stdout.includes(text)) {
        resolve();
      } else {
        waiting.push({ text, resolve });
      }
    });
    const exited = exit.then(({ code, signal }) => {
      throw new Error(`the service exited (${code ?? signal}) before it said ${text}: ${stderr}`);
    });
    return Promise.race([found, exited]);
  };
  return {
    child,
    exit,
    says,
    listening: () => says('"msg":"listening"'),
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("the service process", () => {
  it("serves /healthz, and stops with exit code 0 on SIGTERM", async () => {
    const port = await freePort();
    const service = run({ PORT: String(port) });
    await service.listening();
    expect(await checkHealth(port)).toBe(true);

    service.child.kill("SIGTERM");
    expect(await service.exit).toEqual({ code: 0, signal: null });
    expect(await checkHealth(port, "127.0.0.1", 500)).toBe(false);
  });

  it("ignores a second SIGTERM while it drains, and carries on draining", async () => {
    const port = await freePort();
    const service = run({ PORT: String(port) }, ["hold"]);
    await service.listening();

    // A request that is not answered keeps the service draining for as long as the test wants.
    const answer = fetch(`http://127.0.0.1:${port}/hold`).then((response) => response.text());
    await service.says('"msg":"holding"');

    service.child.kill("SIGTERM");
    await service.says('"msg":"shutting down"');
    service.child.kill("SIGTERM");
    // The child says that it received the second signal and left it alone.
    await service.says('"msg":"already shutting down"');
    // It is still draining: the request is answered, and only then does it exit.
    service.child.kill("SIGUSR2");
    expect(await answer).toBe("released");
    expect(await service.exit).toEqual({ code: 0, signal: null });
  });

  it("logs a failed promise that nothing waits for, and goes on serving", async () => {
    const port = await freePort();
    const service = run({ PORT: String(port) }, ["reject"]);
    await service.listening();
    expect(await (await fetch(`http://127.0.0.1:${port}/reject`)).text()).toBe("ok");
    await service.says('"msg":"unhandled rejection"');
    await service.says('"errorName":"TypeError"');
    expect(await checkHealth(port)).toBe(true);
    service.child.kill("SIGTERM");
    expect(await service.exit).toEqual({ code: 0, signal: null });
  });

  it("or logs it, drains and exits with 1, for a service that asks to", async () => {
    const port = await freePort();
    const service = run({ PORT: String(port) }, ["reject-exit"]);
    await service.listening();
    expect(await (await fetch(`http://127.0.0.1:${port}/reject`)).text()).toBe("ok");
    await service.says('"msg":"unhandled rejection"');
    expect(await service.exit).toEqual({ code: 1, signal: null });
  });

  it("`healthcheck` exits 0 when the service answers and 1 when it does not", async () => {
    const port = await freePort();

    const down = run({ PORT: String(port) }, ["healthcheck"]);
    expect((await down.exit).code).toBe(1);

    const service = run({ PORT: String(port) });
    await service.listening();
    const up = run({ PORT: String(port) }, ["healthcheck"]);
    expect((await up.exit).code).toBe(0);
  });

  it("refuses to start with an invalid PORT", async () => {
    const service = run({ PORT: "not-a-port" });
    const { code } = await service.exit;
    expect(code).toBe(1);
    expect(service.stdout()).toMatch(/"msg":"cannot start".*"reason":"PORT must be an integer/);
  });

  it("answers what it cannot finish by the end of the drain, and exits with 0", async () => {
    const port = await freePort();
    const service = run({ PORT: String(port), DRAIN_MS: "300" }, ["hold"]);
    await service.listening();
    const answer = fetch(`http://127.0.0.1:${port}/hold`);
    await service.says('"msg":"holding"');
    service.child.kill("SIGTERM");
    const response = await answer;
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "INTERRUPTED" });
    expect(await service.exit).toEqual({ code: 0, signal: null });
    expect(service.stdout()).toMatch(/"msg":"requests were cut[^"]*".*"cut":1/);
  });

  describe("with work of its own to start", () => {
    it("listens and is not ready until the work has started, and then is", async () => {
      const port = await freePort();
      const service = run({ PORT: String(port) }, ["start"]);
      await service.listening();
      expect(await checkHealth(port)).toBe(true);
      expect((await run({ PORT: String(port) }, ["healthcheck"]).exit).code).toBe(1);
      service.child.kill("SIGUSR2");
      await service.says('"msg":"working"');
      expect((await run({ PORT: String(port) }, ["healthcheck"]).exit).code).toBe(0);
      service.child.kill("SIGTERM");
      expect(await service.exit).toEqual({ code: 0, signal: null });
      expect(service.stdout()).toContain('"msg":"closed"');
    });

    it("stops well when it is told to while it still waits to start", async () => {
      const port = await freePort();
      const service = run({ PORT: String(port) }, ["start"]);
      await service.says('"msg":"waiting for the database to start"');
      service.child.kill("SIGTERM");
      expect(await service.exit).toEqual({ code: 0, signal: null });
      expect(service.stdout()).not.toContain("cannot start");
    });

    it("says why it cannot start, and exits with 1", async () => {
      const service = run({ PORT: String(await freePort()) }, ["start-fails"]);
      expect(await service.exit).toEqual({ code: 1, signal: null });
      expect(service.stdout()).toMatch(/"msg":"cannot start".*"reason":"no such setting"/);
    });
  });

  describe("observability", () => {
    it("serves metrics on a port of its own, and sends its spans to the collector before it exits", async () => {
      const bodies: string[] = [];
      const collector = createHttpServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          bodies.push(Buffer.concat(chunks).toString("utf8"));
          response.writeHead(200).end("{}");
        });
      });
      await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
      const collectorPort = (collector.address() as { port: number }).port;
      try {
        const port = await freePort();
        const metricsPort = await freePort();
        const service = run({
          PORT: String(port),
          METRICS_PORT: String(metricsPort),
          OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collectorPort}`,
          OTEL_SERVICE_NAME: "fixture-svc",
        });
        await service.listening();

        const trace = "0af7651916cd43dd8448eb211c80319c";
        const answered = await fetch(`http://127.0.0.1:${port}/nothing`, {
          headers: {
            traceparent: `00-${trace}-b7ad6b7169203331-01`,
            baggage: "libredi.message_id=m-42",
          },
        });
        expect(answered.status).toBe(404);

        // The metrics are not a route of the service, which the proxy could expose.
        expect((await fetch(`http://127.0.0.1:${port}/metrics`)).status).toBe(404);
        const metrics = await (await fetch(`http://127.0.0.1:${metricsPort}/metrics`)).text();
        expect(metrics).toContain(
          'libredi_http_requests_total{method="GET",route="other",status="404"} 2\n',
        );
        expect(metrics).toContain("process_uptime_seconds");

        service.child.kill("SIGTERM");
        expect(await service.exit).toEqual({ code: 0, signal: null });
        // The spans of the last requests were sent before the exit, not after the delay of the batch.
        const sent = bodies.join("\n");
        expect(sent).toContain(trace);
        expect(sent).toContain('"stringValue":"fixture-svc"');
        expect(sent).toContain("b7ad6b7169203331");
      } finally {
        collector.closeAllConnections();
        await new Promise<void>((resolve) => collector.close(() => resolve()));
      }
    });

    it("refuses to start with a METRICS_PORT or an OpenTelemetry setting it cannot honour", async () => {
      const metrics = run({ PORT: String(await freePort()), METRICS_PORT: "nope" });
      expect((await metrics.exit).code).not.toBe(0);
      expect(metrics.stderr()).toMatch(/METRICS_PORT must be an integer/);

      const sampler = run({ PORT: String(await freePort()), OTEL_TRACES_SAMPLER_ARG: "lots" });
      expect((await sampler.exit).code).not.toBe(0);
      expect(sampler.stderr()).toMatch(/OTEL_TRACES_SAMPLER_ARG/);
    });
  });
});
