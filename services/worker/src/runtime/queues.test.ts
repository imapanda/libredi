import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import { Claims, type SqlClient } from "@libredi/queue";
import { buffersOfClaim } from "@libredi/queue/testing";
import { Registry } from "@libredi/service-kit";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  EVENTS_QUEUE,
  MESSAGES_QUEUE,
  RETENTION_QUEUE,
  SCHEDULES_QUEUE,
} from "../pipeline/jobs.ts";
import { watchQueues } from "./metrics.ts";

/*
 * The gauges of the worker's queues (#453), read as libredi_worker on the queues of packages/db, so
 * that a missing grant fails here. Skipped without LIBREDI_TEST_DATABASE_URL
 * (scripts/test-database.sh sets it).
 */

describe.skipIf(TEST_DATABASE_URL === "")("watchQueues on PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
  }, 30_000);
  afterAll(async () => {
    await owner?.end();
    await database?.drop();
  });

  it("reads the jobs waiting in the worker's queues, and how long the first has been ready", async () => {
    // Two jobs that can be taken for a minute, sent an hour ago, and one that waits for its retry.
    await owner.query("SELECT pgmq.send($1, '{}'::jsonb) FROM generate_series(1, 3)", [
      MESSAGES_QUEUE,
    ]);
    await owner.query(
      `UPDATE pgmq.q_${MESSAGES_QUEUE}
        SET vt = now() - interval '1 minute', enqueued_at = now() - interval '1 hour'`,
    );
    await owner.query(
      `UPDATE pgmq.q_${MESSAGES_QUEUE} SET vt = now() + interval '1 hour'
        WHERE msg_id = (SELECT max(msg_id) FROM pgmq.q_${MESSAGES_QUEUE})`,
    );

    const registry = new Registry();
    const stop = new AbortController();
    const logs: Record<string, unknown>[] = [];
    // The worker's shared pool, as its login role: a missing grant on any queue fails the read.
    const shared = new pg.Pool({
      connectionString: database.url,
      options: "-c role=libredi_worker",
      max: 2,
    });
    const queues = [MESSAGES_QUEUE, EVENTS_QUEUE, SCHEDULES_QUEUE, RETENTION_QUEUE];
    try {
      await watchQueues({
        registry,
        queues,
        intervalMs: 1,
        signal: stop.signal,
        log: (entry) => logs.push(entry),
        database: {
          query: async <R>(text: string, values?: unknown[]) => {
            const result = await shared.query(text, values);
            // One round of every queue is enough.
            if (values?.[0] === RETENTION_QUEUE) stop.abort();
            return { rows: result.rows as R[] };
          },
        },
      });
    } finally {
      await shared.end();
    }
    expect(logs).toEqual([]);
    const text = registry.render();
    expect(text).toContain(`libredi_queue_depth{queue="${MESSAGES_QUEUE}"} 2\n`);
    for (const queue of [EVENTS_QUEUE, SCHEDULES_QUEUE, RETENTION_QUEUE]) {
      expect(text).toContain(`libredi_queue_depth{queue="${queue}"} 0\n`);
    }
    const age = Number(
      /libredi_queue_oldest_message_age_seconds\{queue="messages"\} ([0-9.]+)/.exec(text)?.[1],
    );
    expect(age).toBeGreaterThanOrEqual(59);
    expect(age).toBeLessThan(120);
  });

  it.each([MESSAGES_QUEUE, EVENTS_QUEUE, SCHEDULES_QUEUE, RETENTION_QUEUE])(
    "takes a job of %s in a few pages with its own role, whatever waits before it",
    async (queue) => {
      await owner.query(
        `INSERT INTO pgmq.q_${queue} (vt, read_ct, last_read_at, headers, message)
        SELECT now() + interval '1 hour', g % 2, CASE WHEN g % 2 = 1 THEN now() END,
          jsonb_build_object('x-pgmq-group', 'down'), '{}'
        FROM generate_series(1, 20000) g`,
      );
      await owner.query("SELECT pgmq.send($1, '{}'::jsonb)", [queue]);
      const worker = new pg.Client({
        connectionString: database.url,
        options: "-c role=libredi_worker",
      });
      await worker.connect();
      try {
        const client = worker as unknown as SqlClient;
        // The indexes of the migrations are the ones the claims walk: with another expression, or
        // none, PostgreSQL would read the table.
        expect(await buffersOfClaim(client, queue)).toBeLessThan(150);
        expect(await new Claims().take(client, queue, 60, 1)).toHaveLength(1);
      } finally {
        await worker.end();
      }
    },
  );
});
