import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentContext, propagationHeaders, traceFields } from "./context.ts";
import { createJobTracker, type JobInfo } from "./jobs.ts";
import { createLogger } from "./log.ts";
import { Registry } from "./metrics.ts";
import { instrumentServer } from "./observe.ts";
import { memoryExporter } from "./testing.ts";
import { Tracer } from "./tracing.ts";

/*
 * The acceptance criterion of the observability work: a message can be followed across services.
 * An `api` takes a request that names a message, calls the `translator` over HTTP, and puts a job
 * in a queue; a `worker` takes the job and calls the `translator` again. Every log line, every span
 * and every metric of the three services is then found by the id of the message and by one trace.
 */

const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const MESSAGE = "0b6c9f8e-6d5c-4d8e-9a53-7f1c2e1a4b11";
const CORRELATION = "7d7e5a0c-2f64-4c61-a3d6-cbd0d0d2a7e1";
const CALLER = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa09a902b7-01";

describe("following a message across services", () => {
  it("finds one trace and one message id in the logs, the spans and the job of three services", async () => {
    const registry = new Registry();
    const exporter = memoryExporter();
    const tracer = new Tracer({ exporter, delayMs: 60_000 });
    const lines: Record<string, unknown>[] = [];
    vi.spyOn(console, "info").mockImplementation((line: string) => {
      lines.push(JSON.parse(line) as Record<string, unknown>);
    });

    // translator: answers, and says so.
    const translatorLog = createLogger({ service: "translator" });
    const translator = createServer((_request, response) => {
      translatorLog.info("mapped");
      response.end("mapped");
    });
    instrumentServer(translator, { registry, tracer, routes: ["/v1/mappings/run"] });
    const translatorUrl = await listen(translator);

    // The queue between api and worker is a list of job envelopes, as the pgmq queues will be.
    const queue: (JobInfo & { payload: string })[] = [];

    // api: calls the translator with the headers of the work it is doing, and enqueues a job that
    // continues it.
    const apiLog = createLogger({ service: "api" });
    const api = createServer(async (_request, response) => {
      apiLog.info("message received");
      await fetch(`${translatorUrl}/v1/mappings/run`, { headers: propagationHeaders() });
      queue.push({
        queue: "parse",
        type: "message.parse",
        enqueuedAt: new Date(),
        payload: "{}",
        ...traceFields(),
      });
      response.writeHead(202).end("accepted");
    });
    instrumentServer(api, { registry, tracer, routes: ["/v1/messages"] });
    const apiUrl = await listen(api);

    // The caller (an ERP, a gateway) names the message and sends its own trace.
    const accepted = await fetch(`${apiUrl}/v1/messages`, {
      method: "POST",
      headers: {
        traceparent: CALLER,
        baggage: `libredi.message_id=${MESSAGE},libredi.correlation_id=${CORRELATION}`,
      },
    });
    expect(accepted.status).toBe(202);
    expect(queue).toHaveLength(1);

    // worker: takes the job (a different process in real life: nothing is shared but the envelope)
    // and calls the translator for it.
    const workerLog = createLogger({ service: "worker" });
    const jobs = createJobTracker({ service: "worker", registry, tracer });
    const [job] = queue;
    expect(job).toBeDefined();
    await jobs.track(job as JobInfo, async () => {
      workerLog.info("parsing");
      expect(currentContext()?.messageId).toBe(MESSAGE);
      await fetch(`${translatorUrl}/v1/mappings/run`, { headers: propagationHeaders() });
    });
    await tracer.flush();

    // One trace, the one of the caller, in every log line of the message.
    const trace = "4bf92f3577b34da6a3ce929d0e0e4736";
    const ofMessage = lines.filter((line) => line["messageId"] === MESSAGE);
    expect(ofMessage.map((line) => `${line["service"]}: ${line["msg"]}`)).toEqual([
      "api: message received",
      "translator: mapped",
      "worker: parsing",
      "translator: mapped",
      "worker: job done",
    ]);
    expect(new Set(ofMessage.map((line) => line["traceId"]))).toEqual(new Set([trace]));
    expect(new Set(ofMessage.map((line) => line["correlationId"]))).toEqual(new Set([CORRELATION]));

    // The spans make one tree under the span of the caller.
    expect(exporter.spans.map((span) => span.traceId)).toEqual(Array(4).fill(trace));
    const byName = (name: string) => exporter.spans.filter((span) => span.name === name);
    const [apiSpan] = byName("POST /v1/messages");
    const [first, second] = byName("GET /v1/mappings/run");
    const [jobSpan] = byName("process message.parse");
    expect(apiSpan?.parentSpanId).toBe("00f067aa09a902b7");
    // api called the translator: the translator's span is a child of the api's.
    expect(first?.parentSpanId).toBe(apiSpan?.spanId);
    // The job continues the api's span, and the translator's second call is a child of the job.
    expect(jobSpan?.parentSpanId).toBe(apiSpan?.spanId);
    expect(second?.parentSpanId).toBe(jobSpan?.spanId);
    expect(jobSpan?.attributes["libredi.message_id"]).toBe(MESSAGE);

    // The metrics of the three services are in one place each, with no id in a label.
    const text = registry.render();
    expect(text).toContain(
      'libredi_http_requests_total{method="POST",route="/v1/messages",status="202"} 1\n',
    );
    expect(text).toContain(
      'libredi_http_requests_total{method="GET",route="/v1/mappings/run",status="200"} 2\n',
    );
    expect(text).toContain(
      'libredi_jobs_total{queue="parse",type="message.parse",outcome="succeeded"} 1\n',
    );
    expect(text).not.toContain(MESSAGE);
    expect(text).not.toContain(trace);
  });
});
