# Research: first measurements of the whole chain

> Draft, measured on **2026-12-01** for [ADR 10](../adr/0010-service-boundaries-and-communication.md),
> section 7, on the Compose stack of #325. One run per configuration, on a shared development
> host: these numbers give orders of magnitude, not a benchmark.

## Summary

A burst of 300 distinct orders, received to delivered, with 1, 3 and 5 workers:

| | 1 worker | 3 workers | 5 workers |
| --- | --- | --- | --- |
| Throughput | 25 orders/s | 50 orders/s | 56 orders/s |
| Latency p50 | 7.7 s | 2.7 s | 0.8 s |
| Latency p95 | 8.5 s | 3.8 s | 1.1 s |
| Jobs waiting for a worker, at most | 259 | 166 | 5 |
| PostgreSQL per order | 29 rows, 13 transactions, 13 KiB of WAL | same | same |

An earlier run of 200 orders gave 24 and 45 orders/s with 1 and 3 workers.

**What limits throughput.** It is not PostgreSQL, and not the translator:

- **Up to 3 workers, the workers are the limit.** The 300 files arrive in 3.4 s (88 per second),
  then wait in the `messages` queue: up to 259 jobs with one worker. Yet a worker uses 13 to
  25 % of one core on average (45 % at its peak): it spends its time waiting, not computing. Each
  job is a sequence of round trips: PostgreSQL, the archive, and the translator over HTTP, one
  job at a time per worker. More replicas (or more jobs at a time per worker) raise throughput
  almost linearly: 25, then 50 orders/s.
- **With 5 workers, the arrival of files is the limit.** The queue stays almost empty (5 jobs at
  most), and throughput, 56 orders/s, follows the arrivals: 300 files over 4.6 s (65 per
  second). That is the connectors' folder poller, which reads, archives and hands files to the
  api's intake one after the other, plus one poll every 2 s.
- **PostgreSQL** uses 11 to 16 % of one core on average (45 % at its peak), with about 13
  transactions per order: far from its limit at these rates.
- **The translator** uses 40 to 69 % of one core on average and 1.2 to 2 cores at its peak, out
  of 16 mapping threads: not saturated. One replica is enough at these rates.

**Against the objectives of ADR 10, section 7:**

| Objective | Measured | Verdict |
| --- | --- | --- |
| 95 % of messages delivered within 5 s of receipt, at nominal load | At a steady 20 orders/s: p95 of **2.6 s** with 1 worker, 2.1 s with 3. For a burst of 300: 1.1 s with 5 workers, 3.8 s with 3 and 8.5 s with 1, as orders wait in the queue | **Met** at a steady 20 orders/s, even with one worker. A burst larger than the workers absorb waits in the queue: one worker sustains about 25 orders/s |
| Idle memory: 150 MiB per TypeScript replica | api 87–109, worker 39–49, translator 47 at start, 109 after load with #330 | **Met** with #330. Without it, the translator stayed at 155–290 MiB at rest after load: the compiled copies of the defect below |
| Idle memory: 50 MiB per Go replica | connectors 9–13, SFTPGo 23–25 | **Met** |
| Translator: 500 orders/s per core | not measured alone | **Not measured** here: the chain delivered at most 56 orders/s, for 0.4 to 0.7 core of translator on average |
| Cost per 1,000 messages | about 25 to 31 CPU-seconds for the whole stack (sum of the mean CPU of the containers, times the duration, per order) | **Rough**: sampled by `docker stats` every 2 s. At a typical cloud price per vCPU-hour, under one euro cent per 1,000 orders in compute; storage and the database's disk are not counted |

Two defects showed up, both described below: one order in about 180 per mapping thread failed with
`OUT_OF_MEMORY` (a bug of the mapping pool, fixed in #330), and an ERP format that names every
file the same makes the next order fail while the ERP has not taken the previous file.

## At a steady rate

The objective of ADR 10 is "at nominal load". With #330 merged, 600 orders dropped at 20 per second
for 30 seconds (`E2E_MEASURE=600 E2E_RATE=20 E2E_WORKERS="1 3"`), rather than all at once:

| | 1 worker | 3 workers |
| --- | --- | --- |
| Delivered | 559 (41 `CONFLICT`, the fixed ERP file name) | 574 (26 `CONFLICT`) |
| Throughput | 17.5 orders/s, the pace of the arrivals | 18.2 orders/s |
| Latency p50 / p95 / max | 2.1 s / **2.6 s** / 2.9 s | 1.3 s / **2.1 s** / 2.3 s |
| Jobs waiting, at most | 40 | 40 |
| PostgreSQL per order | 29.8 rows, 13.5 transactions, 14.0 KiB of WAL | 29.9 rows, 13.8 transactions, 13.0 KiB |
| Mean CPU: worker / translator / PostgreSQL | 19 % / 4 % / 11 % | 5–9 % each / 2 % / 9 % |

At 20 orders a second, one worker keeps up, and 95 % of the orders are delivered within 2.6 s of
receipt, about half the objective. At that rate it runs at 19 % of one core on average. The jobs
that wait (40 at most) are those of the files a 2-second poll hands over together.

## Woken by notifications instead of polling

The worker read an empty queue again after `idleMs` (1 s): at low load, each step of an order
waited up to a second for the next poll. It now listens to pgmq's notifications (#319,
`Wakeup`, migration 0012) on a connection of its own per queue, and reads as soon as a job is
sent. Polling stays as the fallback: every 10 s at most while listening, and every second while
the connection is lost, until it is back. `LIBREDI_WORKER_NOTIFY=off` keeps polling only.

Latency from receipt to delivery, before (polling, one job per step) and after (notifications,
steps chained in one job):

| Load | Workers | p50 before | p50 after | p95 before | p95 after |
| --- | --- | --- | --- | --- | --- |
| 2 orders/s, 30 s | 1 | 1.25 s | **0.29 s** | 2.37 s | **0.47 s** |
| 20 orders/s, 30 s | 1 | 2.08 s | **0.67 s** | 2.63 s | **1.17 s** |
| 20 orders/s, 30 s | 3 | 1.29 s | **0.31 s** | 2.10 s | **0.53 s** |

At low load, an order now goes from receipt to delivery in 0.3 s, about a quarter of the time
before. What remains is the work itself (parse, validation, the translator over HTTP, the CSV) and
the delivery by the connectors, which still poll their queue every second.

### One notification per 100 ms instead of one per job

Each notification wakes every listening worker, so with one notification per job, 3 workers all
woke for each job, and two of them read an empty queue. pgmq can throttle its notifications per
queue (`enable_notify_insert(queue, 100)`), but a job sent within the throttle interval is then
not notified at all. So a worker woken by a notification reads its queue once more 100 ms after
finding it empty: such a job waits 100 ms at most. Measured with #319 at 5fe4460 (600 orders at
20 orders/s, then 60 at 2 orders/s):

| | One per job | One per 100 ms |
| --- | --- | --- |
| 20 orders/s, 3 workers: transactions per order | 16.8 | **12.8** |
| 20 orders/s, 3 workers: rows per order (all tables) | 26.3 | **22.9** |
| 20 orders/s, 3 workers: notification rows (`notify_insert_throttle`, 600 orders) | 1,776 | **244** |
| 20 orders/s, 3 workers: latency p50 / p95 | 0.31 s / 0.53 s | 0.37 s / 0.66 s |
| 2 orders/s, 1 worker: latency p50 / p95 | 0.29 s / 0.47 s | 0.35 s / 0.56 s |

It costs about 60 ms of median latency, the catch-up read, and saves a quarter of the commits under
load with several workers. Waking a single worker per job is not possible with pgmq's
notifications, which go to every listener: that would take a dispatcher of our own.

## With the fix of #330

The same measurement with #330 merged (`E2E_MEASURE=300 E2E_WORKERS="1 5"`):

| | 1 worker, before | 1 worker, with #330 | 5 workers, before | 5 workers, with #330 |
| --- | --- | --- | --- | --- |
| Throughput | 25 orders/s | 28 orders/s | 56 orders/s | 47 orders/s |
| Latency p95 | 8.5 s | 7.8 s | 1.1 s | 1.6 s |
| `OUT_OF_MEMORY` | 1 | **0** | 1 | **0** |
| Translator CPU, mean / highest (% of one core) | 46 / 151 | **6 / 16** | 40 / 120 | **5 / 15** |
| Translator memory under load, highest | 173 MiB | **119 MiB** | 290 MiB | **130 MiB** |
| Translator memory at rest, after load | 155–290 MiB | **109 MiB** | 290 MiB | **109 MiB** |

The translator now compiles the mapping once per thread instead of once per request: its CPU falls
by a factor of eight, and its memory at rest after load is back within the 150 MiB budget.
Throughput does not change much, and moves both ways between runs on this shared host, as
expected: the translator was not the limit.

## Chaos (#101)

`E2E_CHAOS=500 E2E_CHAOS_RUNS=2 scripts/e2e-compose.sh`: two runs of 500 orders with 5 workers,
3 translators and 2 connectors, killing (SIGKILL) a random replica of the worker, the translator
or the connectors every second or so while the orders go through, and restarting it a second
later. 72 replicas killed in all (16, then 56).

| | Run 1 | Run 2 |
| --- | --- | --- |
| Delivered, and in the ERP's folder | 451 | 422 |
| Refused because the previous `orders.csv` was still there (`CONFLICT`, see below) | 49 | 77 |
| `OUT_OF_MEMORY` (the defect #330 fixes) | 0 | 1 |
| Lost (delivered but not in the folder, or no final state) | **0** | **0** |
| Applied twice (in the folder more than once, a state entered twice) | **0** | **0** |
| Jobs left in the queues | 0 | 0 |

Run again with the steps chained in one job and the worker woken by notifications (both below):
500 orders, 56 replicas killed, 450 delivered, 50 `CONFLICT` on the fixed ERP file name, **none
lost, none applied twice**, no job left in the queues.

`e2e/chaos.sh` checks each order by its number: one message per file dropped, a final state for
each, each delivered order in the ERP's folder exactly once, none in the folder whose message
failed, no state entered twice, and empty queues.

## How it was measured

- **Stack**: `compose.yaml` with `e2e/compose.e2e.yaml`, built from the integration branch
  (#325): PostgreSQL 18 with pgmq, `api`, `worker` (1, 3 then 5 replicas), `translator` (one
  replica, a pool of 16 mapping threads), `connectors`, `sftp-gateway` (SFTPGo). Every service on
  its own PostgreSQL login.
- **Load**: distinct fictitious orders: the ORDERS of the reference flow `orders-to-csv`, with
  its interchange reference and order number changed in each. They are renamed into the partner
  folder all at once, so they arrive as a burst. The connectors poll that folder every 2 s and
  hand each file to the api's intake. Each order then goes through the whole chain: the api,
  the worker (parse, validate, map through the translator over HTTP, render the CSV), and the
  connectors writing `orders.csv` in the ERP folder and reporting the result. A loop stands for
  the ERP and takes each CSV as soon as it is there.
- **Throughput**: delivered orders divided by the time from the first `received_at` to the last
  `delivered` transition.
- **Latency**: for each order, its `delivered` transition minus its `received_at`. This covers
  the api, the worker, the translator and the delivery. The time a file waits in the partner
  folder before the next poll is not included.
- **Writes**: the difference of `pg_stat_user_tables` (inserted, updated and deleted rows), of
  `pg_stat_database.xact_commit`, and of the WAL position, before the batch and after it,
  divided by the number of orders. `pg_stat_statements` is not loaded in the image of
  `infra/postgres`.
- **Memory and CPU**: `docker stats` of each container, at rest (five seconds after start) and
  every 2 s under load (highest memory, mean and highest CPU). The depth of the `messages` and
  `connectors_deliver` queues is read at the same moments.
- **Host**: AMD EPYC 9R45, 16 vCPU, 61 GiB, Docker 29.1, shared with other work (load average
  about 1.5 at the start). The loop standing for the ERP keeps one core busy.

To run it again:

```sh
E2E_MEASURE=300 E2E_WORKERS="1 3 5" scripts/e2e-compose.sh
E2E_MEASURE=600 E2E_RATE=20 E2E_WORKERS="1 3" scripts/e2e-compose.sh
E2E_CHAOS=500 E2E_CHAOS_RUNS=2 scripts/e2e-compose.sh
```

`e2e/measure.sh` and `e2e/chaos.sh` hold the procedures.

## Writes per order

### Every write of one order

Taken from the log of PostgreSQL (`log_statement = all`, with the role and the transaction of each
statement) for one ORDERS going the whole way, before the changes below. One line per row written:

| # | Who | Transaction | Table | Row | Why |
| --- | --- | --- | --- | --- | --- |
| 1 | api | intake | `api.archive_objects` | insert | the received file, in the archive's index |
| 2 | api | intake | `api.messages` | insert | the message |
| 3 | api | its own (autocommit) | `pgmq.q_messages` | insert | the `message.parse` job |
| 4 | worker | `pgmq.read` | `pgmq.q_messages` | update | the job leased (`vt`, `read_ct`) |
| 5–6 | worker | parse | `api.messages`, `api.transitions` | update, insert | `received → parsed` |
| 7–8 | worker | parse | `api.messages`, `api.transitions` | update, insert | `parsed → validated` |
| 9 | worker | parse | `pgmq.q_messages` | insert | the `message.map` job |
| 10 | worker | parse | `pgmq.q_messages` | delete | the job done (fenced by `read_ct`) |
| 11 | worker | `pgmq.read` | `pgmq.q_messages` | update | the `message.map` job leased |
| 12–13 | worker | map | `api.messages`, `api.transitions` | update, insert | `validated → mapped` |
| 14 | worker | map | `pgmq.q_messages` | insert | the `message.render` job |
| 15 | worker | map | `pgmq.q_messages` | delete | the job done |
| 16 | worker | `pgmq.read` | `pgmq.q_messages` | update | the `message.render` job leased |
| 17 | worker | render | `api.archive_objects` | insert | the CSV, in the archive's index |
| 18–19 | worker | render | `api.outputs`, `api.output_files` | insert, insert | the output and its file |
| 20 | worker | render | `pgmq.q_connectors_deliver` | insert | the `transport.deliver` job |
| 21 | worker | render | `pgmq.q_messages` | delete | the job done |
| 22 | connectors | `pgmq.read` | `pgmq.q_connectors_deliver` | update | the delivery leased |
| 23–24 | connectors | delivery | `pgmq.q_connectors_deliver`, `pgmq.a_connectors_deliver` | delete, insert | the job done, kept in pgmq's archive |
| 25 | connectors | delivery | `pgmq.q_worker_events` | insert | the `transport.result` |
| 26 | worker | `pgmq.read` | `pgmq.q_worker_events` | update | the result leased |
| 27 | worker | result | `api.output_files` | update | the file delivered |
| 28–29 | worker | result | `api.messages`, `api.transitions` | update, insert | `mapped → delivered` |
| 30 | worker | result | `pgmq.q_worker_events` | delete | the result done |

That is 30 rows in 12 write transactions: 7 for the steps (intake, its job, 3 worker jobs, the
delivery, the result) and 5 `pgmq.read` that lease a job. Counted over a run, it gives the 29 to
30 rows per order measured above. `pg_stat_database` counts every commit, including read-only
reads of an empty queue: 13.5 at 20 orders/s, more at low load, where empty polls weigh more.

### What was cut, and what was kept

**Cut: the three worker jobs of a message become one** (#316, `chainSteps`, on by default). A
step now goes on with the next one in the transaction of the job that leads to it, instead of
sending it a job of its own. Rows 9 to 11 and 14 to 16 disappear: two jobs sent, leased and
deleted. So do two job transactions and two leases. Kept:

- **One transition per change of state**, in the same order (`received → parsed → validated →
  mapped`), each with its own row in `api.transitions`.
- **No loss, no duplicate.** A crash or an error retries the whole job; nothing of it was
  committed, and each step starts from the state it finds. The chaos test of #101 covers it on
  PostgreSQL.

**Added: a notification per job sent** (#319, migration 0012). pgmq's trigger updates one row
of `pgmq.notify_insert_throttle` per job sent: three per order. That table is `UNLOGGED`, so these
rows write no WAL, but they show in the row counts.

Measured with `e2e/measure.sh`, 600 orders at 20 orders/s:

| Per order | Before, 1 worker | After, 1 worker | Before, 3 workers | After, 3 workers |
| --- | --- | --- | --- | --- |
| Rows written (all tables) | 29.8 | 26.6 | 29.9 | 26.3 |
| of which logged (without `notify_insert_throttle`) | 29.8 | **23.6** | 29.9 | **23.3** |
| `pgmq.q_messages` rows | 9.3 | **3.0** | 9.3 | **3.0** |
| Transactions (`xact_commit`, read-only included) | 13.5 | **12.3** | 13.8 | 16.8 |
| WAL | 14.0 KiB | **11.7 KiB** | 13.0 KiB | **10.7 KiB** |

With 3 workers, the commits go up while the writes go down: each job sent wakes the three
workers, and the two that find nothing still commit a read of an empty queue. These are reads,
with no WAL. Waking one worker per job would need a notification of its own per worker, which
pgmq does not have.

### Left as they are, and why

- **Rows 1 to 3, the intake in two transactions.** The api records the message, then sends its job
  in a separate statement. One transaction would save a commit, and above all close a gap (ADR 10):
  a crash in between leaves a message without a job. That is a unit of work in the api's intake,
  for the api session (#327).
- **Row 24, pgmq's archive of each delivery.** The connectors keep each job delivered in
  `pgmq.a_connectors_deliver` rather than deleting it. Deleting saves a row; keeping it is a trace
  of what was sent. A choice for the connectors session (#311).
- **Rows 17 and 27, the archive's index and the file delivered.** They are what the console and a
  replay read.
- Every transition, every lease and every fenced delete: the guarantees above rest on them.

## Memory

At rest (MiB), the lowest and highest of the runs:

| Service | Measured | ADR 10 budget per idle replica |
| --- | --- | --- |
| api (TypeScript) | 87 to 101 | 150 |
| worker (TypeScript), each replica | 39 to 46 | 150 |
| translator (TypeScript) | 47 at start, then 155 to 290 after load | 150 |
| connectors (Go) | 9 to 13 | 50 |
| sftp-gateway (SFTPGo, Go) | 23 to 25 | 50 |
| PostgreSQL | 66 to 110 | none |

Under load, highest value (MiB):

| Service | 1 worker | 3 workers | 5 workers |
| --- | --- | --- | --- |
| api | 107 | 105 | 102 |
| worker, each replica | 51 | 47 to 54 | 46 to 47 |
| translator | 173 | 295 | 290 |
| connectors | 12 | 13 | 15 |
| sftp-gateway | 25 | 25 | 25 |
| PostgreSQL | 72 | 98 | 123 |

Every service stays within its budget, except the translator once it has worked: it keeps the
compiled copies of the defect below. With #330, it stays at 109 MiB at rest after load (see
"With the fix of #330").

## Defects found

### One order in about 180 per mapping thread fails with OUT_OF_MEMORY

In each run, one order ended `failed` with the code `OUT_OF_MEMORY`, although it is a small
ORDERS like the others.

**Cause.** `createMappingPool` (`packages/mapping/src/pool.ts`) caches each compiled mapping in
its threads, under a key given to each mapping object (a `WeakMap`). The translator parses a
new mapping object from each HTTP request, so every document gets a new key. Each thread then
compiles the same mapping again, and keeps every copy, up to 256. Before that, it reaches its
heap limit (`TRANSLATOR_MEMORY_MB`, 128): the thread is stopped, and the document it was mapping
fails with `OUT_OF_MEMORY`.

**Reproduced outside Docker**: a pool of one thread, 400 calls with the orders mapping, each
with a new copy of the object: `OUT_OF_MEMORY` at calls 179 and 356. With the same object 400
times: none.

**Fix**: #330 keys the cache by the content of the mapping (its JSON), with a bound, and turns
this reproduction into its test.

### An ERP format that names every file the same

The ERP format of `orders-to-csv` names every file `orders.csv`. The connectors never replace a
file: a conflict is for a person to look at (`CONFLICT`, then `failed`). So while the ERP has not
taken one `orders.csv`, every other order for that folder fails.

In the first attempt at these measurements, nothing took the files: **all 400 orders failed**.
In the runs above, a loop stood in for the ERP and took each file as soon as it appeared, and 3
to 6 % of the orders still arrived before the previous file was gone; 10 to 15 % with 2
connectors replicas in the chaos runs.

To decide (for the founder or the connectors session):

- a file name per message in the ERP formats (an order number, the message id, a counter), and
  whether a format may keep a fixed name at all;
- or a delivery that waits and retries for a while when the name is taken, for ERPs that read
  one fixed file name.

Since #316, the worker names each ERP file after its message by default (`orders-<message id>.csv`);
the worker's flow has an option to keep the name of the ERP format (`fileNames: "as-configured"`),
which no configuration sets yet. The figures above were measured with the fixed name.

## Not measured yet

- A steady rate for several minutes, and above 20 orders a second: the run here lasts 30 seconds.
- More jobs at a time per worker, and a poller that hands several files to the intake at once:
  the two limits found here.
- The translator alone, per core (ADR 10's 500 orders per second per core), and several
  translator replicas.
- Received over SFTP under load: the load here goes through a polled folder; #114 alone goes
  through SFTPGo.
- HOT updates (`n_tup_hot_upd`), autovacuum, and `pg_stat_statements` (to be loaded in
  `infra/postgres`).
- Outbound flows (#115) under load.
- The cost per 1,000 messages for the hosted offer, beyond the rough CPU estimate above: storage,
  disk and network.
