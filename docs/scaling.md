# Scaling

How Libredi runs with several replicas of a service: what they share, what each keeps for itself,
what one partner may take of it, how many replicas PostgreSQL has connections for, when to add one,
and what a long outage leaves to catch up. The rule is
[ADR 2](adr/0002-technical-services-and-horizontal-scaling.md)'s: every service scales out on its
own, and PostgreSQL is the only backbone with a state
([ADR 5](adr/0005-postgresql-as-the-only-stateful-backbone.md)).

```bash
docker compose up --detach --scale worker=3 --scale translator=2
```

## What the replicas share

| Work | How it is done once | Checked by |
| --- | --- | --- |
| A message of a queue | One consumer takes a job at a time, under a lease of the queue; a job taken again fences off the first consumer, whose work is undone | `packages/queue`, `services/worker/src/runtime/runtime.test.ts` (two replicas, each message once), `scripts/chaos-queue.sh` |
| The sweeps of the worker (alerts every minute, retention every hour, for each environment) | `worker.run_due_schedules` gives one job a period, whoever asks; a retention sweep that finds another still running leaves it the work, and an alert is claimed once per incident and channel | `packages/db/src/schedules.test.ts`, `services/worker/src/runtime/alerts.test.ts` |
| A poll of a partner's server or mailbox, a scan of a folder, the sweep of the SFTP gateway | One replica at a time, under a lease; **one turn an interval for all of them** (the table `connectors.turns`) | `services/connectors/internal/lease`, `internal/remote/turns_test.go` |
| What a partner may send (files a minute and a day, bytes a day) | Counted in the database, one file of a partner at a time | `services/api/src/storage/replicas.test.ts` |
| A file sent twice, an interchange received twice, a number given to an interchange | Unique indexes and counters of the database | `services/api/src/storage/replicas.test.ts`, `packages/db/src/numbering.test.ts` |
| API tokens, the configuration, the alert settings, the audit log | Read from the database at each request or sweep | `services/api/src/storage/replicas.test.ts` |

## When a change reaches every replica

| Change | Reaches | Bound |
| --- | --- | --- |
| A token created or revoked, a partner, an endpoint, a mapping, a flow | The api | The next request |
| A flow, its mappings, a partner's format | The workers, which keep the flows they read | Under a second: the change notifies each worker. A minute at most if a worker's listening connection is down |
| Alert settings saved in the console | The workers | The next sweep: a minute |
| `alerts.json`, `retention.json`, the registries, `connectors.json`, `.env` | The service that reads the file | Its restart. Restart every replica: until then each works with the file it read |
| A replica added with `--scale` | The reverse proxy, and the services that call it | 5 seconds at the proxy. Between services, a connection takes 100 requests at most before the next one looks the name up again and may reach another replica |

## What each replica keeps

Nothing that a replica keeps is lost work when it dies: the jobs it had come back at the end of
their lease, its polls go to another replica. What it counts is its own, so a limit counted in
memory is **per replica: N replicas let N times as much pass**.

| Service | Kept in memory | With N replicas |
| --- | --- | --- |
| `api` | Requests a minute, per address and per token (`LIBREDI_API_REQUESTS_PER_MINUTE`, `…_PER_TOKEN`, 1,200 each) | N × 1,200. The reverse proxy, which there is one of, counts each address first, for all of them (`LIBREDI_PROXY_RATE_EVENTS`): that limit does not move |
| `api` | The files the connectors hand over: 12,000 a minute, for all the partners (`LIBREDI_API_SERVICE_REQUESTS_PER_MINUTE`) | N × 12,000 |
| `api` | `POST /messages`: 60 files a minute per token, 4 uploads at once, 2 per token | N × each. What a **partner** may send is counted in the database and does not move |
| `api` | Mapping and sample runs (10 a minute per token each), bulk replays (30), calls through the MCP server (300) | N × each |
| `api` | The results of sample and mapping runs, by `Idempotency-Key`, for 24 hours | A retry that reaches another replica runs again: these routes change nothing |
| `api` | The refusals of a partner already noted in the audit log in the last minute | Up to N entries a minute for one reason |
| `api` | The gauges of the messages, counted in the database | The same figure from each: rules and dashboards take their `max` |
| `worker` | The flows read, for a minute at most | See above |
| `worker` | `LIBREDI_WORKER_CONCURRENCY` jobs at a time (4) | N × 4 jobs, and N × 12 connections ([connections](operations.md#connections)) |
| `worker` | The clean-up of the temporary files of the archive, every hour | Each replica does it: the second finds nothing to remove |
| `translator` | Mappings at a time and waiting (8 per worker of its pool, which has one per CPU), compiled mappings | N × each. A full replica answers 503, and the job is tried again |
| `connectors` | Deliveries at once: 4 (`deliver.concurrency`), of which 2 to one endpoint (`deliver.perEndpoint`) | N × 2 connections to one partner's server: with a partner that allows few sessions, set `deliver.perEndpoint` to what it allows divided by N |
| `connectors` | Polls of partners' servers and mailboxes at once: 32 (`polling.concurrency`) | N × 32; an endpoint is still polled by one |
| `connectors` | The files seen at the last poll of an endpoint: a file is taken once two polls in a row found it unchanged | The replica that polled an endpoint last keeps it, see below |
| `connectors` | The checks of certificates and host keys, every 12 hours | Each replica checks, as each serves its own gauges; an alert may come once from each |
| `mcp` | Refused tokens: 20 a minute per address | N × 20. The api checks every token at every request |
| `web` | Nothing: static files | |

## Who polls an endpoint

An endpoint with `"interval": "5m"` is polled every five minutes, whatever the number of
replicas. The replica that polled it last comes first for the next poll, since it remembers the
files it saw; another takes the endpoint over when it does not come:

- **The replica stopped or died between two polls:** another polls half an interval after the time
  due, 5 seconds at least and 30 at most. It sees the files for the first time, and takes them at
  its second poll: a file waits at most two intervals and 30 seconds more than usual.
- **It died during a poll:** PostgreSQL frees its leases with its connection, and the next replica
  that looks takes the endpoint, within 30 seconds. A host that vanishes from the network is
  noticed in about a minute.
- **The intake asked to wait** (a partner over its quota): every replica leaves the endpoint alone
  until then. A replica that starts asks again within an interval, so a restart after a limit was
  raised does not wait for the next day, and the others follow within an interval too.
- **PostgreSQL restarts:** the polls under way end, and those due meanwhile are tried again after a
  tenth of the interval, 30 seconds at least.

A restart does not poll at once: the turn of the last poll holds, and a container made again is a
new replica. After a change of `connectors.json`, an endpoint is polled within its interval and 30
seconds. The table says when:

```bash
docker compose exec postgres psql -U libredi -d libredi -c "SELECT key, replica, ran_at, next_at FROM connectors.turns ORDER BY next_at;"
```

An endpoint is known by its environment and its name, a folder by its environment and its path, an
SFTP gateway by its environment and its address: two deployments of the connectors that share a
database, one per environment ([environments](connectors.md#environments)), do not take each other's
turns. Two machines of one environment whose folders have the same path would.

All the leases of a replica are on **one** PostgreSQL connection, whatever the number of endpoints
it polls at once. They need a direct connection, or a pooler in session mode: PgBouncer in
transaction mode would give the lock of one replica to another.

## One partner does not hold back the others

| Where partners meet | What one of them may take |
| --- | --- |
| The api's intake | What the partner may send a minute and a day ([limits](operations.md#what-a-partner-may-send)); and one file of a partner is recorded at a time by each replica. The others wait their turn without a connection to the database nor a [place](operations.md#when-more-comes-than-a-replica-can-handle), 5 seconds at most and 100 of them, then are answered 503: their sender tries again. Files sent with `POST /messages` also share the 4 uploads of a replica, 2 per token: give a program that sends many files one token |
| The queues | No limit yet: the consumers take the jobs in the order they came. Turns between partners, and between endpoints, are [#811](https://github.com/imapanda/libredi/issues/811) |
| The polls of the connectors | 32 servers and mailboxes at once for a replica (`polling.concurrency`). A server that does not answer holds one place until its timeout; the next ones due wait for a place. The ERP's folders never wait |
| The deliveries of the connectors | 2 of the 4 of a replica to one endpoint (`deliver.perEndpoint`, `deliver.concurrency`). **Two servers that are slow at the same time take all four**: with many partners, raise `deliver.concurrency`, 16 at most |
| The translator | A mapping is stopped at its time and memory limits; the worker asks for 4 at a time for each of its replicas |

## The connections of PostgreSQL

Each replica holds its connections for as long as it runs, and PostgreSQL refuses a session past its
limit. With `M` = `LIBREDI_POSTGRES_MAX_CONNECTIONS` (200 when empty), of which 3 are a
superuser's, the whole installation fits when

```text
workers × (LIBREDI_WORKER_CONCURRENCY + 8)
  + api × LIBREDI_API_DATABASE_CONNECTIONS
  + connectors × (deliver.concurrency + 7)
  + 5 (SFTP gateway) + 4 (migrations, a backup, a person)   ≤   M − 3
```

By default a worker takes 12, an api 10, a replica of the connectors 11:

| `M` | api | connectors | Workers that fit | Under the alert, at 80 % |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 1 | 1 | 5 | 3 |
| 200 | 1 | 1 | 13 | 10 |
| 200 | 2 | 2 | 12 | 8 |
| 300 | 2 | 2 | 20 | 15 |

The services check it when they start:

- **A worker** stops with `PostgreSQL has no room for this replica` when its connections would not
  leave 30 to the other services (an api, a replica of the connectors, the gateway and the 4 above),
  whether those run yet or not. It looks for about 20 seconds first, as the replica it replaces may
  still be closing its own. Replicas that start together count one after the other, each once the one
  before has opened its own. Compose starts a replica again until there is room.
- **The api** opens its connections as requests need them: it warns when fewer are free, and
  refuses to start with a pool larger than all PostgreSQL gives.
- **The connectors** do not count: their formula is above.

`LibrediPostgresConnectionsHigh` and `LibrediPostgresConnectionsNearLimit` watch the sum
([runbook](runbook.md)). A connection in use takes a few megabytes: past 300, give PostgreSQL more
than its 1 GiB.

## When to add what

Start with one replica of each service, and add one when its own sign shows. The figures are those of
[Performance](performance.md), measured on one flow with small orders (793 bytes) on a shared
machine: take them as an order of magnitude.

| Service | What one replica carried | The sign that it is not enough | Then |
| --- | --- | --- | --- |
| `worker` | 34 orders a second, the pace of the arrivals, with an eighth of its core | `LibrediQueueStuck`; the `messages` queue grows while the workers' CPU is at its limit, or while it is not and PostgreSQL's is not either | A second replica. Also for a restart that stops nothing: the other goes on |
| `translator` | 680 to 780 mappings a second on 2 cores, more than twenty times what a worker asks | 503 in its logs, jobs tried again | A second replica, or more CPU |
| `connectors` | 34 files a second from one folder, one after the other | Files wait on the partners' servers after the interval; the `connectors_deliver` queue grows | `deliver.concurrency` and `polling.concurrency` first: they wait for the network, not for the CPU. Then a second replica, which also takes over when the first dies |
| `api` | 35 files a second, with 4 to 8 % of a core | Its CPU at its limit, or answers 503 | A second replica: the proxy and the services find it by itself |
| `mcp`, `web` | Not measured: no state, little work | Their CPU | A second replica |
| PostgreSQL | 26 % of a core at 34 orders a second | `LibrediPostgres…` alerts, its CPU at the limit of 2 cores | More CPU and memory: it does not scale out |

Two replicas of `api`, `worker` and `connectors` on one machine protect from a crash or a slow
start, not from the loss of the machine.

**One machine.** The limits of `compose.yaml` add up to about 5 GiB with one replica of each. A worker
adds 512 MiB and a core at most, a translator 768 MiB and 2 cores, a replica of the connectors
256 MiB and a core. For 100,000 orders a day (1.2 a second on average, 20 in the busiest hour), one
of each is enough on 4 cores and 8 GiB; the disk is what to size
([a day of production](performance.md#a-day-of-production-on-one-machine-2026-12-11)).

## What there is one of

| | When it stops | What protects from it |
| --- | --- | --- |
| PostgreSQL | Everything waits: no file is received, no job is taken. Nothing is lost, as what was answered is committed | Backups ([backup](backup.md)). A standby is not part of the installation |
| The volume of the archive | The intake refuses files, the workers try their jobs again | Backups, or an archive in S3 (`@libredi/archive`), which several machines may share |
| The reverse proxy | The console and the api are not reached from outside; polls, deliveries and jobs go on | Compose starts it again |
| The SFTP gateway | Partners cannot upload to you; those you poll, and the deliveries, go on | Compose starts it again. Its sessions are its own: a partner connects again |

The services above scale out on **one machine**. Several machines need an archive they share and a
PostgreSQL they all reach: the [Helm chart](kubernetes.md) runs them on a cluster, with a volume that
the machines share, as S3 is not wired into the services yet
([architecture](architecture.md#where-it-runs)).

## After an outage: a long queue

While the workers are down, the intake goes on: each file is archived and recorded, and its job
waits. Nothing is refused and nothing is lost; the files wait longer.

**What it takes**, measured on 20,000 files received with no worker (2027-01-01, the api's intake
on the PostgreSQL image of the stack): **1.5 KB of database a file** (0.84 KB for the message and
its indexes, 0.44 for the job, 0.17 for the file's record) and 2.4 KB of WAL; in the archive, the
file, in blocks of 4 KiB. For 8 hours without a worker:

| Files received in the 8 hours | Database | WAL | Archive, small files |
| ---: | ---: | ---: | ---: |
| 33,000 (100,000 a day, spread evenly) | 48 MB | 79 MB | 0.13 GiB |
| 100,000 (the whole day in office hours) | 145 MB | 240 MB | 0.4 GiB |

That is less than the same files take once processed (3 to 4 KiB of database, 4 files of the
archive): a disk sized for normal days holds the outage.

**What it says**: `LibrediServiceDown` after 2 minutes, then `LibrediQueueStuck` once the oldest job
has waited 10 minutes. When the workers are back, each message that waited more than an hour is
alerted once to each channel, up to 100 a minute
([#834](https://github.com/imapanda/libredi/issues/834)).

**How long it takes to drain**: the files waiting, divided by what the workers take less what still
arrives. One worker took at least 34 orders a second, the pace of the arrivals in that measure:

- 33,000 waiting, 1.2 a second still arriving: 33,000 / (34 − 1.2) = 1,006 s, **17 minutes**;
- 100,000 waiting, 3.5 a second still arriving: 100,000 / (34 − 3.5) = 3,279 s, **55 minutes**.

These are computed from that rate, not measured on a queue of that length. A second worker shortens
it if PostgreSQL has CPU left: watch the depth of the queue, and scale back afterwards.

```bash
docker compose up --detach --scale worker=2 --no-recreate
docker compose exec postgres psql -U libredi -d libredi -c "SELECT queue_name, queue_length, oldest_msg_age_sec FROM pgmq.metrics_all();"
```

## What is not measured

- More than 35 orders a second: the files of the tests arrived no faster.
- Several translators or several api replicas under load; that requests are shared between them is
  checked ([connections of 100 requests](#when-a-change-reaches-every-replica)).
- A queue of an outage drained at its real length, and its deliveries to slow partners.
- Five hundred partners polled over the network: the limits above are checked with simulated servers.
- Orders of a typical size (10 KB) through the whole chain.
