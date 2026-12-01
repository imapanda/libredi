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

About 29 rows written per order, by table, from the cumulative counters of a run of 200 orders
(plus the 3 messages of the functional checks):

| Table | Rows per order | Why |
| --- | --- | --- |
| `pgmq.q_messages` | 9 (3 inserted, 3 updated, 3 deleted) | three worker jobs per order; each is sent, read (an update of `read_ct`), then deleted |
| `api.messages` | 5 (1 inserted, 4 updated) | the intake, then one update per state |
| `api.transitions` | 4 | one row per move: parsed, validated, mapped, delivered |
| `pgmq.q_worker_events` | 3 | the `transport.result` of the delivery |
| `pgmq.q_connectors_deliver` | 3 | the `transport.deliver` job |
| `pgmq.a_connectors_deliver` | 1 | the delivered job is archived, not deleted |
| `api.archive_objects` | 2 | the received file and the CSV |
| `api.outputs`, `api.output_files` | 2 to 3 | the CSV, and its delivery |

What this suggests for the schema (ADR 10 asks for this before milestone 3):

- Nine of the 29 rows are the three steps of the worker on `messages`. Running parse, validate
  and map as **one job** would save 6 rows and 2 transactions per order. That is a decision on the
  worker's design, not on the schema.
- `api.messages` is updated at every step. Its `fillfactor = 80` and the absence of an index on
  `state` keep those updates on their page (HOT). That is the choice the comments of
  `0003_messages.sql` give, after an earlier load test (finding 6); `n_tup_hot_upd` has not been
  checked here yet.
- 13.6 transactions and about 13 KiB of WAL per order would be about 1,200,000 transactions and
  1.1 GiB of WAL for 100,000 orders a day.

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
