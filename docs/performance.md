# Performance

What Libredi promises about speed and memory, how each promise is measured, and which of them the
CI enforces. The promises are the initial objectives of
[ADR 10](adr/0010-service-boundaries-and-communication.md), section 7; they are objectives "to be
confirmed by measurement", and this page is where the measurement lives
([#183](https://github.com/imapanda/libredi/issues/183),
[#54](https://github.com/imapanda/libredi/issues/54)): the engine and the mapping runner one core
at a time, and the whole chain on the Compose stack
([End to end](#end-to-end-on-the-compose-stack)). The rewrite triggers of the `translator` are in
[ADR 4](adr/0004-language-per-service.md) and were checked in
[ADR 11](adr/0011-translator-language-checkpoint.md).

## Objectives

| Objective | Target | How it is measured | Threshold in the CI |
| --- | --- | --- | --- |
| Translator throughput | At least 500 typical orders per second per core. A typical order is the 100-line order (about 10 KB) on which [ADR 4](adr/0004-language-per-service.md) sized it; 20 lines, 80 lines and the 50 KB message of the rewrite trigger are reported too | CPU of one order, each on its own, with its 95th percentile: `bench/per-message.ts` for reading and validating, and the mapping runner's own benchmark (`packages/mapping/bench`, 90 % of the cost), added up as in [ADR 11](adr/0011-translator-language-checkpoint.md) | **Not met today: 345 orders of 100 lines per second per core** (1,430 for 20 lines), see [the mapping](#the-mapping-runner). **Enforced against regressions for the engine:** no fall of more than 20 % in the throughput of the tokenizer, splitter, parser, validator, validator with a registry and serializer against `main` (the gate below); there is no absolute check of the 500. **In the chain**, the whole stack delivered at most 56 orders per second for 0.4 to 0.7 core of translator on average (5 to 6 % of a core since the cache of compiled mappings of #330), see [End to end](#end-to-end-on-the-compose-stack). **Alone** (2026-12-12), one replica on two cores answered 680 to 780 requests a second for the fixture of 793 bytes, more than 20 times what the chain asked of it, see [Flows read from the database](#flows-read-from-the-database-2026-12-12). **Not yet for the mapping:** the same 20 % against `main` on `packages/mapping/bench`, to be added to the gate when the `translator` calls the runner |
| End-to-end latency | 95 % of messages delivered within 5 s of receipt at nominal load | Time between `received_at` of a message and its `delivered` transition, from the timestamps of the message lifecycle, by `e2e/measure.sh` on the Compose stack (by hand, with `E2E_MEASURE`, or in the manual run of the E2E workflow); a file waiting in the partner's folder for the next poll is not counted | **Met at a steady 20 orders per second, measured, not enforced:** 0.65 s at the 95th percentile for 10 minutes and 12,000 orders with one worker on `main` (2026-12-11, [below](#a-day-of-production-on-one-machine-2026-12-11)); 2.6 s with one worker and 2.1 s with three on the integration branch of 2026-12-01. A burst of 300 orders at once is not nominal load: 8.5 s with one worker, 3.8 s with three, 1.1 s with five. No job fails above 5 s yet; to add once the worker's design is settled |
| Memory per idle replica | 150 MiB for a TypeScript service, 50 MiB for a Go service | Resident memory of the container, read with `docker stats --no-stream` 30 s after it reports healthy, in `scripts/smoke-image.sh`; in the chain, `docker stats` at rest and every 2 s under load | **Met in the chain, not enforced:** api 87 to 101 MiB, worker 39 to 46, translator 47 at start and 109 after load since #330 (155 to 290 before it), connectors 9 to 13, SFTPGo 23 to 25 (see [Memory](#memory)). The smoke test checks health, user and shutdown, not memory; when added: fail above 150 MiB (TypeScript) or 50 MiB (Go) |
| Cost per 1,000 messages | Tracked for the hosted offer | Cost of the machines of a load test, divided by the messages it handled (a figure of the load test, in the report of the milestone) | None: it is a figure to follow, not a limit. **Roughly 25 to 31 CPU-seconds per 1,000 orders** for the whole stack on the Compose stack, under one euro cent of compute at a typical price per vCPU-hour; storage, disk and network are not counted |
| Memory on large interchanges | Bounded, whatever the size of the file (ADR 4) | Heap and buffers while parsing an interchange of 10 MB and of 100 MB: `bench/run.ts`, and `bench/gate.ts` for the exact bound | **Enforced:** the bytes the parser needs for one message (`parse.workingBytes`) and the memory of the whole tree (`parseInterchanges.retainedBytes`) may not grow by more than 25 % against `main` |

The rewrite triggers of the `translator` (95th percentile CPU above about 20 ms per typical 50 KB
message, more than 8 to 10 cores, unbounded memory, JSONata above about 70 % of the profile) are
limits of a different kind: they are checked at the checkpoints, the first of which is
[ADR 11](adr/0011-translator-language-checkpoint.md), with `bench/per-message.ts` (the 95th
percentile of the best case of each order, which leaves out the pauses of the machine) and the
benchmark of the mapping runner.

## What the engine does today

Figures of the generated file of the benchmark (1,087 orders of 80 lines, 9.25 MB), Node.js 26.12.1,
AMD EPYC 9R45, one core, a quiet moment of a shared machine, on 2026-11-30. They are the reference,
not the limit: the limit is the comparison with `main`. The detailed tables are in the
[README of the package](../packages/edifact/README.md#benchmark).

| Metric of the gate | Result |
| --- | --- |
| `tokenizer.mbps` | 478 MB/s |
| `split.mbps`, `split.msgps` | 186 MB/s, 21,900 messages/s |
| `parse.mbps`, `parse.msgps` | 143 MB/s, 16,800 messages/s |
| `validate.mbps`, `validate.msgps` | 137 MB/s, 16,100 messages/s |
| `validateRegistry.mbps`, `validateRegistry.msgps` | 48 MB/s, 5,600 messages/s |
| `serializeData.mbps`, `serializeData.msgps` | 74 MB/s, 8,700 messages/s |
| `parse.workingBytes` | 40 KiB (the arrays of one message) |
| `parseInterchanges.retainedBytes` | 32.6 MiB for 9.25 MB (3.7 times the input) |

The CPU of one order, read and validated against a registry (95th percentile, `bench/per-message.ts`):
72 µs for 20 lines, 212 µs for 80, 250 µs for 100, 1.14 ms for 480 (a 50 KB message).

### The mapping runner

[`packages/mapping`](../packages/mapping/README.md) runs the mappings; its benchmark gives the
throughput, one core, the order to CSV rows mapping of
[`contracts/mapping/examples`](../contracts/mapping/README.md) with the number of lines that says
(one document at a time on the main thread, 95th percentile of runs of 3 s):

| Lines | Documents per second | p50 | p95 | In a pool, per worker |
| ---: | ---: | ---: | ---: | ---: |
| 3 | 12,100 | 0.08 ms | 0.09 ms | 9,300 |
| 20 | 1,830 | 0.54 ms | 0.63 ms | 1,760 |
| 80 | 460 | 2.16 ms | 2.26 ms | 443 |
| 100 | 390 | 2.55 ms | 2.65 ms | |
| 480 | 78 | 12.75 ms | 12.99 ms | |

Added to reading and validating, an order of 100 lines costs 2.9 ms (345 per second per core) and a
50 KB message 14.1 ms, against 20 ms. The mapping is 90 % of it, which is why the work to reach the
objective is on the mapping and not on the language ([ADR 11](adr/0011-translator-language-checkpoint.md)).

### The other parts of milestone 2

- **ERP formats** ([`packages/erp-formats`](../packages/erp-formats)): reading and writing CSV,
  fixed-width, JSON and XML files. No benchmark yet; the checkpoint of milestone 3 measures the
  writing of the ERP file with the rest.
- **Partner overrides** ([`docs/partner-overrides.md`](partner-overrides.md)): applying a document
  costs nothing once it is applied (the result is cached for a pair of objects) and about 50 µs the
  first time on the small test registry; validating with overrides is as fast as without. They are
  not part of the gate: the harness does not pass overrides to the base, which has none.

## End to end, on the Compose stack

Measured on 2026-12-01 on the Compose stack of the integration branch
([#325](https://github.com/imapanda/libredi/pull/325)): PostgreSQL 18 with pgmq, `api`, `worker`
(1, 3, then 5 replicas), `translator` (one replica, 16 mapping threads), `connectors` and
`sftp-gateway` (SFTPGo), each service on its own PostgreSQL login. The load is distinct fictitious
orders (the ORDERS of the reference flow `orders-to-csv`), picked up from a partner folder by the
connectors, and each goes through the api, the worker (parse, validate, map through the translator,
render the CSV) and the delivery to the ERP folder. One run per configuration, on a shared
development host (16 vCPU, 61 GiB): these are orders of magnitude, not a benchmark. The full report,
with the method, the defects found and what is not measured yet, is
[#348](https://github.com/imapanda/libredi/pull/348)'s `docs/research/measurements-2026-12.md`.

### Throughput and latency

A burst of 300 orders, all dropped in the folder at once:

| | 1 worker | 3 workers | 5 workers |
| --- | --- | --- | --- |
| Throughput | 25 orders/s | 50 orders/s | 56 orders/s |
| Latency p50 / p95 | 7.7 s / 8.5 s | 2.7 s / 3.8 s | 0.8 s / 1.1 s |
| Jobs waiting for a worker, at most | 259 | 166 | 5 |

An earlier run of 200 orders gave 24 and 45 orders/s with one and three workers.

A steady 20 orders per second for 30 seconds (600 orders, after #330), which is what "nominal load"
means here:

| | 1 worker | 3 workers |
| --- | --- | --- |
| Throughput | 17.5 orders/s, the pace of the arrivals | 18.2 orders/s |
| Latency p50 / p95 / highest | 2.1 s / **2.6 s** / 2.9 s | 1.3 s / **2.1 s** / 2.3 s |
| Mean CPU: worker / translator / PostgreSQL | 19 % / 4 % / 11 % | 5 to 9 % each / 2 % / 9 % |

(41 and 26 of the 600 orders ended `CONFLICT`: the ERP format wrote every file as `orders.csv`, and
the connectors never replace a file. Since the decision of 2026-12-04 in
[ADR 12](adr/0012-message-flow-between-services.md), each message gets its own ERP file name by
default.)

What limits the throughput, from the CPU of each container:

- **Up to three workers, the workers.** The files arrive faster (88 a second) than a worker takes
  them, and wait in the `messages` queue. Yet a worker uses 13 to 25 % of a core: each job is a
  chain of round trips (PostgreSQL, the archive, the translator over HTTP), one job at a time per
  worker. Replicas, or several jobs at a time per worker, raise the throughput almost linearly.
- **With five workers, the arrival of the files:** the folder poller of the connectors reads,
  archives and hands over one file after the other, one poll every 2 s.
- **Not PostgreSQL** (11 to 16 % of a core, about 13 transactions per order) **and not the
  translator** (not saturated; one replica is enough at these rates).

### Writes per order

PostgreSQL writes about **29 rows, 13.6 transactions and 13 KiB of WAL per order** (the difference of
`pg_stat_user_tables`, `pg_stat_database` and the WAL position around a batch). By table:

| Table | Rows per order | Why |
| --- | --- | --- |
| `pgmq.q_messages` | 9 | three worker jobs per order, each sent, read (an update of `read_ct`), then deleted |
| `api.messages` | 5 | the intake (1 insert), then one update per state |
| `api.transitions` | 4 | parsed, validated, mapped, delivered |
| `pgmq.q_worker_events`, `pgmq.q_connectors_deliver` | 3 and 3 | the result of the delivery, and the delivery job |
| `pgmq.a_connectors_deliver` | 1 | the delivered job is archived, not deleted |
| `api.archive_objects` | 2 | the received file and the CSV |
| `api.outputs`, `api.output_files` | 2 to 3 | the CSV and its delivery |

At 100,000 orders a day that is about 1.4 million transactions and 1.2 GiB of WAL (arithmetic on the
figures above). What it says about the schema, which ADR 10 asks of this measurement: nine of the 29
rows are the three steps of the worker on `messages`, so parse, validate and map as one job would
save 6 rows and 2 transactions per order, a decision on the worker's design and not on the schema;
`api.messages` is updated at every step, which its `fillfactor = 80` and the absence of an index on
`state` keep on the page (`n_tup_hot_upd` has not been checked yet).

### Memory

Resident memory of the containers, in MiB:

| Service | At rest | Highest under load | ADR 10 budget per idle replica |
| --- | --- | --- | --- |
| `api` | 87 to 101 | 102 to 107 | 150 |
| `worker`, each replica | 39 to 46 | 46 to 54 | 150 |
| `translator` | 47 at start, 109 after load | 119 to 130 | 150 |
| `connectors` (Go) | 9 to 13 | 12 to 15 | 50 |
| `sftp-gateway` (SFTPGo, Go) | 23 to 25 | 25 | 50 |
| PostgreSQL | 66 to 110 | 72 to 123 | none |

The translator figures are those after #330, which compiles a mapping once per mapping thread
instead of once per request. Before it, the translator kept up to 256 compiled copies per thread:
155 to 290 MiB at rest after load, 295 MiB at most, and one order in about 180 per thread ended
`OUT_OF_MEMORY`. The measurement found that defect.

### Failures

Two runs of 500 orders with five workers, three translators and two connectors replicas, killing
(SIGKILL) a random replica of the worker, the translator or the connectors about every second, and
restarting it a second later: 72 replicas killed in all. **No order was lost and none was applied
twice**: each message has a final state, each delivered order is in the ERP folder exactly once, no
state was entered twice, and the queues are empty at the end. 451 and 422 orders were delivered; the
others ended `CONFLICT` (the fixed file name above) or, once, `OUT_OF_MEMORY` (#330).

### Against the objectives of ADR 10, section 7

| Objective | Measured | Verdict |
| --- | --- | --- |
| `translator`: 500 typical orders per second per core | 345 per core for an order of 100 lines (CPU of reading, validating and mapping, above); in the chain, 56 orders/s at most for 0.4 to 0.7 core | **Not met** per core. The chain was limited by the workers and the folder poller, not by the translator; alone (2026-12-12), one replica on two cores answered 680 to 780 requests a second for the fixture of 793 bytes, about 1.4 to 2.6 ms of CPU each |
| 95 % of messages delivered within 5 s of receipt, at nominal load | p95 2.6 s at 20 orders/s with one worker, 2.1 s with three | **Met** at 20 orders per second. A burst of 300 at once is not: 8.5 s with one worker, 3.8 s with three |
| Memory per idle replica: 150 MiB (TypeScript), 50 MiB (Go) | 39 to 109 MiB, and 9 to 25 MiB | **Met** since #330 |
| Cost per 1,000 messages | 25 to 31 CPU-seconds per 1,000 orders | **Rough**, sampled every 2 s; one figure to follow |
| Per-service benchmarks in CI with regression thresholds | the engine, in the gate above | **Partly**: not yet for the mapping runner, the translator, the api or the worker |
| PostgreSQL and pgmq load test with the real number of writes per message | 29 rows, 13.6 transactions, 13 KiB of WAL per order | **Done** for one flow, in a burst and at a steady rate |

### A day of production on one machine (2026-12-11)

Measured again on `main` (`0b8ab2d`) for the production of v1.0, one Linux machine with Docker
Compose, with the merged worker, which takes four jobs at a time (`LIBREDI_WORKER_CONCURRENCY`) and
one queue job per order. Same shared development host (16 vCPU, 61 GiB), same flow and fictitious
orders of 793 bytes, with `e2e/measure.sh`, which now also reports the growth of the database and
of the archive, HOT updates, dead rows and autovacuum.

**The volume.** ADR 10 sets no daily figure; this page reasons with 100,000 orders a day, 1.2 a
second on average. A steady **20 orders a second for 10 minutes, 12,000 orders**, is seventeen times
that average: the busiest hour of such a day, held. Then a burst of 3,000 orders at once, to find
the ceiling.

| | Steady 20/s, 10 min, 1 worker | Burst of 3,000, 1 worker | Burst of 3,000, 3 workers |
| --- | --- | --- | --- |
| Delivered | 12,000 of 12,000 | 3,000 of 3,000 | 3,000 of 3,000 |
| Throughput | 20.0 orders/s, the pace of the arrivals | 29.3 orders/s | 21.1 orders/s |
| Arrivals (first to last received) | 600.6 s | 101.3 s | 142.0 s |
| Latency p50 / p95 / highest | 0.40 / **0.65** / 0.96 s | 0.89 / 1.46 / 1.80 s | 0.42 / 0.63 / 0.81 s |
| Jobs waiting, at most: `messages`, `connectors_deliver` | 22, 37 | 94, 45 | 5, 35 |
| Mean (highest) CPU: worker, PostgreSQL, translator, api | 28 (83), 19 (47), 10 (34), 4 (28) % | 34 (100), 23 (63), 13 (53), 8 (34) % | 11 to 13 each, 20 (77), 9 (33), 6 (30) % |
| Highest memory: worker, translator, api, PostgreSQL | 109, 168, 139, 139 MiB | 62, 124, 122, 109 MiB | 47 to 93, 147, 145, 184 MiB |

**PostgreSQL per order**, the same in the three runs: **27 rows, 11 to 13.5 transactions, 11 to
12 KiB of WAL, and 3 to 4 KiB more database** (tables and indexes). The merged worker writes fewer
rows than the integration branch measured above (29 rows, 13.6 transactions): one queue job per
order instead of three. **98 % of the updates of `api.messages` are HOT** (92 to 96 % in the
bursts), and those of `api.documents` and `api.output_files` 94 to 100 %: no index is touched when a
state moves. Autovacuum keeps up: 2 to 10 runs per busy table during a run, the queue tables
(`pgmq.q_*`) under about 2,000 dead rows each and under 600 kB, `api.messages` under 1,700 dead rows.

**What sets the pace: the intake of the folder, as far as these runs show.** In both bursts the
throughput follows the arrivals (29.3 orders a second for 29.6 received, 21.1 for 21.1): the
orders are received one file after the other (read, archived, handed to the api's intake), and with
three workers the `messages` queue never holds more than five jobs. That pace is not a fixed limit
of the connectors, whose CPU stays at 3 to 6 %: it fell from 30 to 21 files a second when three
workers took the jobs, which points to contention on the api and PostgreSQL (77 % of a core at its
peak with three workers) behind a sequential intake. One worker, four jobs at a time, kept up with
30 orders a second at 1.5 s p95, but at its limit: a full core at its peaks and 94 jobs waiting.
To go further: an intake that hands several files over at once (or the endpoints split over
several connectors), then more worker replicas, then PostgreSQL, measured again at each step.

**What limits the machine: the files of the archive, before the disk.** Each order leaves 4
archive objects (the file received, the tree of its message, the result of the mapping, and the
CSV) of a few hundred bytes to a few KiB each, so each takes a block of 4 KiB and an inode, and its
folders (`objects/<2 hex>/<2 hex>/`) one more of each until the 65,536 of them exist: the archive
grew by **28 to 31 KiB per order** in the bursts, and about 16 KiB once its folders exist (4 blocks
of 4 KiB: computed, not measured). At 100,000 orders a day:

| | Per day | Per month |
| --- | --- | --- |
| Database (tables and indexes) | about 0.33 GiB | about 10 GiB |
| WAL written (recycled, but it is what backups and a replica would carry) | about 1.1 GiB | |
| Archive, space | about 1.5 GiB | about 46 GiB |
| Archive, files (inodes) | about 400,000 | about 12 million |

An ext4 file system keeps one inode per 16 KiB by default, 13 million on 200 GiB: **the archive
runs out of files in about a month while three quarters of its space is free.** For small orders,
make the archive's file system with more inodes (`mkfs.ext4 -i 4096`), or use XFS (which allocates
them as it goes). An archive in S3 would have no such limit: `@libredi/archive` has the driver, and
no service can be configured with it yet. `scripts/check-storage.sh` measures both, and
`LibrediStorageOutOfFiles` alerts at 80 % of the files ([operations](operations.md#storage)). Larger
orders (a typical one is about 10 KB) take more space and the same number of files. Nothing is
purged yet ([#456](https://github.com/imapanda/libredi/issues/456)).

**What an object costs.** Two flushes to disk, its bytes then its name, which is what makes an
acknowledged file survive a power cut; one more for the first object of each of the 65,536 folders
after a service starts, and one in all for bytes that are already there. Objects stored at the same
time share the commits of the file system's journal: a job that stores many of them goes faster by
storing several at once than one after the other.

### Flows read from the database (2026-12-12)

Measured again after [#478](https://github.com/imapanda/libredi/pull/478), since which the worker
reads each flow and its mapping versions from PostgreSQL (`api.worker_flow`) instead of files, and
keeps them until the configuration changes (a notification on `libredi_configuration`) or for a
minute at most. Same host, flow, orders and script; `e2e/measure.sh` now also counts the reads of
flows (PostgreSQL's statistics of functions) and measures the translator alone. Each container runs
within the CPU that `compose.yaml` gives it: one core for the worker, the api and the connectors,
two for the translator and PostgreSQL. Other work ran on the shared host meanwhile, as on
2026-12-11.

| | Steady 20/s, 10 min, 1 worker | Burst of 3,000, 1 worker | Burst of 3,000, 3 workers | Burst of 3,000, 1 worker, archive fixed |
| --- | --- | --- | --- | --- |
| Delivered | 12,000 of 12,000 | 3,000 of 3,000 | 3,000 of 3,000 | 3,000 of 3,000 |
| Throughput | 20.0 orders/s, the pace of the arrivals | 34.1 orders/s | 20.9 orders/s | 34.5 orders/s, the pace of the arrivals |
| Arrivals (first to last received) | 600.6 s | 85.9 s | 143.5 s | 86.6 s |
| Latency p50 / p95 / highest | 0.39 / **0.65** / 1.02 s | 0.60 / 2.17 / 2.55 s | 0.44 / 0.66 / 1.27 s | 0.43 / 0.63 / 0.70 s |
| Reads of a flow from the database | 10 | 2 | 9 | 2 |
| Jobs waiting in `messages`, at most | 13 | 148 | 7 | 12 |
| Mean (highest) CPU: worker, PostgreSQL, translator | 29 (75), 20 (46), 10 (31) % | 48 (99), 28 (63), 16 (56) % | 14 each, 22 (83), 10 (46) % | **12 (38)**, 26 (62), 9 (22) % |
| PostgreSQL per order: rows, transactions, WAL | 27.3, 12.0, 12.0 KiB | 26.8, 11.3, 11.3 KiB | 27.1, 13.3, 12.2 KiB | 27.0, 11.5, 11.1 KiB |

**The flows cost the database nothing measurable.** A worker reads a flow when it first needs it
and again once its copy is a minute old: 10 reads in 10 minutes, 2 in a burst of 86 s, 9 for three
workers in 144 s, whatever the number of messages. Consumers that miss the same flow at once share
one read. At 20 orders a second, the latency is that of the flows read from files on 2026-12-11
(0.65 s at the 95th percentile both times). In the burst with one worker the files arrived faster
than then (35 a second against 30), and the worker, at its one core, let up to 148 jobs wait
against 94: 2.2 s at the 95th percentile against 1.5 s.

**The translator alone, two cores**, from a client in the worker's container, the mapping of the
flow on the trees the bursts archived. The mapping as the api stores it has its fixtures (4,272
bytes of JSON); as the worker sends it since this measurement, without them (2,714 bytes), as the
translator never runs them:

| Mapping, requests at a time | Requests/s | p50 / p95 | Translator CPU, mean (highest) |
| --- | --- | --- | --- |
| Stored, 1 | 222 to 224 | 4.3 / 5.3 to 5.8 ms | 58 to 64 (78) % |
| Stored, 4 | 499 to 519 | 7.4 to 7.5 / 8.9 to 11.2 ms | 90 to 158 (166) % |
| Stored, 16 | 495 to 654 | 22.1 to 31.0 / 38.5 to 47.4 ms | 108 to 125 (193) % |
| Sent, 16 | 626 | 23.0 / 42.0 ms | 126 (202) % |
| Stored, 1, archive fixed | 233 | 4.2 / 4.7 ms | 38 (53) % |
| Stored, 16, archive fixed | 784 | 19.3 / 29.2 ms | 70 (141) % |
| Sent, 16, archive fixed | 679 | 20.0 / 33.8 ms | 54 (103) % |

(Two runs before the fix below, one after; the CPU is sampled every 2 s, coarse for runs of 3 to
9 s.) Before the fix, one translator replica answered 500 to 650 requests a second at its two cores;
after it, 680 to 780 without reaching them, the client (one core) being the limit: **more than 20
times what the chain asked of it** (20 to 35 orders a second). Without the fixtures the body is a
third smaller; the difference in throughput is within the noise of the host.

**What the profile found: 1 MiB for each read of the archive.** The filesystem archive read each
object into a new buffer of 1 MiB, and took a second one to see the end of the file: 2 MiB
allocated and zeroed to read an order of 2 KiB, for each of the files the worker and the
translator read for each message. Each read now takes what is left of the file and one byte more,
up to 1 MiB. Measured in the process (the worker's pipeline on PostgreSQL, 1,000 orders one after
the other, the translator stubbed, two runs each; the translator in a process of its own, 5,000
requests 1, 4 or 16 at a time, several runs):

| Per order or request | Before | After |
| --- | --- | --- |
| Worker, CPU of the process | 10.9 to 11.6 ms | 3.4 to 4.8 ms |
| Worker, garbage collection, share of the run | 6.4 % | 0.3 % |
| Translator, CPU of its main process (HTTP, checks, archive) | 1.6 to 1.8 ms | 0.6 to 0.7 ms |
| Translator, CPU with its mapping processes | 2.7 to 3.6 ms | 1.4 to 2.6 ms |

The worker spends the rest of a job waiting: 93 % of its time in the profile is idle, for round
trips to PostgreSQL, the archive's writes (each flushed to disk) and the translator, which the
four consumers of a worker overlap. The translator's main process, the one thread that serves
every request of a replica, can now take about 1,500 requests a second instead of 600; the rest of
its CPU is the mapping itself (JSONata, about the same with `TRANSLATOR_ISOLATION=thread`).

**What sets the pace now: the intake.** With the archive fixed, one worker kept pace with the
burst on an eighth of a core (12 % on average, 38 % at its highest, against 48 % and 99 %), with
0.63 s at the 95th percentile instead of 2.17 s and 12 jobs waiting at most instead of 148: what
three workers did before. The throughput is that of the arrivals (34.5 orders a second for 34.6
received): the connectors hand the files of the folder over one after the other, the limit found on
2026-12-11. The next step is that intake (several files at a time, or the endpoints spread over
several connectors), not the worker, the translator or PostgreSQL (26 % of a core on average).

### The pilot's volume, both ways (2027-01-02)

Measured on `main` (`9c0f2dde`) with `E2E_SCENARIOS=0 E2E_LOAD=480 scripts/e2e-compose.sh`
(`e2e/load.sh`): the first production setup, two partners with an SFTP and an FTP server of their
own, orders in and despatches out, a CONTRL for each. One replica of each service, within the limits
of `compose.yaml`.

**Read the times as an upper bound.** The machine (16 vCPU, 61 GiB) was saturated by other work,
with a load average of 60 to 85: latencies and CPU are those of a stack that waits for its turn. The
counts, the sizes and the memory do not depend on it.

**The volume.** The [pilot's exit criteria](pilot-exit-criteria.md) ask for 500 messages in four
weeks. This run takes 50,000 messages a day, sent in ten hours: 1.4 files a second. On top, every
minute, a burst of 20 a second for 10 seconds, so 4.7 files a second on average for 8 minutes. Half
are orders of 3, 20 and 90 lines, half are despatches, and two files have exactly the size limit,
50 MiB (1,243 orders of about 42 KB each).

**Nothing lost, nothing twice:** 2,273 files sent and 1,135 CONTRL of the partners made 3,408
messages, each in its final state. The 4,757 orders and despatches in them arrived once, every order
got its CONTRL, and no control reference was used twice.

| | Steady, 559 files | In a burst, 1,712 files | 50 MiB, 2 files |
| --- | --- | --- | --- |
| | p50 / p95 / p99 | p50 / p95 / p99 | both |
| Sent to recorded: the poll (every 2 s, twice), the download, the intake | 3.2 / 4.3 / 4.9 s | 3.9 / 5.7 / 6.4 s | 3.7, 4.4 s |
| Recorded to read: the worker's queue | 0.03 / 3.9 / 8.5 s | 1.1 / 9.9 / 10.3 s | 1.5, 1.6 s |
| Read, mapped and written | 0.05 / 0.14 / 0.23 s | 0.06 / 0.11 / 0.21 s | 64, 74 s |
| Mapped to delivered: the queue, the transfer | 0.35 / 0.62 / 1.3 s | 0.39 / 1.1 / 2.3 s | 2.7, 2.8 s |
| **Recorded to delivered** | 0.48 / **4.4** / 9.0 s | 1.6 / **10.4** / 12.0 s | 68, 78 s |

The objective (95 % within 5 s at nominal load) holds in the steady minutes, barely, and not for what
comes in a burst.

**The first bottleneck: two jobs of one partner that wait for each other.** 47 deadlocks in 8
minutes. An order that asks for a CONTRL takes the queue's notification row, then the partner's
counter of references; a despatch to the same partner takes them the other way round. PostgreSQL ends
one after a second, and its job is tried again 4 to 6 seconds later. Nothing is lost, but the other
jobs wait ([#699](https://github.com/imapanda/libredi/issues/699)).

The same load with the change that removes it
([#851](https://github.com/imapanda/libredi/pull/851), on `main` a few hours later, the machine as
busy): **no deadlock, no job tried again**, and within the objective in the bursts too.

| 95 % of the files within | Before | With #851 |
| --- | ---: | ---: |
| Steady: the worker's queue | 3.9 s | 0.13 s |
| Steady: recorded to delivered | 4.4 s | **0.73 s** |
| In a burst: the worker's queue | 9.9 s | 2.6 s |
| In a burst: recorded to delivered | 10.4 s | **3.0 s** |

| Container | At rest | Highest | Of its limit | CPU, mean (highest) |
| --- | ---: | ---: | ---: | ---: |
| worker | 32 MiB | 308 MiB | 60 % of 512 | 14 (97) % |
| translator | 41 MiB | 163 MiB | 21 % of 768 | 18 (103) % |
| api | 79 MiB | 127 MiB | 25 % of 512 | 5 (41) % |
| postgres | 124 MiB | 144 MiB | 14 % of 1,024 | 16 (56) % |
| connectors | 9 MiB | 27 MiB | 10 % of 256 | 5 (18) % |
| sftp-gateway, mcp, web, proxy | 24 to 55 MiB | 28 to 56 MiB | 22 % at most | 2 % at most |

Seen every few seconds: a shorter peak is not in them. The worker's is the 50 MiB files: two at once
were not tried.

**What a message leaves** (CONTRL counted as messages): 5.0 KiB of database, 5.1 files of the archive
and, less what an idle stack writes, 16 KiB of journal and 15 transactions. The archive grew by
131 KiB a message, most of it the two files of 50 MiB and the trees made of them: not a figure to
extrapolate. At most 157 jobs waited for the worker, and PostgreSQL held 22 connections of 200.

**A file of many messages** is another matter. The same 50 MiB made of 6,309 orders of 90 lines,
within every limit, outlasted the 5 minutes of a job and began again from zero
([#720](https://github.com/imapanda/libredi/issues/720)). Since
[#817](https://github.com/imapanda/libredi/pull/817) it goes through: in the ERP's folder 208 s
after it was sent, in a run of 4 minutes with the same traffic around it
(`E2E_LOAD_DESCRIPTIONS=1`, `main` at `e6890a68`, the machine as busy), the worker at 43 % of its
memory. 1,703 messages, none lost, none twice. Meanwhile 5 % of the other files waited 25 to 30 s
in the worker's queue; with [#851](https://github.com/imapanda/libredi/pull/851), 0.8 s, and the
large file took 66 s from recorded to delivered instead of 203 s
([#992](https://github.com/imapanda/libredi/issues/992)).

**One partner sends 120 files a minute at most by default** (`LIBREDI_PARTNER_FILES_PER_MINUTE`), then
waits for the next minute. The limit was raised for this run, as two partners stand for all of them.
The bursts of 2026-12-11 and 2026-12-12 above came from one partner before the limit existed:
`E2E_MEASURE` and `E2E_CHAOS` raise it too.

### 500 partners and 2,000 flows (2027-01-02)

Measured the same night, on the same saturated machine, with `E2E_SCENARIOS=0 E2E_SCALE=500
scripts/e2e-compose.sh` (`e2e/scale.sh`). Each partner had two flows each way; the script now makes
one outbound and three inbound, as an endpoint of the ERP is the source of one outbound flow only
([#1006](https://github.com/imapanda/libredi/pull/1006)).

- **Made through the api** in 61 s, 8 requests at a time: 500 partners, 1,000 endpoints, 2,000 flows.
- **The connectors** with 1,000 more endpoints, 500 of them polled every 10 s: ready in 7 s, 22 MiB,
  9 connections to PostgreSQL. At rest they took 9 % of a core, and **PostgreSQL 41 %**, against 4 %
  before, probably for the turns the connectors take at each poll.
- **An order of every partner at once**: each in its own ERP folder within 33 s, once.
- **A flow changed while its orders come in**: the first message ran the change 2.6 s after it, the
  last ran the version before 0.5 s after it. No restart.

| The console asks for | Items | Size | p50 / p95 |
| --- | ---: | ---: | ---: |
| Flows | 2,007 | **3.9 MB** | 98 / 114 ms |
| Endpoints | 1,016 | 204 KiB | 9 / 50 ms |
| Partners | 505 | 113 KiB | 6 / 9 ms |
| A page of messages, their counts, the alerts, the audit log | | 14 KiB at most | 7 ms at most |

The list of flows sends each flow whole
([#838](https://github.com/imapanda/libredi/issues/838)). With 7 flows it takes 2 ms.

### Reception over SFTP

Measured on 2027-01-02 with `LIBREDI_TEST_GATEWAY_LOAD=full scripts/test-sftp-intake.sh`: SFTPGo in
one container with the limits of `compose.yaml` (1 CPU, 512 MiB), in front of the real hook and
sweeper of the connectors, whose api is a stand-in that answers in 5 ms. The machine was shared and
busy, so the times are an order of magnitude; the counts are checked by the test.

| | Files | Taken |
| --- | --- | --- |
| 200 partners at once, 5 files each, while another sends 10,000, one call of the api in ten failing | 11,000 | All, once each: 9,700 to 9,900 by the hook as they came, the others by the sweeper, within 30 s |
| After an outage in which a partner sent 10,000 files under one name and 200 others 3 each | 10,600 | All, in the order of each partner, in 40 s, with 4 calls of the api at once at most |

The gateway took 309 MiB at most, and from 33 to 209 threads, one for each transfer that waits for
the disk (`pids_limit` is 1024 for it).

### The database at a year of production (2027-01-01)

What the api's queries read when the tables are large: 2.2 million messages received over a year, of
which retention leaves 2.08 million, with 8.2 million moves, 2.5 million documents and 2.5 million
entries of the audit log, for 200 partners in each of the two environments (9 GB, made by
[the seeding tool](../packages/db/README.md#a-database-of-a-year)). PostgreSQL has the limits of
`compose.yaml`: 1 GiB of memory, 2 CPUs.

The figure that counts is the **pages of 8 KB read**, from `EXPLAIN (ANALYZE, BUFFERS)`: it is the
same on any machine, while the time depends on what the memory holds already. Reading 100,000 pages
took 0.2 to 1 second when they were in memory, and 5 to 15 seconds from the disk.

| Query | Pages before | Pages after |
| --- | --- | --- |
| `GET /messages`, the newest 50 | 262 | 265 |
| in progress (`mapped`: 15 in the year) | 98,844 | 417 |
| the failed messages of a partner with little traffic | 122,435 | 2,098 |
| the messages of a partner with little traffic | 5,038 | 311 |
| a week six months ago | 67,456 | 263 |
| a week eleven months ago | 110,833 | 263 |
| a part of a file name that one message has | 128,977 | 666 |
| a part of a file name that none has | 129,640 | 23 |
| `GET /messages/counts`, 7 days | 2,781 | 2,888 |
| `GET /messages/counts`, 30 days | 98,783 | 12,446 |
| `GET /audit`, the newest 50 | 7 | 12 |
| of an action done now and then (`partner.update`) | 140,134 | 55 |
| of an action nobody did (`token.create`) | 140,117 | 3 |
| of the console only | 140,194 | 51 |
| of the `test` environment | 140,194 | 42 |

What changed:

- **An index for each filter, in the order of the list** (migration 0039): a page then stops after its
  50 rows, however rare they are. Before, PostgreSQL read from the newest row until the page was full,
  so that a filter that few rows pass read the whole table: a search without a result was the slowest
  one.
- **No index on `state`**: it would make every move of a message write to all the indexes of the
  table. Failed messages and duplicates are found by what only they have (an error, an original), and
  the messages in progress are in a small table of their own. A BRIN index on `state` was tried:
  it read 485 pages on a table only added to, and the whole table once rows had been removed and
  others had taken their place, as retention does every hour.
- **The list is in the order of reception**, no longer of the ids, so that a period of the past is
  read where it is.
- **`random_page_cost = 1.1` and `jit = off`** for PostgreSQL: with the default of 4, made for disks
  with a spindle, it read the whole table for the counts of 30 days. Compiling the larger queries took
  0.2 to 0.4 second at each run.

**Alerts** (migration 0051), on 473,000 messages, of which 15,700 in the nine days that alerts look
back. Each minute and for each environment, the worker looks for what needs a person:

| A sweep of production | Pages before | Pages after |
| --- | --- | --- |
| 313 messages to tell of | 30,512 | 3,476 |
| 36 of them, without the failures | not measured | 595 |
| the console's list, while 65,000 messages wait for an acknowledgement | 655,079 | 54,926 |

Before, it read every message of these days, and the last move of each one sent: it cost more the more
traffic, whatever was wrong. Now it starts from the rows that wait: the failed messages, those in
progress, and the acknowledgements awaited. The list of alerts of the console asks the same function.

**Retention** (migration 0041), on 473,000 messages of the same year, half of them past a
retention of six months, invoices kept longer:

| | Pages before | Pages after |
| --- | --- | --- |
| To find the next 1,000 messages to remove | 2,183,078 | 16,302 |
| A job that removes them, with their 4,700 files | 2,611,901 | 446,887 |
| The dry run, every hour | 4,377,916 | 166,699 |

Before, each job found all that was past its retention, then took the first 1,000, so that a job cost
more the larger the table; and it began at the oldest again, past the messages that stay. Now it
reads in the order of reception, stops at 1,000, and the next one goes on from there. What is left is
the removal itself: each archived file is looked for in the five places that may refer to it, twice
(by the sweep, then by the foreign keys), at random places of large indexes.

**Autovacuum** keeps up with its default settings, and no table has settings of its own:

- After 230 jobs of a sweep (134,000 messages and 535,000 rows of the archive removed in 222 seconds,
  10 KB of WAL for each message), 0 to 4 % of the rows of the large tables were dead. While a job ran,
  the lists read the same number of pages as without it.
- With statistics 35 days old, which the default thresholds allow on such a table, the counts of a
  week, the newest messages, the alerts of a sweep and the day of a partner took the same plans and
  read the same pages as with fresh ones.

**Connections**: each costs PostgreSQL 3.4 MB once it has done the work of a worker or of the api (190
connections, 5 rounds each). With the 150 MB that they share and what the system keeps for them, 100
take 560 MB of the 1 GiB of the container, and 190 take 910 MB: the 200 that `compose.yaml` allows leave
nothing for a sort or for the files in memory ([connections](operations.md#connections)).

**Backup and restore**, on 332,000 messages (1.7 GB): a dump of 274 MB in 26 seconds
([backup](backup.md#at-volume)).

Still proportional to the table, and why:

- A list of the `delivered` or `acknowledged` messages where there are none reads them all: these are
  the states nearly every message ends in, and an index would cost each of them.
- A search of one or two characters that no recent file name has: the index knows groups of three.
- The gauges of the messages, counted by the api every minute, read 4.1 million pages (17 seconds):
  [#653](https://github.com/imapanda/libredi/issues/653).

To measure again: fill a database with the seeding tool, and run `EXPLAIN (ANALYZE, BUFFERS)` on the
queries of `services/api/src/storage`. `volume.test.ts` there checks on 30,000 messages, at each pull
request, that a page reads a few pages of the tables.

### What is not measured yet

- A steady rate above 20 orders a second for minutes, and for hours (autovacuum of a large
  `api.messages`).
- A poller that hands several files over at once: the limit found on 2026-12-11.
- Several translator replicas, and the translator alone on orders of a typical size (measured alone
  on 2026-12-12 on the fixture of 793 bytes only).
- The pilot's volume on a quiet machine of the size of the first production (the times of
  2027-01-02 are those of a saturated one), and for hours.
- Reception over SFTP with the real api behind it (the load of the chain goes through a polled
  folder), and the outbound flows.
- `pg_stat_statements` (not loaded in the image of `infra/postgres`).
- The cost for the hosted offer beyond CPU: storage, disk and network.
- Orders of a typical size (about 10 KB, 100 lines): the fixture is 793 bytes, which sets the
  space of the archive, not its number of files.

To measure again (each batch also counts the reads of flows, and the run ends with the translator
alone, `E2E_TRANSLATOR_REQUESTS` requests, 2,000 by default):

```bash
E2E_MEASURE=300 E2E_WORKERS="1 3 5" scripts/e2e-compose.sh                 # a burst of 300 orders
E2E_MEASURE=600 E2E_RATE=20 E2E_WORKERS="1 3" scripts/e2e-compose.sh       # 20 orders a second
E2E_MEASURE=12000 E2E_RATE=20 E2E_WORKERS=1 scripts/e2e-compose.sh         # the busiest hour, 10 min
E2E_CHAOS=500 E2E_CHAOS_RUNS=2 scripts/e2e-compose.sh                      # replicas killed
```

## The gate

`performance` in [`ci.yml`](../.github/workflows/ci.yml) runs on every pull request that touches the
engine (`packages/edifact`, the workflow, `.nvmrc`, `scripts/bench-gate.sh`). The engine has no
dependency, so nothing is installed. It checks out the pull request (the merge of the pull request
with the base) and the tip of the base, and `scripts/bench-gate.sh` measures both with the harness
of the pull request, `packages/edifact/bench/gate.ts`, and compares them with `bench/compare.ts`.
The table is written to the summary of the run, the numbers are kept as the artifact
`engine-benchmark` for 30 days, and the job is one of those that `CI result` waits for.
**How the noise of a shared runner is handled.** A runner is a virtual machine that other jobs
share: the same code can be 30 % faster or slower from one run to the next. So the pull request is
not compared with numbers taken on another day:

- **Same job, same machine.** The base and the pull request are measured one after the other, six
  times each, alternating who goes first (so each goes first three times), so that a machine that
  slows down during the job slows both. Each measure is a fresh process (the JIT and the heap start
  the same) that warms up with 12 runs, then times 11 and keeps the median. The collector is not
  forced between the runs: a collection forced while V8 is still optimising keeps it in a mode
  three times slower for the rest of the process, which the warm-up of 12 runs stays clear of.
- **Medians of the six.** A metric is the median of the six processes of each side.
- **Two conditions to fail.** A metric regresses when its median is worse than the base's median
  by more than the threshold, **and** even the best run of the pull request is worse than the base's
  median by half the threshold. One bad stretch of the machine does not fail a pull request; a
  change that is slow in every run does.
- **Noise is shown, not hidden.** The table gives the spread (largest over smallest) of the runs of
  each side. A metric whose spread is above 30 % and which did not regress is marked "noisy" and is
  not judged; it is there to be looked at.
- **Thresholds: 20 % for a throughput, 25 % for memory.** On a quiet machine the spread of the
  runs is below 7 % (3 % typical), so 20 % leaves room for a shared runner of about three times
  that noise; memory is exact (the same number every time), so 25 % is a real growth. What the
  rule catches, simulated with noise between the processes of 5 % and of 10 % (no noise common to
  the two sides): a fall of 30 % every time (100 % and 92 %), one of 25 % nearly every time (95 %
  and 71 %), one of 20 % about every other time, and one of 10 % never, as no fall under the
  threshold; an unchanged engine never fails below a noise of 10 %. A single fast process of the pull
  request saves it, which is the price of not failing on a busy moment: a slowdown that comes and goes
  is not seen. The first runs of
  the CI show the spread of the runners: if it stays small, the thresholds can be tightened by
  changing `DEFAULTS` in `bench/compare.ts`, with this page.
- **The gate shows that it can fail.** After the comparison, the job measures the pull request once
  more with `--slowdown=2`, which makes every timed call twice as long, and checks that the
  comparison fails (`--expect-fail`). A job that is green has therefore also proved, on that
  machine, that a slowdown would have been red. `bench/compare.test.ts` tests the rules, and the
  harness; a slowdown put into the validator (a loop over the bytes) made the gate fail by 24 % in the
  development of this page.
- **The two engines must have done the same work.** Each timed call returns a number (the segments
  it found, the issues it reported, the bytes it wrote). If the two engines return different
  numbers for the same bytes, the table says so next to the metric: a pull request that is faster
  because it does less is not a faster pull request. It does not fail the gate, since a change that
  legitimately changes what is found has to be read by a person.

**When the API changes.** The harness is the pull request's and measures the base with it. A metric
needs the exports it calls (`Tokenizer`, `validate`...); an engine that lacks one is measured on
what it has. A metric that only the pull request has ("new": the base lacks the API) is not judged.
A metric that the **base** has and the pull request lacks fails the gate, with the sentence that
says the harness no longer measures it or the engine lost an API it measures: the gate cannot be
disarmed by removing what it measures. A pull request that renames an API updates `bench/gate.ts` in
the same change, and its first comparison lacks the metrics that changed on the base side only. The
gate also fails when fewer than half of the base's metrics could be compared. `--allow-missing` and
`--min-compared` of `bench/compare.ts` say it is wanted.
**What it does not do.** A series of changes that each slow the engine by 19 % is never seen, since
each is compared with the one before it. The reference figures above, and the README of the package,
are checked by hand at each release; a history of the figures of `main` (an artifact of the
`push` run) would catch the drift and can be added if it happens. It measures on x64, where ADR 4
asks for ARM64 as well: the same harness runs on an ARM64 machine, but no such runner is used yet. It
measures the engine and not the services or the mapping runner. The base is the tip of the base
branch when the run starts: if it moved since the merge ref of the pull request was made, the
comparison includes what moved, which a rerun clears.

**When it fails.** Read the table: a metric that regressed in both its median and its best run is
real. Run the same comparison on your machine, with the base in another worktree:

```bash
git worktree add ../libredi-base origin/main
scripts/bench-gate.sh ../libredi-base . /tmp/bench
```

If the spread is large (a busy machine), run again. If the slowdown is wanted, say why in the pull
request: the gate is a check, and a reviewer can accept a cost that buys something (the validator
with a registry costs about 130 µs per order on top of parsing, for the structure and every value).

## Fuzzing

`packages/edifact/src/fuzz.test.ts` is property-based fuzzing of the whole engine, with
[fast-check](https://fast-check.dev). The inputs are the 41 samples of the corpus, cut, bent, joined,
duplicated, swapped and edited byte by byte, and bytes that are nothing like EDIFACT. Each property
is a promise that holds for every input:

- the tokenizer gives the same tokens and the same error whatever the size of its batches, and
  its tokens are in order and inside the file;
- the splitter, the parser and the stream stop on the same bytes and find the same messages;
- a parsed tree written as data is read back as the same segments, elements and values, or the
  serializer refuses it with its documented error;
- the validator never throws, says the same twice, keeps its counts (`errorCount + warningCount`
  is `issueCount`; the summary adds up to the report), and lists its issues in file order;
- limiting the number of issues kept limits the list and nothing else;
- a registry adds issues to those of the file and its envelopes and takes none away;
- every interchange is answered by a CONTRL that is itself valid and says what the validation said.

Fuzzing found a defect on its first run: a CONTRL repeated a character of the interchange it
answered (a control character in a party identifier) that its character set does not allow, so the
answer was not valid itself. It is fixed and has a test of its own.

**In the tests**, each property runs 300 times with a fixed seed, about a second in all, so
`pnpm verify` keeps every property true. **In the CI**, the `fuzz` job runs each property 20,000
times (about a minute) on every pull request that touches the engine. The seed is fixed too, so that
a failure is never a matter of luck and a pull request is never blocked by a bug it did not bring;
look for new bugs by changing it. A failure prints the seed and the shrunk counterexample:

```bash
# Repeat a failure, or look elsewhere with another seed and more runs.
LIBREDI_FUZZ_SEED=20261029 LIBREDI_FUZZ_RUNS=20000 pnpm --filter @libredi/edifact exec vitest run src/fuzz.test.ts
```

`packages/x12/src/fuzz.test.ts` does the same for the X12 engine, from the samples of `samples/x12`,
with the same variables and in the same job: the reader and the validator stop on the same bytes, what
was read is written as it was or refused, and nothing throws but the documented errors.

The `CI` workflow can be started by hand (Actions, Run workflow) with `fuzz-seed` and `fuzz-runs` to
fuzz further without changing the repository. The time is bounded by the number of runs and by the
timeout of the job (15 minutes), never by chance.

## Running things

| To | Run |
| --- | --- |
| See the tables of the engine | `pnpm --filter @libredi/edifact bench` |
| See the mapping runner's throughput | `pnpm --filter @libredi/mapping bench` |
| Get the CPU per order, with the 95th percentile | `node --expose-gc bench/per-message.ts --lines=80`, in `packages/edifact` |
| Take the numbers the gate takes | `node --expose-gc bench/gate.ts`, in `packages/edifact` |
| Run the gate against `main` | `scripts/bench-gate.sh <base checkout> <checkout> <folder> [rounds]` |
| Measure the whole chain on the Compose stack | `E2E_MEASURE=300 E2E_WORKERS="1 3 5" scripts/e2e-compose.sh` (see [End to end](#end-to-end-on-the-compose-stack)) |
| Fuzz more than the tests do | `LIBREDI_FUZZ_RUNS=100000 pnpm --filter @libredi/edifact exec vitest run src/fuzz.test.ts` |

The benchmarks use invented orders generated from a seed (`bench/generate.ts`) and the hand-written
registries of the test corpus: no partner data and no UN/EDIFACT directory data
([ADR 7](adr/0007-standards-licensing.md)).
