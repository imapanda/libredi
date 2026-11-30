import { afterEach, describe, expect, it, vi } from "vitest";
import { currentContext } from "./context.ts";
import { createJobTracker } from "./jobs.ts";
import { Registry } from "./metrics.ts";
import { memoryExporter } from "./testing.ts";
import { Tracer } from "./tracing.ts";

afterEach(() => vi.restoreAllMocks());

const PARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
const MESSAGE = "0b6c9f8e-6d5c-4d8e-9a53-7f1c2e1a4b11";
const CORRELATION = "7d7e5a0c-2f64-4c61-a3d6-cbd0d0d2a7e1";

function setup() {
  const registry = new Registry();
  const exporter = memoryExporter();
  const tracer = new Tracer({ exporter, delayMs: 60_000 });
  const lines: Record<string, unknown>[] = [];
  vi.spyOn(console, "info").mockImplementation((line: string) => {
    lines.push(JSON.parse(line) as Record<string, unknown>);
  });
  const jobs = createJobTracker({ service: "worker", registry, tracer });
  return { registry, exporter, tracer, lines, jobs };
}

const info = { queue: "parse", type: "message.parse" };

describe("createJobTracker.track", () => {
  it("runs the job inside the trace and the message of the envelope, and gives its result", async () => {
    const { jobs, exporter, tracer, lines } = setup();
    let inside: unknown;
    const result = await jobs.track(
      { ...info, traceparent: PARENT, messageId: MESSAGE, correlationId: CORRELATION },
      async () => {
        await Promise.resolve();
        inside = currentContext();
        return "parsed";
      },
    );
    expect(result).toBe("parsed");
    expect(inside).toMatchObject({
      traceId: "0af7651916cd43dd8448eb211c80319c",
      messageId: MESSAGE,
      correlationId: CORRELATION,
      sampled: true,
    });
    await tracer.flush();
    expect(exporter.spans).toHaveLength(1);
    expect(exporter.spans[0]).toMatchObject({
      name: "process message.parse",
      kind: "consumer",
      traceId: "0af7651916cd43dd8448eb211c80319c",
      parentSpanId: "b7ad6b7169203331",
      attributes: {
        "messaging.destination.name": "parse",
        "messaging.operation.type": "process",
        "libredi.job.type": "message.parse",
        "libredi.message_id": MESSAGE,
      },
      status: "unset",
    });
    const done = lines.find((line) => line["msg"] === "job done");
    expect(done).toMatchObject({
      level: "info",
      service: "worker",
      queue: "parse",
      type: "message.parse",
      traceId: "0af7651916cd43dd8448eb211c80319c",
      messageId: MESSAGE,
      correlationId: CORRELATION,
    });
    expect(typeof done?.["durationMs"]).toBe("number");
  });

  it("counts the job by outcome and times it", async () => {
    const { jobs, registry } = setup();
    await jobs.track(info, async () => undefined);
    await jobs.track(info, async () => undefined);
    await expect(
      jobs.track(info, async () => {
        throw new Error("could not parse");
      }),
    ).rejects.toThrow("could not parse");
    const text = registry.render();
    expect(text).toContain(
      'libredi_jobs_total{queue="parse",type="message.parse",outcome="succeeded"} 2\n',
    );
    expect(text).toContain(
      'libredi_jobs_total{queue="parse",type="message.parse",outcome="retried"} 1\n',
    );
    expect(text).toContain(
      'libredi_job_duration_seconds_count{queue="parse",type="message.parse"} 3\n',
    );
  });

  it("counts a failure on the last attempt as dead-lettered, the others as retried", async () => {
    const { jobs, registry } = setup();
    const fail = async () => {
      throw new Error("no");
    };
    await expect(jobs.track({ ...info, lastAttempt: false }, fail)).rejects.toThrow("no");
    await expect(jobs.track({ ...info, lastAttempt: true }, fail)).rejects.toThrow("no");
    await jobs.track({ ...info, lastAttempt: true }, async () => undefined);
    const text = registry.render();
    expect(text).toContain(
      'libredi_jobs_total{queue="parse",type="message.parse",outcome="retried"} 1\n',
    );
    expect(text).toContain(
      'libredi_jobs_total{queue="parse",type="message.parse",outcome="dead_lettered"} 1\n',
    );
    expect(text).toContain(
      'libredi_jobs_total{queue="parse",type="message.parse",outcome="succeeded"} 1\n',
    );
  });

  it("logs a failure with its message, in the context of the job, and fails the span; the error goes on", async () => {
    const { jobs, lines, tracer, exporter } = setup();
    const failure = new RangeError("segment 12 is missing");
    await expect(
      jobs.track({ ...info, traceparent: PARENT, messageId: MESSAGE }, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(lines.find((line) => line["msg"] === "job failed")).toMatchObject({
      level: "error",
      messageId: MESSAGE,
      traceId: "0af7651916cd43dd8448eb211c80319c",
      error: "segment 12 is missing",
      errorName: "RangeError",
    });
    await tracer.flush();
    expect(exporter.spans[0]).toMatchObject({
      status: "error",
      statusMessage: "segment 12 is missing",
    });
  });

  it("measures how long the job waited in its queue", async () => {
    const { jobs, registry } = setup();
    await jobs.track(
      { ...info, enqueuedAt: new Date(Date.now() - 4000).toISOString() },
      async () => undefined,
    );
    await jobs.track({ ...info, enqueuedAt: new Date(Date.now() + 60_000) }, async () => undefined);
    await jobs.track({ ...info, enqueuedAt: "not a date" }, async () => undefined);
    await jobs.track(info, async () => undefined);
    const text = registry.render();
    // Three of the four have a date that can be read; the one in the future waited no time at all.
    expect(text).toContain(
      'libredi_job_wait_seconds_count{queue="parse",type="message.parse"} 2\n',
    );
    const sum = Number(/libredi_job_wait_seconds_sum\{[^}]*\} ([\d.]+)/.exec(text)?.[1]);
    expect(sum).toBeGreaterThanOrEqual(4);
    expect(sum).toBeLessThan(4.9);
    // The one that waited four seconds is above 2.5 and not above 5; the other waited no time.
    expect(text).toContain(
      'libredi_job_wait_seconds_bucket{queue="parse",type="message.parse",le="2.5"} 1\n',
    );
    expect(text).toContain(
      'libredi_job_wait_seconds_bucket{queue="parse",type="message.parse",le="5"} 2\n',
    );
  });

  it("starts a trace of its own for an envelope without a valid traceparent, and ignores ids that are not safe", async () => {
    const { jobs } = setup();
    let seen: ReturnType<typeof currentContext>;
    await jobs.track(
      { ...info, traceparent: "garbage", messageId: "not safe!", correlationId: "a\nb" },
      async () => {
        seen = currentContext();
      },
    );
    expect(seen?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(seen).not.toHaveProperty("messageId");
    expect(seen).not.toHaveProperty("correlationId");
  });

  it("keeps the jobs that run at the same time apart", async () => {
    const { jobs } = setup();
    const seen: string[] = [];
    await Promise.all(
      ["m-1", "m-2", "m-3"].map((messageId, index) =>
        jobs.track({ ...info, messageId }, async () => {
          await new Promise((resolve) => setTimeout(resolve, 6 - index * 2));
          seen.push(`${messageId}:${currentContext()?.messageId}`);
        }),
      ),
    );
    expect(seen.sort()).toEqual(["m-1:m-1", "m-2:m-2", "m-3:m-3"]);
  });
});

describe("createJobTracker.setQueueDepth", () => {
  it("tells how many messages wait in each queue, and how old the oldest is", () => {
    const { jobs, registry } = setup();
    jobs.setOldestMessageAge("parse", 42.5);
    expect(registry.render()).toContain(
      'libredi_queue_oldest_message_age_seconds{queue="parse"} 42.5\n',
    );
    jobs.setQueueDepth("parse", 12);
    jobs.setQueueDepth("deliver", 0);
    jobs.setQueueDepth("parse", 9);
    const text = registry.render();
    expect(text).toContain('libredi_queue_depth{queue="parse"} 9\n');
    expect(text).toContain('libredi_queue_depth{queue="deliver"} 0\n');
  });
});
