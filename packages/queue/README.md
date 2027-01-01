# @libredi/queue

Jobs on [pgmq](https://github.com/pgmq/pgmq) queues, used through their SQL API as
[ADR 10](../../docs/adr/0010-service-boundaries-and-communication.md) decides: sends checked against
the job schemas of [`contracts/jobs`](../../contracts/jobs), handlers that run in one transaction
with the removal of their job, retries with backoff, a dead-letter queue and redrive. It works
with any PostgreSQL client that has `query(text, values)` on one connection: `pg.Client`, a
`pg.PoolClient`, or PGlite.

```ts
import { JobTypes, PermanentError, processJobs, redrive, sendJob } from "@libredi/queue";

const types = new JobTypes([{ type: "message.parse", version: 1, payloadSchema }]);

// In the transaction of the state change that triggers it: both commit, or neither.
await client.query("BEGIN");
await client.query("SELECT api.try_transition(...)");
await sendJob(client, types, "parse", job);
await client.query("COMMIT");

// A worker: read, handle, remove, in one transaction per job.
const outcomes = await processJobs(client, types, "parse", async (job, tx, { attempt }) => {
  // tx is the client, in the transaction that removes the job: what is written here, and the
  // next jobs sent here, commit with that removal.
  if (cannotEverWork) throw new PermanentError("the mapping refuses this order");
});

// Once the cause is fixed: dead letters back to their queue.
await redrive(client, "parse", { select: (letter) => letter.reason.startsWith("Error:") });
```

## Behaviour

| Case | What happens |
| --- | --- |
| A job sent that does not follow the envelope or the schema of its type and version | `sendJob` throws an `InvalidJobError` with the problems; nothing reaches the queue |
| A job whose `messageId` does not match its type | `messageId` is optional in the envelope: a job type says whether it needs one (`messageId: "required"`, the default, for a job about a message) or takes none (`"none"`, for a job about no message, such as a scheduled job). A job of the first kind without one, or of the second with one, is refused as not valid; `isMessageJob(job)` tells them apart |
| The handler succeeds | The job is deleted (or archived, `done: "archive"`) in the handler's transaction |
| The handler throws | Its writes are rolled back; the job comes back after a delay of 5 s, then 10, 20, 40... up to 1 hour, ±20 % at random so that failed jobs do not all come back together (`retry`) |
| The handler throws a `PermanentError`, or the attempts run out (5 by default) | The job goes to the dead-letter queue `<queue>_dlq` as the letter `{id, message, reason, attempts}`, the same queue and letter as the Go connectors (#300); the letter is sent and the job deleted in one transaction (the letter keeps it). The letter follows `contracts/jobs/dead-letter.schema.json`; its `id`, like every job id here (`msgId`, `sendJob`), is pgmq's `bigint` as a string, so that no digit is lost past 2^53 |
| `onDeadLetter(client, letter)` (an option of `processJobs` and `consume`) | Called whenever a job is dead-lettered (a permanent failure, the last attempt, a poison job, a job that is not valid), in the transaction that sends the letter and removes the job, before the letter is sent: what it records commits with them. It runs in a savepoint: if it throws, its writes are rolled back and the job is dead-lettered all the same, never left in the queue because of the hook. The worker uses it to fail the message of a pipeline job given up |
| A **poison** job: read more than `maxAttempts` times without finishing (its worker died each time, so no failure was recorded) | Dead-lettered without being run again |
| The handler throws an `UnavailableError`: what the job needs is down (a service that does not answer, a full disk), and any other job would meet the same | The job waits, and the attempt is **not** counted (`deferred`): as long as the outage has lasted (`downForSeconds` of the error, which an `Outage` measures; the job's own age when it is not given), from 5 s up to 5 minutes, until it is 3 days old (`unavailableForSeconds`); after that the attempts count, and run out as for any failure. An outage of an hour, or of a weekend, gives up no job, and every job goes on within 5 minutes of the end of it |
| A handler past `timeoutMs` (5 minutes) that stops when it is told to (`delivery.signal`) within `graceMs` (10 s) | Its job alone fails, with a `JobTooLongError`, and is tried again like any failure; the worker goes on |
| A handler past `timeoutMs` that does not stop | `processJobs` throws a `JobTimeoutError` without another query on that connection, which the handler may still be using: the service exits, its transaction rolls back with its connection, and the job comes back when its lease ends. Checked on PostgreSQL with a handler stuck in `pg_sleep` (`src/postgres.test.ts`, run by `scripts/chaos-queue.sh`) |
| A job read that is not valid (sent by hand, an old version nobody reads) | Dead-lettered without being handled: it will never become valid |
| The worker dies or takes longer than `visibilitySeconds` (30 s), its **lease** | Its transaction is rolled back with its connection, and pgmq makes the job visible again when the lease ends: another worker takes it, as attempt 2. Delivery is at least once, so handlers are idempotent |
| A handler that may take longer than the lease | Pass `heartbeat`, a second connection: the lease is pushed back by `visibilitySeconds` every third of it while the handler runs, and stopped when it ends. A heartbeat that fails (a network blip) is tried again at the next tick; after 3 failures in a row (`HEARTBEAT_TRIES`, a whole lease), the handler is told to stop and the job comes back when its lease ends. A push that changes nothing means another worker has read the job: the lease is lost, and the handler is told to stop (`delivery.signal`, a `LeaseLostError`) |
| A worker whose lease ended and whose job another worker read (**fencing**) | Every change it makes to the job (removal, archive, retry delay, release, heartbeat, dead letter) names the attempt it read (`read_ct`) and changes nothing for a later attempt. Its removal then removes nothing, its transaction rolls back (outcome `lost`): the effect of a job is committed once. The statements go to the queue's tables directly, which `api.grant_queue` gives to consumers (#237), since pgmq's functions take the id only |
| The worker is stopped (`signal` aborted, from SIGTERM) | It reads no more jobs, finishes the job in hand, and hands the other jobs it had read back at once (`released`), rather than when their leases end. A released job keeps the read it was given in its attempts |
| `consume` | Loops on `processJobs` until the signal is aborted, waiting `idleMs` (1 s) when the queue is empty, and returns at once when stopped during that wait. A failure of the database is thrown: the service exits and is restarted |
| `redrive` | Moves dead letters (all, or those `select` chooses) back to their queue as new jobs, one transaction each, so a letter is either back or still dead |

- **One transaction per job.** The handler gets the client inside the transaction that removes its
  job, so that "the state changed and the next job was sent" and "this job is done" commit
  together. A handler that fails leaves no trace but the retry.
- **Deleted by default, not archived.** pgmq archives keep every payload for ever, and were the
  largest item of the load test (`docs/research/pgmq-load-test.md`, finding 4); the history of a
  message is in its transitions.
- **Queues are created by migrations** (`createQueue` makes the queue and its dead-letter queue),
  as the owner of the database, and granted to the services that use them. Services do not create
  queues.
- **No driver here.** The package depends on no PostgreSQL client, so that the worker, the api and
  the tests choose theirs. The redrive command of the operator (`libredi-worker redrive <queue>`)
  belongs to the worker service, which has the connection; it calls `redrive`.

## Tests

`pnpm --filter @libredi/queue test` runs on PGlite, PostgreSQL 18 compiled to WebAssembly, in the
process: no container. pgmq is installed from its SQL file, the one
[`infra/postgres`](../../infra/postgres/Dockerfile) installs: its URL and checksum are constants of
`src/testing.ts`, which a test checks against that Dockerfile; the file is downloaded once per test
process, checked, and kept in memory (nothing is written to disk). The tests cover
the schemas of jobs, a send rolled back with its transaction, a handler's writes committed with the
removal of its job or rolled back with its failure, the delays of the retries, the dead-letter
queue after the last attempt, a permanent failure, a job that is not valid, a redrive of the dead
letters chosen, fencing (a worker whose job another one read keeps nothing, and cannot release
it), a poison job, a handler past its time limit, a heartbeat that finds its lease lost, a property
of the backoff, and leases: the job of a worker killed after reading it is taken by another once
its lease ends, a stopped worker finishes its job and hands the others back, `consume` returns at
once when stopped, and the heartbeat pushes the lease and stops with the handler.

## Chaos test

`scripts/chaos-queue.sh` (and the CI job `Queue chaos`, when the queue, its database image or the
script change) runs replicas of a worker (`chaos/consumer.ts`, each a process with its own
connections and a heartbeat) on a real PostgreSQL with pgmq, while `chaos/chaos.ts` sends 3,000
jobs and, every 150 to 400 ms, kills a replica (SIGKILL), stops one (SIGTERM), starts one, or
removes one, between 2 and 6 replicas. Each job's effect is a row written in the transaction that
removes the job, and the table has no unique key, so a job applied twice shows instead of being
refused. When every job has had its effect, the test fails if one is lost, applied twice, left in
the queue or dead-lettered, or if no replica was killed.

Half the replicas have no heartbeat and make 3 % of their jobs last longer than the lease: another
replica then reads those jobs, and the late commit of the slow one must be refused.

A typical run: 3,000 jobs in 25 to 30 s, 70 to 90 replicas started, 30 to 50 killed, 30 to 40
stopped, 120 to 190 jobs handled again, 5 to 20 late commits refused by the fence (counted on the
replicas stopped cleanly only); nothing lost or applied twice. It is shown to catch what it is for:
writing the effect on another connection than the job's transaction gives a job applied twice in a
run of 2,000, and deleting with `pgmq.delete` without checking that this worker removed the job
(as before fencing) gives 15 jobs applied twice in a run of 3,000.
