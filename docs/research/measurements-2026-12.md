# Research: first measurements of the whole chain

> Draft, measured on **2026-12-01** for [ADR 10](../adr/0010-service-boundaries-and-communication.md),
> section 7. One run per configuration, of 200 orders each, on a shared development host: these
> numbers give orders of magnitude, not a benchmark.

## Summary

| | 1 worker | 3 workers | ADR 10 objective |
| --- | --- | --- | --- |
| Throughput, received to delivered | **24 orders/s** | **45 orders/s** | none set |
| Latency p50, received to delivered | 4.8 s | 1.8 s | |
| Latency p95, received to delivered | 5.5 s | 2.4 s | 95 % within 5 s **at nominal load** |
| PostgreSQL rows written per order | 29.6 | 29.3 | to be measured |
| PostgreSQL transactions per order | 13.6 | 13.6 | |
| WAL per order | 13.9 KiB | 12.7 KiB | |
| Orders without a final state | 0 of 200 | 0 of 200 | |

The p95 above 5 s with one worker includes the time each order of a burst of 200 waits behind
the others; the latency of one order on an idle stack was not measured separately. A burst of
200 is not a nominal load: a run at a steady rate is still to do.

Two defects showed up, both described below: one order in about 180 per mapping thread failed with
`OUT_OF_MEMORY` (a translator bug, now understood), and an ERP format that names every file the
same makes the next order fail while the ERP has not taken the previous file.

## How it was measured

- **Stack**: `compose.yaml` with `e2e/compose.e2e.yaml`, built from the integration branch
  (#325): PostgreSQL 18 with pgmq, `api`, `worker` (1 then 3 replicas), `translator` (one
  replica, a pool of 16 mapping threads), `connectors`, `sftp-gateway` (SFTPGo). Every service on
  its own PostgreSQL login.
- **Load**: 200 distinct fictitious orders: the ORDERS of the reference flow `orders-to-csv`,
  with its interchange reference and order number changed in each. They are renamed into the
  partner folder all at once, so they arrive as a burst. The connectors poll that folder every
  2 s and hand each file to the api's intake. Each order then goes through the whole chain:
  the api, the worker (parse, validate, map through the translator over HTTP, render the CSV),
  and the connectors writing `orders.csv` in the ERP folder and reporting the result.
- **Throughput**: delivered orders divided by the time from the first `received_at` to the last
  `delivered` transition.
- **Latency**: for each order, its `delivered` transition minus its `received_at`. This covers
  the api, the worker, the translator and the delivery. The time a file waits in the partner
  folder before the next poll is not included.
- **Writes**: the difference of `pg_stat_user_tables` (inserted, updated and deleted rows), of
  `pg_stat_database.xact_commit`, and of the WAL position, before the batch and after it,
  divided by 200. `pg_stat_statements` is not loaded in the image of `infra/postgres`.
- **Memory**: `docker stats` of each container, at rest (five seconds after start) and every
  2 s under load (the highest value).
- **Host**: AMD EPYC 9R45, 16 vCPU, 61 GiB, Docker 29.1, shared with other work (load average
  about 1.5 at the start).

To run it again:

```sh
E2E_MEASURE=200 scripts/e2e-compose.sh                    # 1 then 3 workers
E2E_MEASURE=500 E2E_WORKERS="1 2 4" scripts/e2e-compose.sh
```

`e2e/measure.sh` holds the procedure.

## Writes per order

About 29 rows written per order, by table, from the cumulative counters of the first run (200
orders plus the 3 messages of the functional checks):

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

At rest (MiB):

| Service | Measured | ADR 10 budget per idle replica |
| --- | --- | --- |
| api (TypeScript) | 87 | 150 |
| worker (TypeScript), each replica | 39 to 49 | 150 |
| translator (TypeScript) | 47 | 150 |
| connectors (Go) | 9 to 11 | 50 |
| sftp-gateway (SFTPGo, Go) | 23 | 50 |
| PostgreSQL | 67 | none |

Under load, highest value (MiB):

| Service | 1 worker | 3 workers |
| --- | --- | --- |
| api | 99 | 132 |
| worker, each replica | 49 | 46 to 54 |
| translator | 171 | 256 |
| connectors | 11 | 14 |
| sftp-gateway | 25 | 24 |
| PostgreSQL | 71 | 97 |

Every service stays within its budget at rest. Under load, the translator keeps growing between
the two runs: from 47 MiB at the start, to 90 MiB at rest before the second run, and 256 MiB at its
peak. Part of this growth is the defect below.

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

**Fix**: key the cache by the content of the mapping (its JSON), with a bound. This goes in a
pull request of its own, with this reproduction as its test.

### An ERP format that names every file the same

The ERP format of `orders-to-csv` names every file `orders.csv`. The connectors never replace a
file: a conflict is for a person to look at (`CONFLICT`, then `failed`). So while the ERP has not
taken one `orders.csv`, every other order for that folder fails.

In the first attempt at these measurements, nothing took the files: **all 400 orders failed**.
In the runs above, a loop stood in for the ERP and took each file as soon as it appeared, and 10
or 11 orders per run still arrived before the previous file was gone.

To decide (for the founder or the connectors session):

- a file name per message in the ERP formats (an order number, the message id, a counter), and
  whether a format may keep a fixed name at all;
- or a delivery that waits and retries for a while when the name is taken, for ERPs that read
  one fixed file name.

## Not measured yet

- A steady rate (orders per second over several minutes) instead of a burst, to state the
  nominal load and check the 5 s objective against it.
- The translator alone, per core (ADR 10's 500 orders per second per core), and several
  translator replicas.
- Received over SFTP under load: the load here goes through a polled folder; #114 alone goes
  through SFTPGo.
- HOT updates (`n_tup_hot_upd`), autovacuum, and `pg_stat_statements` (to be loaded in
  `infra/postgres`).
- Outbound flows (#115) under load.
- The cost per 1,000 messages for the hosted offer.
