# @libredi/queue

Jobs on [pgmq](https://github.com/pgmq/pgmq) queues, used through SQL as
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
// The group says whose job it is: the groups of a queue are served in turn.
await sendJob(client, types, "parse", job, { group: partnerId });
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
| `onDeadLetter(client, letter)` (an option of `processJobs` and `consume`) | Called whenever a job is dead-lettered (a permanent failure, the last attempt, a poison job, a job that is not valid), in the transaction that sends the letter and removes the job, before the letter is sent: what it records commits with them. It runs in a savepoint: if it throws, its writes are rolled back and the job is dead-lettered all the same, never left in the queue because of the hook; the outcome then says why (`hookFailed`), which the worker logs at error with the message's id. A statement of the hook that lasts more than 30 s (a lock nobody gives back) fails it too. The worker uses it to fail the message of a pipeline job given up |
| A **poison** job: read more than `maxAttempts` times without finishing (its worker died each time, so no failure was recorded) | Dead-lettered without being run again |
| The handler throws an `UnavailableError`: what the job needs is down (a service that does not answer, a full disk), and any other job would meet the same | The job waits, and the attempt is **not** counted (`deferred`): as long as the outage has lasted (`downForSeconds` of the error, which an `Outage` measures; the job's own age when it is not given), from 5 s up to 5 minutes, until it is 3 days old (`unavailableForSeconds`); after that the attempts count, and run out as for any failure. An outage of an hour, or of a weekend, gives up no job, and every job goes on within 5 minutes of the end of it |
| A handler past `timeoutMs` (5 minutes) that stops when it is told to (`delivery.signal`) within `graceMs` (10 s) | Its job alone fails, with a `JobTooLongError`, and is tried again like any failure; the worker goes on |
| A handler past `timeoutMs` that does not stop | `processJobs` throws a `JobTimeoutError` without another query on that connection, which the handler may still be using: the service exits, its transaction rolls back with its connection, and the job is ready again at once (the run is counted through `heartbeat`, the other connection; without one, the job comes back when its lease ends). After 2 such runs (`MAX_TIMEOUTS`), whatever the retry policy, it is dead-lettered without being run again: each one costs minutes and a replica, with the jobs of other partners it has in hand. The jobs of its batch that were not started are handed back at once. The error's `code` is `JOB_TIMEOUT`, or `JOB_TIMEOUT_NOT_COUNTED` when the other connection did not answer within 5 s. Checked on PostgreSQL with a handler stuck in `pg_sleep` (`src/postgres.test.ts`, run by `scripts/chaos-queue.sh`) |
| A job read that is not valid (sent by hand, an old version nobody reads) | Dead-lettered without being handled: it will never become valid |
| The worker dies or takes longer than `visibilitySeconds` (30 s), its **lease** | Its transaction is rolled back with its connection, and the job is visible again when the lease ends: another worker takes it, as attempt 2. Delivery is at least once, so handlers are idempotent |
| A worker dies with several jobs in hand (a **batch**, or several consumers in one process) | Each comes back once its lease ends, and is then taken alone, with a lease of random length, from one to two times `visibilitySeconds`. So the one that killed the worker, if one did, comes back at another moment than the others and runs out of attempts by itself (#903) |
| A job of a batch whose lease has run down by a third or more while the ones before it ran | Its lease is renewed before it starts; when another worker has read it meanwhile, it is not run (`lost`) |
| A handler that may take longer than the lease | Pass `heartbeat`, a second connection: the lease is pushed back by `visibilitySeconds` (up to twice as long, at random, for a job read before) every third of it while the handler runs, and stopped when it ends. A heartbeat that fails (a network blip), or has no answer by the next tick, is tried again; after 3 failures in a row (`HEARTBEAT_TRIES`, a whole lease), the handler is told to stop and the job comes back when its lease ends. A push that changes nothing means another worker has read the job: the lease is lost, and the handler is told to stop (`delivery.signal`, a `LeaseLostError`) |
| A worker whose lease ended and whose job another worker read (**fencing**) | Every change it makes to the job (removal, archive, retry delay, release, heartbeat, dead letter) names the attempt it read (`read_ct`) and changes nothing for a later attempt. Its removal then removes nothing, its transaction rolls back (outcome `lost`): the effect of a job is committed once. The statements go to the queue's tables directly, which `api.grant_queue` gives to consumers (#237), since pgmq's functions take the id only |
| The worker is stopped (`signal` aborted, from SIGTERM) | It reads no more jobs, finishes the job in hand, and hands the other jobs it had read back at once (`released`), rather than when their leases end. A released job is as if it had not been read: the attempt is not counted, and it takes its place again |
| `consume` | Loops on `processJobs` until the signal is aborted, waiting `idleMs` (1 s) when the queue is empty, and returns at once when stopped during that wait. A failure of the database is thrown: the service exits and is restarted |
| `redrive` (`src/redrive.ts`) | Moves dead letters (all, or those `select` chooses) back to their queue as new jobs, the oldest first, by pages of 500, each in one transaction: a letter is either back or still dead, and each is looked at once. `perMinute` spreads the moment they are ready. Operators use `scripts/dead-letters.sh`, which also knows what became of the messages |

- **Taking a job costs a few pages, whatever waits** (`src/claims.ts`). `pgmq.read` takes jobs by id:
  it goes through every job that is not ready before one that is. With a million deliveries waiting
  for a partner that is down, one claim read 68,011 pages, against 47 here. The claim is a
  statement of ours on pgmq's table, by two indexes that replace pgmq's index on `vt`
  (`queueIndexes`, `api.prepare_queue` in the migrations); `read_ct` is the fence, as with pgmq.
  While PostgreSQL cannot remove the rows of the jobs done, because an old transaction runs (the
  dump of a backup), a consumer whose claim took more than 25 ms looks where the jobs begin and
  starts its next claims there, for 20 times what that took and 10 s at most: a job that appears
  before that place meanwhile, its sender late to commit, waits until then at the latest.
- **The groups of a queue are served in turn** (`group` of `sendJob`, in pgmq's own header
  `x-pgmq-group`): each claim of a consumer takes the oldest ready job of the next group, so a job
  waits for at most one job of each other group per consumer before the first of its group is
  taken, not for the 100,000 of another partner. With a batch, a claim takes up to `batch` jobs,
  from the next group first. The jobs sent without a group make one group together. Who
  they are for: the partner on `messages` (`<environment>/<partner id>`; for a file whose partner
  is not known, `<environment>/endpoint/<id>` at the intake, then `<environment>/flow/<id>`), the
  endpoint on `connectors_deliver` and `worker_events` (`<environment>/<endpoint>`) (#811). `consume`
  remembers the last group served; a caller of `processJobs` keeps a `Claims` from a call to the
  next (`claims`).
- **The state of a queue** (`queueState(client, queue, { cap, group })`, on `api.queue_state` of
  `packages/db`): the jobs ready now, and how long the one ready the longest has waited, for the
  whole queue or for one group. A producer reads it before it adds to a queue that does not
  drain, even one that may only send to it. It counts up to `cap` (10,000), then gives
  PostgreSQL's estimate and says so (`estimated`). A million jobs that wait cost it about 3,600
  pages over 500 groups, and one group about 100: look at the partner first. The estimate is of
  the whole table, jobs that wait for their time included: refuse a file on the count of its group or
  on the age, never on an estimate. Keep the answer a second or more rather than ask for each file.
- **The jobs read before have a line of their own**: a retry that is due, or the job of a worker that
  died, is taken by turns with the jobs never read, at the latest a second after it is ready. It
  does not wait behind a backlog again, and a storm of retries takes half of the claims at most.
- **One transaction per job.** The handler gets the client inside the transaction that removes its
  job, so that "the state changed and the next job was sent" and "this job is done" commit
  together. A handler that fails leaves no trace but the retry.
- **Deleted by default, not archived.** pgmq archives keep every payload for ever, and were the
  largest item of the load test (finding 4 of
  [#201](https://github.com/imapanda/libredi/pull/201)); the history of a
  message is in its transitions.
- **Queues are created by migrations**, as the owner of the database, with `pgmq.create` then
  `api.prepare_queue` (the indexes and the autovacuum settings of a consumed queue), and granted to
  the services that use them. Services do not create queues; `createQueue` does the same for tests.
- **No driver here.** The package depends on no PostgreSQL client, so that the worker, the api and
  the tests choose theirs.

## Tests

`pnpm --filter @libredi/queue test` runs on PGlite, PostgreSQL 18 compiled to WebAssembly, in the
process: no container. pgmq is installed from its SQL file, the one
[`infra/postgres`](../../infra/postgres/Dockerfile) installs: its URL and checksum are constants of
`src/testing.ts`, which a test checks against that Dockerfile; the file is downloaded once per test
process, checked, and kept in memory (nothing is written to disk). The tests cover
the schemas of jobs, a send rolled back with its transaction, a handler's writes committed with the
removal of its job or rolled back with its failure, the delays of the retries, the dead-letter
queue after the last attempt, a permanent failure, a job that is not valid, a redrive of the dead
letters chosen, the claims (`src/claims.test.ts`: the pages one reads while 20,000 jobs wait for
their time, the turns between groups and between new and read jobs, a batch whose worker is killed),
fencing (a worker whose job another one read keeps nothing, and cannot release it), a poison job, a
handler past its time limit, a heartbeat that finds its lease lost, a property of the backoff, and
leases: the job of a worker killed after reading it is taken by another once
its lease ends, a stopped worker finishes its job and hands the others back, `consume` returns at
once when stopped, and the heartbeat pushes the lease and stops with the handler.

`src/postgres.test.ts` needs a real PostgreSQL (`scripts/chaos-queue.sh` runs it first): 8 replicas
on a queue where 200,000 jobs wait for their time, the claims under an old transaction, a handler
stuck in a query. What a claim costs is counted in pages (`buffersOfClaim` of
`@libredi/queue/testing`), never timed.

## Chaos test

`scripts/chaos-queue.sh` (and the CI job `Queue chaos`, when the queue, its database image or the
script change) runs replicas of a worker (`chaos/consumer.ts`, each a process with its own
connections and a heartbeat) on a real PostgreSQL with pgmq, while `chaos/chaos.ts` sends 3,000
jobs and, every 150 to 400 ms, kills a replica (SIGKILL), stops one (SIGTERM), starts one, or
removes one, between 2 and 6 replicas. Each job's effect is a row written in the transaction that
removes the job, and the table has no unique key, so a job applied twice shows instead of being
refused. Half the replicas have no heartbeat and make 3 % of their jobs last longer than the lease:
another replica then reads those jobs, and the late commit of the slow one must be refused.

One partner sends four jobs in five, an old transaction stays open all along, and some jobs are bad:
3 kill the replica that runs them, each time; 1 % always fail; 5 % can never work.

1. The test first checks that each good job had its effect exactly once and is in no letter, and
   that the bad ones are the dead letters, each once, with its cause and no effect kept.
2. Then the cause is fixed, and two operators send all the letters back at the same time, under the
   same chaos. Each job must have had its effect exactly once, with no letter left.

It is shown to catch what it is for: writing the effect on another connection than the job's
transaction gives a job applied twice in a run of 2,000, and deleting with `pgmq.delete` without
checking that this worker removed the job (as before fencing) gives 15 jobs applied twice in a run
of 3,000.
