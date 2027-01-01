import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * The queues as the migrations leave them, for their consumers' claims and for the services that
 * send to them. Skipped without LIBREDI_TEST_DATABASE_URL (scripts/test-database.sh sets it).
 */

/** Who sends to the queues whose consumers are woken (0013, 0032). */
const SENDERS = [
  ["libredi_api", "messages"],
  ["libredi_connectors", "worker_events"],
  ["libredi_worker", "connectors_deliver"],
] as const;

describe.skipIf(TEST_DATABASE_URL === "")("the queues of the migrations", () => {
  let database: TestDatabase;
  let pool: pg.Pool;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    pool = new pg.Pool({ connectionString: database.url, max: 8 });
  }, 30_000);
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  // The transactions a test left open when it failed.
  const open = new Set<pg.PoolClient>();
  afterEach(async () => {
    for (const client of open) {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
    open.clear();
  });
  /** A transaction of a service, which fails rather than wait for a lock. */
  const begin = async (role: string) => {
    const client = await pool.connect();
    open.add(client);
    await client.query("BEGIN");
    await client.query(`SET LOCAL ROLE ${role}`);
    await client.query("SET LOCAL lock_timeout = '1s'");
    return {
      query: (text: string, values?: unknown[]) => client.query(text, values),
      end: async (how: "COMMIT" | "ROLLBACK") => {
        await client.query(how);
        open.delete(client);
        client.release();
      },
    };
  };
  const send = (queue: string): [string, string[]] => [
    "SELECT pgmq.send($1, '{}'::jsonb)",
    [queue],
  ];
  /** What a listener of a queue is told while `during` runs, and shortly after. */
  const notified = async (queue: string, during: () => Promise<void>): Promise<number> => {
    const listener = new pg.Client(database.url);
    await listener.connect();
    let count = 0;
    listener.on("notification", () => count++);
    try {
      await listener.query(`LISTEN "pgmq.q_${queue}.INSERT"`);
      await during();
      // What was committed before this statement is delivered with its answer.
      await listener.query("SELECT 1");
      await new Promise((resolve) => setTimeout(resolve, 50));
      return count;
    } finally {
      await listener.end();
    }
  };
  /** How often the consumers of a queue are told, as if none had been for an hour. */
  const interval = (queue: string, ms: number) =>
    pool.query(
      `INSERT INTO pgmq.notify_insert_throttle VALUES ($1, $2, now() - interval '1 hour')
        ON CONFLICT (queue_name) DO UPDATE SET
          throttle_interval_ms = EXCLUDED.throttle_interval_ms,
          last_notified_at = EXCLUDED.last_notified_at`,
      [queue, ms],
    );

  it.each(SENDERS)(
    "lets a service send to a queue while another's transaction that sent to it goes on (%s, %s)",
    async (role, queue) => {
      await interval(queue, 100);
      const long = await begin(role);
      await long.query(...send(queue));
      // The first goes on for minutes (a mapping, a sweep of alerts): the others do not wait for it.
      for (let i = 0; i < 3; i++) {
        const other = await begin(role);
        await other.query(...send(queue));
        await other.end("COMMIT");
      }
      await long.end("COMMIT");
    },
  );

  it.each(SENDERS)(
    "wakes the consumers when the transaction that sent the job commits, not before (%s, %s)",
    async (role, queue) => {
      await interval(queue, 100);
      const sender = await begin(role);
      expect(
        await notified(queue, async () => {
          await sender.query(...send(queue));
        }),
      ).toBe(0);
      expect(await notified(queue, () => sender.end("COMMIT"))).toBe(1);
    },
  );

  it("wakes them once per interval, however many jobs are sent", async () => {
    await interval("messages", 600_000);
    const count = await notified("messages", async () => {
      for (let i = 0; i < 5; i++) {
        const sender = await begin("libredi_api");
        await sender.query(...send("messages"));
        await sender.query(...send("messages"));
        await sender.end("COMMIT");
      }
    });
    expect(count).toBe(1);
  });

  it("does not wait for a transaction that is being committed with its notification", async () => {
    await interval("messages", 100);
    const committing = await pool.connect();
    try {
      await committing.query("BEGIN");
      await committing.query(
        "SELECT FROM pgmq.notify_insert_throttle WHERE queue_name = 'messages' FOR UPDATE",
      );
      const sender = await begin("libredi_api");
      await sender.query(...send("messages"));
      await sender.end("COMMIT");
    } finally {
      await committing.query("ROLLBACK");
      committing.release();
    }
  });

  it("looks once per transaction at whether to wake them, however many jobs it sent", async () => {
    await interval("messages", 0); // each look would notify
    const sender = await begin("libredi_api");
    // What this connection has updated, the transactions before this one included.
    const updates = async (): Promise<number> =>
      (
        await sender.query(
          "SELECT pg_stat_get_xact_tuples_updated('pgmq.notify_insert_throttle'::regclass)::int AS n",
        )
      ).rows[0].n;
    const before = await updates();
    await sender.query("SELECT pgmq.send('messages', '{}'::jsonb) FROM generate_series(1, 2000)");
    await sender.query("SET CONSTRAINTS ALL IMMEDIATE"); // as the commit does
    expect((await updates()) - before).toBe(1);
    await sender.end("COMMIT");
  });

  it("still wakes them after a crash, which empties pgmq's table of notifications", async () => {
    await pool.query("TRUNCATE pgmq.notify_insert_throttle");
    const count = await notified("messages", async () => {
      for (let i = 0; i < 3; i++) {
        const sender = await begin("libredi_api");
        await sender.query(...send("messages"));
        await sender.end("COMMIT");
      }
    });
    expect(count).toBeGreaterThanOrEqual(1);
    const { rows } = await pool.query(
      "SELECT queue_name, throttle_interval_ms FROM pgmq.notify_insert_throttle",
    );
    expect(rows).toEqual([{ queue_name: "messages", throttle_interval_ms: 100 }]);
  });

  it("prepares every queue that has a consumer: a migration that creates one calls api.prepare_queue", async () => {
    const { rows } = await pool.query<{ queue: string; indexes: string[]; options: string[] }>(
      `SELECT m.queue_name AS queue, c.reloptions AS options,
          array(SELECT i.indexrelid::regclass::text FROM pg_index i
            WHERE i.indrelid = c.oid ORDER BY 1) AS indexes
        FROM pgmq.meta m JOIN pg_class c ON c.oid = format('pgmq.%I', 'q_' || m.queue_name)::regclass
        WHERE m.queue_name NOT LIKE '%\\_dlq' ORDER BY 1`,
    );
    expect(rows.map((row) => row.queue)).toContain("messages");
    for (const { queue, indexes, options } of rows) {
      expect(indexes, queue).toEqual([
        `pgmq.q_${queue}_fresh_idx`,
        `pgmq.q_${queue}_pkey`,
        `pgmq.q_${queue}_read_idx`,
      ]);
      expect(options, queue).toEqual([
        "autovacuum_vacuum_scale_factor=0",
        "autovacuum_vacuum_threshold=1000",
        "vacuum_index_cleanup=on",
      ]);
    }
  });

  it("keeps the preparation of queues and the trigger's function to the migrations", async () => {
    const { rows } = await pool.query<{ may: boolean }>(
      `SELECT has_function_privilege(role, f, 'EXECUTE') AS may
        FROM unnest(ARRAY['libredi_api', 'libredi_worker', 'libredi_connectors']) AS role,
          unnest(ARRAY['api.prepare_queue(text)', 'api.notify_queue_listeners()']) AS f`,
    );
    expect(rows.map((row) => row.may)).toEqual(Array(6).fill(false));
  });
});
