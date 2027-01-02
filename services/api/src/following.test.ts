import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createJobTracker,
  createLogger,
  currentContext,
  instrumentServer,
  Registry,
  type SpanData,
  Tracer,
} from "@libredi/service-kit";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { ConfigurationService } from "./configuration/service.ts";
import { IntakeService } from "./messages/intake.ts";
import { MemoryProcessingQueue } from "./messages/ports.ts";
import { logOptions } from "./server.ts";

/*
 * The commands of docs/observability.md and docs/operations.md that follow a message, run as they
 * are written on the lines that the services write: those of the api as it runs in its container,
 * and those of a consumer that takes the job it sent (the worker's own are checked in its tests).
 */

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const ID_OF_PAGE = "01900000-0000-7000-8000-000000000042";

/** The blocks of a page that read the logs of several services. */
function commands(page: string): string[] {
  const text = readFileSync(new URL(`../../../docs/${page}`, import.meta.url), "utf8");
  return [...text.matchAll(/^( *)```bash\n([\s\S]*?)^\1```$/gm)]
    .map(([, indent = "", block = ""]) => block.replaceAll(new RegExp(`^${indent}`, "gm"), ""))
    .filter((block) => block.includes("docker compose logs --no-log-prefix api worker"));
}

/**
 * What a block prints when `docker compose logs` gives `lines`. The block runs as it is written: it is
 * the lines that get the id of the page, in place of `id`.
 */
function run(block: string, lines: readonly string[], id: string): string[] {
  const LINES_OF_LOG = lines.join("\n").replaceAll(id, ID_OF_PAGE);
  const output = execFileSync(
    "bash",
    ["-c", `docker() { printf '%s\\n' "$LINES_OF_LOG"; }\n${block}`],
    { encoding: "utf8", env: { ...process.env, LINES_OF_LOG } },
  );
  return output.split("\n").filter((line) => line !== "");
}

type Line = Record<string, unknown>;
const parsed = (lines: readonly string[]) => lines.map((line) => JSON.parse(line) as Line);

// Each test starts a shell, and jq.
describe("following a message in the logs", { timeout: 30_000 }, () => {
  const lines: string[] = [];
  const spans: SpanData[] = [];
  const queue = new MemoryProcessingQueue();
  const configuration = new ConfigurationService();
  const tokens = new TokenService(new InMemoryTokenRepository());
  const tracer = new Tracer({
    exporter: { export: async (batch) => void spans.push(...batch) },
    delayMs: 60_000,
  });
  const registry = new Registry();
  const app = buildApp({
    logger: { ...logOptions({}), stream: { write: (line: string) => lines.push(line.trimEnd()) } },
    tokens,
    configuration,
    intake: new IntakeService({ endpoints: configuration, queue }),
  });
  app.get("/test/fails", () => {
    throw new RangeError("price 12.50");
  });
  app.post("/test/context", (_request, reply) => reply.send(currentContext() ?? null));
  let base = "";
  let secret = "";
  let partnerId = "";

  beforeAll(async () => {
    await app.ready();
    // As `runService` does in the container.
    instrumentServer(app.server, { registry, tracer });
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    ({ secret } = await tokens.create({ name: "erp", role: "operator" }));
    partnerId = (await configuration.createPartner("test", { name: "Retail", identifiers: [] })).id;
  });
  afterAll(async () => {
    app.server.closeAllConnections();
    await app.close();
  });
  afterEach(() => vi.restoreAllMocks());

  const post = (query: string) =>
    fetch(`${base}/messages?environment=test&partnerId=${partnerId}${query}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/octet-stream",
        traceparent: `00-${TRACE}-00f067aa09a902b7-01`,
        baggage: "libredi.message_id=the-callers-own-id",
      },
      body: "UNB+UNOC:3+A:14+B:14+261201:0100+REF1'UNZ+0+REF1'",
    });

  it("has the commands of both pages to run", () => {
    expect(commands("observability.md")).toHaveLength(2);
    expect(commands("operations.md")).toHaveLength(1);
  });

  it("finds the lines of a message, and those of its trace, in the services it goes through", async () => {
    const answer = await post("&fileName=order.edi");
    expect(answer.status).toBe(201);
    const { id } = (await answer.json()) as { id: string };
    const [sent] = queue.sent;
    expect(sent?.job.messageId).toBe(id);

    // The api writes its last line once the answer is sent; the next service, a little later.
    await vi.waitFor(() => expect(lines.join("")).toContain("request completed"));
    const ofApi = lines.splice(0);
    await sleep(5);

    // The worker and the connectors: a consumer that takes the job, and logs.
    vi.spyOn(console, "info").mockImplementation((line: string) => void lines.push(line));
    const { type, messageId, traceparent } = sent?.job ?? { type: "none" };
    await createJobTracker({ service: "worker", registry, tracer }).track(
      { queue: sent?.queue ?? "", type, messageId, traceparent },
      async () => createLogger({ service: "worker" }).warn("parsing again"),
    );
    // Each service's lines are in order, not the services; some are not JSON, or not an object.
    const all = [
      "PostgreSQL init process complete; ready for start up.",
      "42",
      ...lines,
      ...ofApi,
      JSON.stringify({ time: new Date().toISOString(), level: "info", messageId: "another" }),
    ];

    const [byMessage = "", byTrace = ""] = commands("observability.md");
    const ofMessage = parsed(run(byMessage, all, id));
    expect(ofMessage.map((line) => `${line["service"]}: ${line["msg"]}`)).toEqual([
      "api: message received",
      "worker: parsing again",
      "worker: job done",
    ]);
    const ofTrace = parsed(run(byTrace, all, id));
    expect(ofTrace.map((line) => `${line["service"]}: ${line["msg"]}`)).toEqual([
      "api: incoming request",
      "api: message received",
      "api: request completed",
      "worker: parsing again",
      "worker: job done",
    ]);
    for (const line of ofTrace) {
      expect(line).toMatchObject({ level: expect.stringMatching(/^(info|warn)$/), traceId: TRACE });
      expect(Date.parse(String(line["time"]))).not.toBeNaN();
    }
    expect(JSON.stringify(all)).not.toContain("the-callers-own-id");

    // The job continues the span of the request, which its lines name.
    await tracer.flush();
    const request = spans.find((span) => span.name.startsWith("POST"));
    const job = spans.find((span) => span.name.startsWith("process"));
    expect(request?.parentSpanId).toBe("00f067aa09a902b7");
    expect(job?.parentSpanId).toBe(request?.spanId);
    expect(ofTrace.slice(0, 3).map((line) => line["spanId"])).toEqual(
      Array(3).fill(request?.spanId),
    );
  });

  it("finds an error of the api by its level, as the operations page does, and the lines of a request", async () => {
    lines.length = 0;
    const answer = await fetch(`${base}/test/fails`);
    expect(answer.status).toBe(500);
    await vi.waitFor(() => expect(lines.join("")).toContain("request completed"));
    const [block = ""] = commands("operations.md");
    const errors = parsed(run(block, lines, answer.headers.get("x-request-id") ?? ""));
    expect(errors.map((line) => line["msg"])).toEqual([
      "request failed",
      // The second command: every line of the request.
      "incoming request",
      "request failed",
      "request completed",
    ]);
    expect(errors[0]).toMatchObject({ level: "error", service: "api", errorName: "RangeError" });
    expect(lines.join("")).not.toContain("12.50");
  });

  it("keeps the trace of a request whose body was read, for the calls of its handler", async () => {
    const answer = await fetch(`${base}/test/context`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        traceparent: `00-${TRACE}-00f067aa09a902b7-01`,
      },
      body: JSON.stringify({ text: "x".repeat(100_000) }),
    });
    expect(await answer.json()).toMatchObject({ traceId: TRACE });
  });
});
