# Jobs, leases and graceful shutdown

Work that must survive a failure goes through queues
([ADR 10](adr/0010-service-boundaries-and-communication.md), section 3): pgmq queues in
PostgreSQL, with a job envelope described by
[`job-envelope.schema.json`](../contracts/jobs/job-envelope.schema.json). `@libredi/jobs` is what a
service that takes jobs uses, and what makes a replica that dies, or is stopped, lose nothing.

The package has three parts, and no dependency:

| Part | What it is |
| --- | --- |
| `JobQueue` | The port: `send`, `claim`, `extend`, `complete`, `release`, `deadLetter`, `stats`. It has the semantics of pgmq |
| `createMemoryQueue` | An implementation in the memory of one process, for tests and for a single machine in development. Its clock can be given, so a lease runs out in a test without waiting |
| `createConsumer` | Takes jobs from queues, renews their leases, retries with backoff, gives up on poison jobs, and gives its jobs back when it is told to stop |

The PostgreSQL implementation of `JobQueue` comes with the schema of milestone 3, and has to pass
`queueContract` (`@libredi/jobs/contract`), the test suite that the memory queue passes: that is
what makes the two interchangeable.

## Leases

A job that is read is **hidden for a while, a lease**, and shows again if nobody finishes it in time.
So a replica that is killed loses nothing: its jobs come back when their leases run out, and another
replica takes them, as a new **attempt**. Delivery is **at least once**: a handler must be safe to run
twice ([architecture](architecture.md), rule 3).

- **Attempt** is the number of times a job was claimed. It is also the **fencing token**: when a lease
  runs out and another replica claims the job, the attempt goes up, and the first holder can no longer
  extend, complete, give back or give up on it (each returns `false`). A replica that was only slow,
  and finishes after another one took over, changes nothing.
- A consumer **renews** the lease of each job it runs every third of the lease (`heartbeatMs`), so a
  long job is not taken from under its handler. If a renewal answers that the job is no longer held,
  the handler's `AbortSignal` is aborted and the consumer does nothing more to the job.
- A job that **kills its replica** reports nothing: it only comes back, as one more attempt, when its
  lease runs out. When the attempt is more than `maxAttempts`, the consumer gives up on the job
  without running it again, so a poison job cannot take the replicas down one after the other.
- A handler that **hangs** would keep renewing its lease for ever: after `timeoutMs` (5 minutes
  by default) it is aborted and the job is treated as failed.

## Failures

| What happens | What the consumer does |
| --- | --- |
| The handler throws | The job is given back, ready after a backoff (exponential with full jitter, up to a minute), as the next attempt |
| It fails on the last attempt (`maxAttempts`, default 5) | The job is dead-lettered with the reason |
| It throws `PermanentJobError` (an invalid message, a mapping error) | The job is dead-lettered at once: it will never work |
| The replica is killed, or the machine dies | The leases run out; another replica takes the jobs |
| The queue does not answer | It logs, and asks again; a job it cannot give back comes back when its lease runs out |
| A job was claimed more than `maxAttempts` times without a failure ever being reported | Dead-lettered, without being run |

The handler is given `{ signal, attempt, lastAttempt }`. Pass a job through a tracker
(`createJobTracker` of `@libredi/service-kit`, from the observability work of #102) and it is
counted as `succeeded`, `retried` or `dead_lettered`, timed, and followed in the trace of the service
that enqueued it.

## Graceful shutdown

On `SIGTERM`, a service must **stop taking work, finish or give back what it holds, and exit** within
the grace period of its orchestrator (20 seconds in `compose.yaml`).

- Every TypeScript service already stops taking connections and lets its requests finish
  (`runService` of `@libredi/service-kit`).
- A service that takes jobs adds its consumer to that, with the `drain` option of `runService`, which
  runs while the server stops and which the service waits for:

  ```ts
  const consumer = createConsumer({ queue, queues: ["parse", "deliver"], handler });
  consumer.start();
  await runService({ service: "worker", createServer, drain: () => consumer.stop() });
  ```

- `consumer.stop({ graceMs })` takes no new job, lets the jobs that run finish for `graceMs` (8 seconds
  by default, under the 10 seconds that `runService` allows before it gives up and exits with
  status 1), then **aborts the ones that are still running and gives them back**, ready at once. Another
  replica takes them now, and not when their leases run out. A job that was handed to the consumer
  while it was told to stop goes straight back, unrun. It answers with how many jobs finished and how
  many were given back.
- A handler that ignores the abort and finishes later can change nothing: its job was given back and,
  once another replica has claimed it, the first holder is fenced out.

## For the PostgreSQL implementation

The mapping to pgmq, to be confirmed by the implementation against the contract suite:

| `JobQueue` | pgmq |
| --- | --- |
| `send(queue, message, { delayMs })` | `pgmq.send(queue, message, delay)` |
| `claim(queue, { limit, leaseMs })` | `pgmq.read(queue, vt, qty)`; `read_ct` is the attempt |
| `extend`, `complete`, `release` | `set_vt`, `archive` and `set_vt` with the delay, **with `read_ct` in the `where`** (a statement on `pgmq.q_<queue>`), because pgmq's own functions take the message id only and would not fence |
| `deadLetter(claim, reason)` | one transaction: `pgmq.send` to `<queue>_dlq` with the reason, and `archive` |
| `stats(queue)` | `pgmq.metrics(queue)`: `queue_visible_length` and `oldest_msg_age_sec`, for `libredi_queue_depth` and `libredi_queue_oldest_message_age_seconds` |

## What is not there yet

- **No PostgreSQL implementation**, and so **the `worker` does not take jobs yet**: it has nothing to
  claim until the schema of milestone 3. When it does, it uses what is above.
- **No kill test across processes**: the memory queue lives in one process. The kill is simulated by
  a replica that stops renewing and never finishes, and a clock that moves past the lease
  (`consumer.test.ts`), and the PostgreSQL implementation will run the same scenario between real
  replicas in the chaos test (#101).
- The consumer does not read the depth of its queues: whoever owns the queues calls
  `setQueueDepth` and `setOldestMessageAge` of the job tracker from `stats`.
