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

// Half the replicas have no heartbeat and are sometimes slower than the lease: another replica
// then reads their job, and the fence must keep their late commit from applying it a second time.
const careless = Math.random() < 0.5;
let lost = 0;

const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());

// The connections of pg are SqlClients: the cast only narrows the generic signature.
await consume(
  client as unknown as SqlClient,
  chaosTypes,
  CHAOS_QUEUE,
  async (job, tx, delivery) => {
    // Long enough that a kill often lands in the middle of a transaction.
    await sleep(
      careless && Math.random() < 0.03
        ? (LEASE_SECONDS + 0.6) * 1000
        : Math.floor(Math.random() * 40),
    );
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
    ...(careless ? {} : { heartbeat: heartbeat as unknown as SqlClient }),
    onOutcome: (outcome) => {
      if (outcome.result === "lost") lost++;
    },
    retry: { maxAttempts: 1000 },
  },
);
if (lost > 0)
  await client.query("INSERT INTO chaos_lost (pid, n) VALUES ($1, $2)", [process.pid, lost]);
await Promise.all([client.end(), heartbeat.end()]);
