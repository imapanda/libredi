# Scaling

How Libredi runs with several replicas of a service: what they share, what each keeps for itself,
and what that means for a limit, a change of configuration or a replica that dies. The rule is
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

## What there is one of

PostgreSQL, the volume of the archive, the reverse proxy and the SFTP gateway run once on a machine
with Docker Compose. A replica of the other services that dies is not noticed; one of these is. Back
them up and watch them ([operations](operations.md), [disaster recovery](disaster-recovery.md)).
