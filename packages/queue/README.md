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
await client.query("SELECT api.record_transition(...)");
await sendJob(client, types, "parse", job);
await client.query("COMMIT");

// A worker: read, handle, remove, in one transaction per job.
const outcomes = await processJobs(client, types, "parse", async (job, tx, { attempt }) => {
  // tx is the client, in the transaction that removes the job: what is written here, and the
  // next jobs sent here, commit with that removal.
  if (cannotEverWork) throw new PermanentError("the mapping refuses this order");
});

// Once the cause is fixed: dead letters back to their queue.
await redrive(client, "parse", { select: (letter) => letter.error.name === "Error" });
```

## Behaviour

| Case | What happens |
| --- | --- |
| A job sent that does not follow the envelope or the schema of its type and version | `sendJob` throws an `InvalidJobError` with the problems; nothing reaches the queue |
| The handler succeeds | The job is deleted (or archived, `done: "archive"`) in the handler's transaction |
| The handler throws | Its writes are rolled back; the job comes back after a delay of 5 s, then 10, 20, 40... up to 1 hour, ±20 % at random so that failed jobs do not all come back together (`retry`) |
| The handler throws a `PermanentError`, or the attempts run out (5 by default) | The job goes to the dead-letter queue `<queue>_dead`, with the queue, the attempts, the time and the error |
| A job read that is not valid (sent by hand, an old version nobody reads) | Dead-lettered without being handled: it will never become valid |
| The worker dies or takes longer than `visibilitySeconds` (30 s) | pgmq makes the job visible again: delivery is at least once, so handlers are idempotent |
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
letters chosen, and a property of the backoff.
