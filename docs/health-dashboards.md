# Health dashboards

Grafana dashboards and Prometheus alerts for a running Libredi, on the metrics that
`@libredi/service-kit` exposes on `METRICS_PORT` (#102, #277), which
[Observability](observability.md) describes.

| File | Shows |
| --- | --- |
| [`prometheus.yml`](../infra/observability/prometheus/prometheus.yml) | A scrape configuration for the Compose stack: every replica of each service, labelled `service`; and node_exporter on the machine (job `libredi-host`) |
| [`alerts.yml`](../infra/observability/prometheus/alerts.yml) | The services, the queues and jobs, the messages, the endpoints, the in-app alerts, Alertmanager and Prometheus themselves, storage, backups and PostgreSQL: [what tells you what](monitoring.md#what-tells-you-what) lists them by problem |
| [`alertmanager.example.yml`](../infra/observability/alertmanager/alertmanager.example.yml) | The receivers, routes and inhibitions of Alertmanager, copied to the configuration folder by `scripts/init-env.sh` ([monitoring](monitoring.md#receivers)) |
| [`incidents.test`](../infra/observability/alertmanager/incidents.test) | Incidents, and what an operator is told of each |
| [`alerts.test.yml`](../infra/observability/prometheus/alerts.test.yml), [`normal-days.test.yml`](../infra/observability/prometheus/normal-days.test.yml) | Unit tests of the alerts (`promtool test rules`): each fires on the failure it is for, and none on three normal days |
| [`libredi-flow.json`](../infra/observability/grafana/libredi-flow.json) | **Is traffic flowing?** Files recorded and delivered, beside the same hours of the week before, jobs, waits and times of each step, the synthetic probe, and how many alerts fire |
| [`libredi-stuck.json`](../infra/observability/grafana/libredi-stuck.json) | **What is stuck, and where?** Along the way of a message: endpoints that no poll reads, files set aside, mails refused, the SFTP gateway, messages in each step and the oldest, queues and dead letters, acknowledgements awaited, and whether the in-app alerts leave |
| [`libredi-partners.json`](../infra/observability/grafana/libredi-partners.json) | **How is each partner doing?** A line for each endpoint, to sort by what is wrong: last poll, files in and out, errors, files set aside, certificate; and the day of the endpoints you choose |
| [`libredi-services.json`](../infra/observability/grafana/libredi-services.json) | Replicas up, requests per second, server errors, latency, requests in flight, the routes that fail or are slow, CPU, memory, heap, event loop lag and spans, by service |
| [`libredi-host.json`](../infra/observability/grafana/libredi-host.json) | Storage (volumes, files, disks of the machine), backups (age of the last one and of its check), PostgreSQL (connections, longest transaction, transaction ids, WAL, replication slots, sizes, deadlocks) and the jobs of every pgmq queue |

## Use

On the machine of the stack, `compose.monitoring.yaml` does the first two steps for you and adds
Alertmanager and the dead man's switch: [monitoring](monitoring.md). Elsewhere:

1. Set `METRICS_PORT=9464` on the services (in `compose.yaml` or an override file). The port is
   reached on the internal network only; Compose publishes nothing.
2. Run Prometheus on the same network with `prometheus.yml` and `alerts.yml`. It finds every
   replica through the DNS of Compose, so `--scale worker=5` is scraped without a change.
3. In Grafana, add that Prometheus as a data source, then import the dashboards (Dashboards,
   New, Import) and choose it.
4. For `libredi-host.json`: node_exporter on the machine (job `libredi-host`), with its textfile
   collector reading the folder that `scripts/check-storage.sh`, `backup.sh`, `verify-backup.sh`
   and `check-postgres.sh` write to with `--metrics` ([operations](operations.md#postgresql)).

Start with `libredi-flow`. When something is missing in it, `libredi-stuck` says where it waits, and
`libredi-partners` whose it is. Each panel says what it shows and, when it has an alert, from when it
fires; the [runbook](runbook.md) says what to do.

## Change a dashboard

The five files are written from
[`packages/contracts/src/dashboards.ts`](../packages/contracts/src/dashboards.ts): change a panel
there, then run `pnpm --filter @libredi/contracts generate:dashboards`. A test fails when a file and
the code differ, or when a panel reads what no service writes ([checks](#checks)). To keep changes
of your own, save the dashboard under another name in Grafana: an import of a newer version replaces
the one of the same `uid`.

## The metrics behind them

[Metrics](metrics.md) lists every metric with its labels and what it means. What to know to read
them in a query of your own:

- **The api counts the messages for everyone.** Every minute, while `METRICS_PORT` is set, each
  replica counts them in the database (`services/api/src/metrics.ts`), so every replica tells the same
  figures: take their `max` by environment, never their `sum`. Without `METRICS_PORT` on the api, none
  is counted, and the alerts that read them stay silent.
- **A gauge that one replica at a time writes** is read with `max` too: one polls an endpoint, sweeps
  the SFTP gateway or checks a certificate, and the others keep their older time. So is
  `libredi_connector_files_changing`, which each replica counts from its own polls.
- **A counter is of each replica**: take its `sum`, as of `libredi_partner_files_refused_total`, the
  files refused because of [what their partner may send](operations.md#what-a-partner-may-send).
- **An endpoint always goes with its environment**: a name may be used in both.
- **A queue's age is the wait of a job that is ready**, not of one between two tries:
  `libredi_queue_oldest_message_age_seconds` of the service that consumes the queue, and
  `libredi_postgres_queue_oldest_message_age_seconds` of `scripts/check-postgres.sh`, which goes on
  when that service is down.
- **A queue's depth is exact up to 10,000 jobs**, then PostgreSQL's estimate of the table, so that
  reading it costs the same whatever waits.
- **A job dead-lettered before its handler ran** (unreadable, or read too often) has the type
  `unknown`.

The figures of the messages follow the in-app alerts of `@libredi/alerts` (failed, stuck, not
acknowledged): they reach the operator through Alertmanager when the worker or the connectors,
which send the in-app alerts, are down. The failed messages that wait for a person and the
acknowledgements awaited leave out what one dealt with (a replay, an alert acknowledged), as those
alerts do. The delays are not the same: those of Prometheus are in `alerts.yml`, those of the
in-app alerts in their settings.

Each figure reads what it counts and no more: the messages in progress (`api.messages_in_progress`),
those that failed and the acknowledgements awaited, by indexes that hold nothing else. On a year of
traffic that is a few milliseconds a minute, and a tenth of a second with 100,000 messages in progress
after an outage. So the messages that are done with (`delivered`, `acknowledged`, `duplicate`)
have no gauge: the console counts them, and `GET /messages/counts` of the api.

## Checks

`scripts/check-observability.sh` runs `promtool check rules` on `alerts.yml`, `promtool test rules`
on `alerts.test.yml` and `backups.test.yml` (each alert fires on what it is for) and on
`normal-days.test.yml` (none fires on three normal days), `promtool check config` on
`prometheus.yml`, and `promtool check rules` on the queries of the Grafana dashboards, which it
writes as recording rules of a file of its own: the syntax, the PromQL of every alert and every
panel, the templates of the annotations, and when the alerts fire. With `amtool`, it checks the
example configuration of Alertmanager and its routes, and it runs Alertmanager on the incidents of
`incidents.test`, to check that each tells an operator of its cause only. It downloads promtool from
the release of Prometheus, at a pinned version and checksum, and needs no Docker. CI runs it when
`infra/observability` or the script changes.

In `pnpm verify`, `packages/contracts/src/metrics-catalogue.test.ts` and `dashboards.test.ts` check
that every alert and every panel reads a metric of [the list](metrics.md), by labels and values it
has: a rule or a panel over a series that nothing writes stays silent, which looks like a quiet
day, and `promtool test rules` cannot tell, since its tests write the series. The test of each
service compares the list with what the service registers. They also check that each file of the
dashboards is what the code writes, and that each panel has a title, a sentence, a unit and a
legend that tells its series apart.

`packages/contracts/src/runbook.test.ts` checks that every alert links its entry of the
[runbook](runbook.md) (`runbook_url`).

Checked by hand only, on Grafana 12.3.1 with made-up series: the import, and what the panels look
like. Grafana itself is a choice of the deployment: `compose.monitoring.yaml` has Prometheus and
Alertmanager ([monitoring](monitoring.md)).
