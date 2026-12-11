import type { Delivery, Job, SqlClient } from "@libredi/queue";
import { Registry } from "@libredi/service-kit";
import { describe, expect, it } from "vitest";
import { countJobs, watchQueues } from "./metrics.ts";

const client = {} as SqlClient;
const delivery = (msgId: string, attempt = 1): Delivery => ({
  msgId,
  attempt,
  signal: new AbortController().signal,
});
const job = (type: string, enqueuedAt = new Date(Date.now() - 2_000).toISOString()): Job => ({
  type,
  version: 1,
  messageId: "0190f4a0-0000-7000-8000-000000000001",
  environment: "test",
  enqueuedAt,
  payload: {},
});

/** The value of one series of the registry's text, or undefined when it is not there. */
function value(registry: Registry, series: string): number | undefined {
  const line = registry
    .render()
    .split("\n")
    .find((l) => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
}

describe("countJobs", () => {
  it("counts each outcome of the queue under the type of its job", async () => {
    const registry = new Registry();
    const counter = countJobs("messages", registry);
    const run = counter.handler(async () => {});
    await run(job("message.parse"), client, delivery("1"));
    await run(job("message.map"), client, delivery("2"));
    await run(job("message.map"), client, delivery("3"));
    counter.outcome({ msgId: "1", result: "done" });
    counter.outcome({
      msgId: "2",
      result: "retry",
      delaySeconds: 5,
      error: "busy",
      errorName: "Error",
    });
    counter.outcome({ msgId: "3", result: "dead", error: "gone", errorName: "Error" });

    const jobs = 'libredi_jobs_total{queue="messages",type=';
    expect(value(registry, `${jobs}"message.parse",outcome="succeeded"}`)).toBe(1);
    expect(value(registry, `${jobs}"message.map",outcome="retried"}`)).toBe(1);
    expect(value(registry, `${jobs}"message.map",outcome="dead_lettered"}`)).toBe(1);
  });

  it("counts a job dead-lettered before its handler ran as of an unknown type", () => {
    const registry = new Registry();
    const counter = countJobs("worker_events", registry);
    counter.outcome({ msgId: "9", result: "dead", error: "poison", errorName: "Error" });
    expect(
      value(
        registry,
        'libredi_jobs_total{queue="worker_events",type="unknown",outcome="dead_lettered"}',
      ),
    ).toBe(1);
  });

  it("does not count a job handed back or lost to another worker", async () => {
    const registry = new Registry();
    const counter = countJobs("messages", registry);
    await counter.handler(async () => {})(job("message.parse"), client, delivery("4"));
    counter.outcome({ msgId: "4", result: "lost" });
    counter.outcome({ msgId: "5", result: "released" });
    expect(registry.render()).not.toMatch(/^libredi_jobs_total\{/m);
  });

  it("times the handler, and the wait since the job was sent, even when the handler throws", async () => {
    const registry = new Registry();
    const counter = countJobs("messages", registry);
    const failing = counter.handler(async () => {
      throw new Error("boom");
    });
    await expect(failing(job("message.parse"), client, delivery("6"))).rejects.toThrow("boom");
    const labels = '{queue="messages",type="message.parse"}';
    expect(value(registry, `libredi_job_duration_seconds_count${labels}`)).toBe(1);
    expect(value(registry, `libredi_job_wait_seconds_count${labels}`)).toBe(1);
    // Sent two seconds ago: past the bucket of one second, within the one of 2.5.
    expect(
      value(
        registry,
        'libredi_job_wait_seconds_bucket{queue="messages",type="message.parse",le="1"}',
      ),
    ).toBe(0);
    expect(
      value(
        registry,
        'libredi_job_wait_seconds_bucket{queue="messages",type="message.parse",le="2.5"}',
      ),
    ).toBe(1);
  });

  it("registers the metrics as the job tracker of service-kit does, so both can share a registry", async () => {
    const { createJobTracker } = await import("@libredi/service-kit");
    const registry = new Registry();
    countJobs("messages", registry);
    expect(() => createJobTracker({ service: "worker", registry })).not.toThrow();
  });
});

describe("watchQueues", () => {
  it("sets the depth and the oldest job of each queue, and connects again after a failure", async () => {
    const registry = new Registry();
    const stop = new AbortController();
    const logs: Record<string, unknown>[] = [];
    let connections = 0;
    let reads = 0;
    const sql: string[] = [];
    const watching = watchQueues({
      registry,
      queues: ["messages", "worker_events"],
      intervalMs: 1,
      signal: stop.signal,
      log: (entry) => logs.push(entry),
      connect: async () => {
        connections++;
        return {
          end: async () => {},
          query: async <R>(text: string) => {
            sql.push(text);
            reads++;
            // The second read of the first connection fails: the database went away.
            if (connections === 1 && reads === 2) throw new Error("connection terminated");
            if (reads >= 6) stop.abort();
            return { rows: [{ depth: "4", oldest: 42.5 }] as R[] };
          },
        };
      },
    });
    await watching;
    expect(connections).toBe(2);
    expect(logs).toEqual([
      expect.objectContaining({ level: "warn", msg: "cannot read the queues for the metrics" }),
    ]);
    expect(sql.some((text) => text.includes("FROM pgmq.q_worker_events"))).toBe(true);
    expect(value(registry, 'libredi_queue_depth{queue="messages"}')).toBe(4);
    expect(value(registry, 'libredi_queue_oldest_message_age_seconds{queue="worker_events"}')).toBe(
      42.5,
    );
  });

  it("refuses a queue name that is not one", async () => {
    await expect(
      watchQueues({
        queues: ["messages; DROP TABLE x"],
        intervalMs: 1,
        signal: new AbortController().signal,
        log: () => {},
        connect: async () => {
          throw new Error("not reached");
        },
      }),
    ).rejects.toThrow("is not a queue name");
  });
});
