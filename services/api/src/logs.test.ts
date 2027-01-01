import { instrumentServer, pinoOptions, Registry, Tracer } from "@libredi/service-kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { InMemoryTokenRepository } from "./auth/repository.ts";
import { TokenService } from "./auth/service.ts";
import { IntakeService } from "./messages/intake.ts";
import { MemoryProcessingQueue } from "./messages/ports.ts";

/*
 * The api run as service-kit runs it: its lines have the shape of every service's, one trace goes
 * from the request to its logs and to the job it sends, and its routes are labels of the metrics by
 * their pattern (docs/observability.md).
 */

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";

describe("the api's logs, trace and routes", () => {
  const lines: Record<string, unknown>[] = [];
  const registry = new Registry();
  const queue = new MemoryProcessingQueue();
  const tokens = new TokenService(new InMemoryTokenRepository());
  const app = buildApp({
    tokens,
    intake: new IntakeService({ queue }),
    logger: {
      ...pinoOptions("api", {}),
      stream: {
        write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>),
      },
    },
  });
  let base = "";
  let authorization = "";

  beforeAll(async () => {
    authorization = `Bearer ${(await tokens.create({ name: "erp", role: "operator" })).secret}`;
    instrumentServer(app.server, { registry, tracer: new Tracer() });
    base = await app.listen({ host: "127.0.0.1", port: 0 });
  });
  afterAll(() => app.close());

  it("follow a file from its request to its job", async () => {
    const response = await fetch(
      `${base}/messages?environment=test&partnerId=p1&fileName=order.edi`,
      {
        method: "POST",
        headers: {
          authorization,
          "content-type": "application/octet-stream",
          traceparent: `00-${TRACE}-00f067aa09a902b7-01`,
        },
        body: "UNB+UNOA:3+SENDER+RECIPIENT+301015:0800+1'UNZ+0+1'",
      },
    );
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };

    const received = lines.find((line) => line["msg"] === "message received");
    expect(received).toMatchObject({
      time: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
      level: "info",
      service: "api",
      traceId: TRACE,
      messageId: id,
    });
    // Every line of the request has its trace, and none pino's own fields.
    const ofRequest = lines.filter((line) => line["reqId"] === received?.["reqId"]);
    expect(ofRequest.length).toBeGreaterThan(1);
    for (const line of ofRequest) {
      expect(line).toMatchObject({ traceId: TRACE, spanId: received?.["spanId"] });
      expect(typeof line["level"]).toBe("string");
      expect(line).not.toHaveProperty("hostname");
    }
    // The job continues the span of the request that the logs name.
    expect(queue.sent.at(-1)?.job.traceparent).toBe(`00-${TRACE}-${received?.["spanId"]}-01`);
  });

  it("start one trace for a request that comes without, in its logs and its job alike", async () => {
    lines.length = 0;
    const response = await fetch(`${base}/messages?environment=test&partnerId=p1`, {
      method: "POST",
      headers: { authorization, "content-type": "application/octet-stream" },
      body: "UNB+UNOA:3+SENDER+RECIPIENT+301015:0800+2'UNZ+0+2'",
    });
    expect(response.status).toBe(201);
    const received = lines.find((line) => line["msg"] === "message received");
    expect(received?.["traceId"]).toMatch(/^[0-9a-f]{32}$/);
    expect(queue.sent.at(-1)?.job.traceparent).toContain(String(received?.["traceId"]));
  });

  it("label a request by the pattern of its route, and never by what a client sends", async () => {
    const id = "0190f4a0-0000-7000-8000-000000000001";
    for (const path of [`/messages/${id}`, "/nothing/here", "/messages?environment=test"]) {
      await (await fetch(`${base}${path}`, { headers: { authorization } })).arrayBuffer();
    }
    const text = registry.render();
    expect(text).toContain('{method="GET",route="/messages/:id",status="404"} 1');
    expect(text).toContain('{method="GET",route="other",status="404"} 1');
    expect(text).toContain('{method="GET",route="/messages",status="200"} 1');
    expect(text).not.toContain(id);
    expect(text).not.toContain("nothing");
  });
});
