/*
 * One worker replica of the chaos test (chaos.ts): consumes the queue `chaos` on a real PostgreSQL,
 * recording the effect of each job in the transaction that removes it, until it is stopped with
 * SIGTERM (it then finishes its job and hands the others back) or killed with SIGKILL.
 *
 *   LIBREDI_CHAOS_DATABASE_URL=postgres://... node chaos/consumer.ts
 */
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { consume, type SqlClient } from "../src/queue.ts";
import { CHAOS_QUEUE, chaosTypes, LEASE_SECONDS } from "./shared.ts";

const url = process.env["LIBREDI_CHAOS_DATABASE_URL"];
if (url === undefined) throw new Error("LIBREDI_CHAOS_DATABASE_URL is not set");

const client = new pg.Client({ connectionString: url });
const heartbeat = new pg.Client({ connectionString: url });
await client.connect();
await heartbeat.connect();

const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());

// The connections of pg are SqlClients: the cast only narrows the generic signature.
await consume(
  client as unknown as SqlClient,
  chaosTypes,
  CHAOS_QUEUE,
  async (job, tx, delivery) => {
    // Long enough that a kill often lands in the middle of a transaction.
    await sleep(Math.floor(Math.random() * 40));
    await tx.query("INSERT INTO chaos_effects (message_id, attempt, pid) VALUES ($1, $2, $3)", [
      job.messageId,
      delivery.attempt,
      process.pid,
    ]);
  },
  {
    signal: stop.signal,
    visibilitySeconds: LEASE_SECONDS,
    batch: 4,
    idleMs: 100,
    heartbeat: heartbeat as unknown as SqlClient,
    retry: { maxAttempts: 1000 },
  },
);
await Promise.all([client.end(), heartbeat.end()]);
