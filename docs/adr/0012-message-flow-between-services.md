# 12. How a message flows between the services

- Status: accepted
- Date: 2026-12-04 (proposed on 2026-12-01)

The founder accepted this ADR on 2026-12-04, with the recommendations made in #325. Each decision
below is implemented in the pull requests of the table, some merged into `main` when this was
written and others still in review.

| # | Decision | On `main` | In review |
| --- | --- | --- | --- |
| 1 | Files handed over by reference | #310, #317 | #229 (the archive package) |
| 2 | Direction from the endpoint | #326, #331 | #327 (on PostgreSQL) |
| 3 | Delivery results on `worker_events`, the worker as the only writer of states | #311 (connectors) | #316 (worker) |
| 4 | Fencing by `read_ct` | #300 (connectors) | #312 (`@libredi/queue`) |
| 5 | Chained steps | | #316 |
| 6 | Wake-up by LISTEN/NOTIFY | | #319 |
| 7 | Queues created by migrations | #311 (`CheckQueues`) | #319 (migration 0011) |
| 8 | Dead-letter queue `<queue>_dlq` | #246 (as `<queue>_dead`), #300 | #312 (`_dlq`, string `id`) |
| 9 | Mappings in stoppable workers | #254, #288, #330 | #247 (child processes) |
| 10 | Alerts delivered by the connectors | | #281, #329, #360 |

**Where the figures come from.** All are from the Compose stack of #325, on 2026-12-01:

- **Before the changes of the night.** A chaos run of 2 × 500 orders with 72 replicas killed, and
  29.8 rows per order.
- **After.** With chained steps (#316) and notifications (#319): a chaos run of 500 orders with 56
  replicas killed, and 23.6 logged rows per order.

Together, 1,500 orders and 128 replicas killed. The details are in
`docs/research/measurements-2026-12.md` (#348).

## Context

[ADR 10](0010-service-boundaries-and-communication.md) set the boundaries: one deployment unit
per service, REST between services, pgmq queues in PostgreSQL for asynchronous steps, files that
travel by reference, one schema and one role per service. It left open how a message goes from
one service to the next.

On the night of 2026-11-30 to 2026-12-01, the first end-to-end chain was assembled and run in
Compose: #114 (an ORDERS received over SFTP becomes the ERP's CSV) and #115 (an ERP despatch file
becomes a DESADV, and its CONTRL comes back), in #325 and #348. It was
then measured (`docs/research/measurements-2026-12.md`, in #348) and tested under chaos
(#101). Ten decisions were made along the way, each in its own pull request. This ADR gathers
them, with the reasons and the figures, so that they can be reviewed together.

## Decisions

### 1. Received files are handed over by reference

- **Context.** A connector receives a file (SFTP, folder, mail) and the api must record it. The
  files can be large, and ADR 10 (section 4) says that only references travel.
- **Options.** Upload the bytes to the api (`POST /messages`, multipart). Or write the file to
  the shared archive first, then hand over its reference.
- **Decision.** The connectors write the file to the shared archive
  (`objects/<2>/<2>/<sha256>`, `@libredi/archive`, #229, #310), then call
  `POST /messages/archived` with its SHA-256, size, endpoint and idempotency key (#273, #317). The
  api checks that the object exists with that size before recording the message.
  `POST /messages` with the bytes stays, for external clients.
- **Consequences.** One copy of each file, written once. The intake is idempotent on its key: a
  connector that retries gets the same message. The archive is a dependency of the intake: an api
  without the shared folder refuses archived files (422).
- **Measured.** No file was lost or recorded twice in the chaos tests. Those tests killed workers,
  translators and connectors, but not the api: the intake under an api crash is not covered yet
  (see "Open", with #369).

### 2. A message's direction comes from its endpoint

- **Context.** An ERP's despatch CSV starts an outbound flow, while a partner's ORDERS starts an
  inbound one. The bytes alone do not say which.
- **Options.** The connector sends a direction. Or the api deduces it from the configuration of
  the endpoint the file came through.
- **Decision.** The configuration decides (#326): an endpoint of a partner gives `inbound` with
  that partner, the ERP's gives `outbound`, and an unknown endpoint is refused with 422 rather than
  guessed. A partner other than the endpoint's is refused too (#331). On PostgreSQL, the endpoints
  are read from `api.endpoints` by the configuration service, the console's source too (#380).
- **Consequences.** A connector cannot get the direction wrong. Moving an endpoint from a partner
  to the ERP changes what follows without touching the connectors.
- **Measured.** The E2E of #325 caught an api on PostgreSQL that refused every archived file until
  #327 read the endpoints.

### 3. The result of each delivery comes back on `worker_events`, and only the worker changes state

- **Context.** The connectors deliver files. Something must move the message to `delivered` (or
  `failed`), and a message's state must change in one place only.
- **Options.** The connectors update the message themselves. Or they report a result, and the
  worker applies it.
- **Decision.** The connectors send a `transport.result` job (`contracts/jobs`, #316, #311) on
  the `worker_events` queue: delivery id, archive SHA-256, outcome, attempt, error. The worker
  applies it and records the transition. The connectors never write a message's state.
- **Consequences.** One writer for the lifecycle. A result received twice is harmless: the worker
  moves `mapped → delivered` once. The connectors need no right on the api's tables.
- **A case found while testing the operations guide** (#359). The worker applies `delivered` only
  to a `mapped` message. A delivery that failed moves its message to `failed`. If the same delivery
  is then sent again from the dead-letter queue and succeeds, the file reaches the ERP, but the
  message stays `failed`, and a replay would deliver it a second time. The rule today is to replay
  the message, not to redrive the delivery. Whether the lifecycle should have `failed → delivered`
  is for the founder.
- **Measured.** In the chaos runs (1,500 orders, 128 replicas killed), no order was delivered
  without its message ending `delivered`, and none ended `delivered` without its file.

### 4. Every change to a job is fenced by `read_ct`, and a job is completed in its handler's transaction

- **Context.** A job whose lease ran out can be read again by another replica while the first one
  is still working on it. pgmq's functions take the message id only, so they cannot tell the two
  holders apart.
- **Options.** `pgmq.delete` by id, ignoring its result. Or every statement on the job (complete,
  delay, release, heartbeat, dead letter) carries `WHERE msg_id = … AND read_ct = …`, and the job
  is removed in the same transaction as what its handler wrote.
- **Decision.** The second (#312 for `@libredi/queue`, #300 for the connectors in Go). A holder
  that lost its lease gets nothing: its commit is refused and rolled back.
- **Consequences.** A job's effect happens once, even after a re-read. The fenced statements need
  rights on pgmq's tables (`api.grant_queue`).
- **Measured** (#312, chaos on PostgreSQL, 3,000 jobs, with leases outlasted on purpose): **0** jobs
  applied twice with fencing, in two runs, against **15** with `pgmq.delete` and its result
  ignored.

- **Since January 2027**, jobs are taken by a statement of ours too, not by `pgmq.read`, which goes
  through every job that is not ready: in turn between partners, by two indexes
  (`packages/queue/src/claims.ts`, the same in the connectors, `api.prepare_queue` in the
  migrations).

### 5. The steps of a message run in the transaction of the job that leads to them

- **Context.** A message went through three worker jobs (`message.parse`, `message.map`,
  `message.render`), each sent, leased and deleted in pgmq, with its own transaction.
- **Options.** One job per step. Or one job that goes on with the next step in its own
  transaction.
- **Decision.** The second, by default (`chainSteps`, #316). Each chained step runs in a
  `SAVEPOINT`. If it fails, its work is undone and it is sent as a job of its own, while the step
  before keeps its work, as with one job per step. Each change of state still has its own
  transition.
- **Consequences.** Six fewer rows and four fewer transactions per order. A crash retries the whole
  job, which is idempotent. A transaction now spans the call to the translator: a database
  connection, and the lock on the message's row, are held during a mapping, up to its time limit.
  Each worker holds one such connection per queue it consumes, so the pool of PostgreSQL
  connections must cover the workers, not the jobs.
- **Measured** (600 orders at 20 orders/s, 1 worker): `pgmq.q_messages` rows went from 9.3 to 3.0
  per order, logged rows from 29.8 to 23.6, and WAL from 14.0 to 11.7 KiB. The chaos run after the
  change (500 orders, 56 replicas killed) lost and doubled nothing.

### 6. The worker is woken by LISTEN/NOTIFY, throttled to 100 ms, with polling as the fallback

- **Context.** An idle worker read its queue again every second: at low load, each step waited up
  to a second.
- **Options.** Poll more often, which writes more transactions. Or have pgmq notify each job sent
  (`enable_notify_insert`) and listen on a connection of the worker's own.
- **Decision.** Notify (migration 0013 and `Wakeup`, #319). Notifications are throttled to at most
  one per 100 ms per queue, because each one wakes every listening worker. A worker woken by a
  notification reads its queue once more 100 ms after finding it empty, for the jobs that came in
  the interval unnotified. While listening, the worker still polls every 10 s; when the connection
  is lost, every second, until it reconnects. `LIBREDI_WORKER_NOTIFY=off` keeps polling only.
- **Consequences.** One more connection per queue and per worker. The services that send jobs
  update a row of `pgmq.notify_insert_throttle` (UNLOGGED, no WAL). Every listening worker is woken
  for each notification, and the first to read takes the job; the others find the queue empty.
- **Measured.** At 2 orders/s, p50 went from 1.25 s to 0.35 s and p95 from 2.37 s to 0.56 s. At
  20 orders/s with 3 workers, throttling brought commits from 16.8 to 12.8 per order, against
  one notification per job.

- **Since January 2027**, the notification is made at the end of the sender's transaction
  (`api.notify_queue_listeners`), without waiting for another sender: pgmq's trigger kept the
  throttle's row locked until then, and senders to one queue waited for each other.

### 7. Queues are created by the migrations, never by the services

- **Context.** pgmq creates a queue with `pgmq.create`, which needs rights on its schema. In the
  first E2E, the connectors' role was refused it at start-up.
- **Options.** Give each service the right to create queues. Or create them all in a migration,
  as the owner, and let services only check that they exist.
- **Decision.** Migration `0011_queues.sql` creates `messages`, `worker_events` and
  `connectors_deliver` and their dead-letter queues, then grants each service its queues (#319).
  The services check and never create (`CheckQueues` in the connectors, #311).
- **Consequences.** A service starts only on a migrated database, and says so. The roles of the
  services keep least privilege.

### 8. A job that cannot succeed goes to `<queue>_dlq`, with a letter

- **Context.** A job that keeps failing (a poison job, a permanent error, too many attempts) must
  leave the queue without being lost.
- **Decision.** It moves to the dead-letter queue `<queue>_dlq` with a letter: its id in the queue
  (a string in both languages, since pgmq's `bigint` does not fit a JavaScript number), the job, the
  reason and the attempts. The letter follows `contracts/jobs/dead-letter.schema.json` (#312).
  `@libredi/queue` on `main` still names the queue `<queue>_dead`; #312 renames it `_dlq`, as the
  connectors and migration 0011 already name it. `redrive` sends letters back once the cause is
  fixed, with their attempts counted from 1 again.
- **Consequences.** Nothing is dropped. A person sees why each job stopped, and decides. The
  `CONFLICT` deliveries of the measurements, a file already there under the same name, are such
  letters. **Redrive is not for every letter**: redrive a delivery only while its message is still
  `mapped`. If the message is already `failed`, replay it (#271) instead, for the reason given in
  decision 3.

### 9. Fixtures and mappings run in worker threads that can be stopped

- **Context.** A mapping is code from a user: a regular expression can backtrack for ever, and a
  document can fill the heap. The api runs fixtures before promoting a flow, and the translator
  runs mappings.
- **Decision.** Both run in the worker pool of `@libredi/mapping` (#288 for the api's fixtures,
  #254 for the translator). Each document has a time limit and a heap limit (128 MiB); a worker
  that exceeds either is stopped and replaced, and that document fails with `TIMEOUT` or
  `OUT_OF_MEMORY`. A mapping is compiled once per worker, keyed by the SHA-256 of its canonical
  JSON (#330).
- **Consequences.** A mapping that runs too long cannot stop the api or the translator, which keep
  answering. Running out of heap is different: with worker **threads**, a document that exhausts its
  heap can now and then abort the whole process (#233, `packages/mapping/README.md`). Running the
  workers in child processes (#247, in review) removes that. Until then, a mapping that fills its
  heap can stop the service, which restarts.
- **Measured** (#330). Keyed by object, the pool compiled each mapping again for each request, and
  one document in about 180 failed with `OUT_OF_MEMORY`. Keyed by content: none, translator CPU
  fell from 40–69 % to 5–6 % of a core, and its memory at rest after load from 155–290 MiB to
  109 MiB.

### 10. Alerts are delivered by the connectors, about a message or an endpoint

- **Context.** People must be told when a message fails, is stuck, or is not acknowledged, and
  when an endpoint's certificate expires or an SFTP host key changes. Only the connectors may
  reach the outside (ADR 10).
- **Decision.** `@libredi/alerts` finds the incidents and builds the event, but sends nothing
  itself; the connectors deliver it, as a mail or a signed webhook (#281). The event
  (`contracts/alerts/alert-event.schema.json`) is a union: one envelope, and either a message or
  an endpoint as its subject. The four endpoint kinds, for the checks of #329, are
  `certificate-expiring`, `certificate-expired`, `certificate-untrusted` and `host-key-changed`.
  #360 delivers alerts with `transport.deliver`, to the endpoint a channel names. Each incident has
  an id that is the same however often it is found, so it is sent once per channel.
- **Consequences.** One way out of the platform. A receiver tells an alert's subject by its `kind`.

## Consequences

- The chain runs end to end in Compose (#348, nightly), and the ten decisions have been tested
  together under load and under chaos.
- The figures of ADR 10's objectives are in `docs/research/measurements-2026-12.md` (#348):
  95 % of orders delivered within 5 s at a steady 20 orders/s, met with one worker.
- Decided with this ADR, on 2026-12-04:
  - **`failed → delivered`** after a redriven delivery (decision 3): a later `transport.result`
    that reports the delivery moves the message from `failed` to `delivered`, and the audit log
    records it. Replaying it would otherwise deliver the file twice;
  - **a replay is a new message**, linked to the one it replays, never the same message moved
    back to `received` (#98, #370);
  - **one ERP file name per message** by default: one fixed name for every file gives
    `CONFLICT`;
  - **four jobs at a time per worker**;
  - **`messageId` is optional in the job envelope**: each job type's schema says whether it needs
    one, and the scheduled jobs (#263) have none;
  - worker processes for mappings, on request (#247, decision 9).
- Still open, outside this ADR: **the api's intake under a crash.** #376 records the message and
  sends its job in one unit of work, and #379 does it in one PostgreSQL transaction; no chaos test
  kills the api yet (decision 1).
