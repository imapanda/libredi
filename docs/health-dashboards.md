# Health dashboards

Grafana dashboards and Prometheus alerts for a running Libredi, on the metrics that
`@libredi/service-kit` exposes on `METRICS_PORT` (#102, #277), which
[Observability](observability.md) describes.

| File | Shows |
| --- | --- |
| [`prometheus.yml`](../infra/observability/prometheus/prometheus.yml) | A scrape configuration for the Compose stack: every replica of each service, labelled `service`; and node_exporter on the machine (job `libredi-host`) |
| [`alerts.yml`](../infra/observability/prometheus/alerts.yml) | A service down, a queue not drained, failing jobs, dead-lettered jobs, more than 5 % server errors, failed messages, a message stuck in a step for an hour, an acknowledgement awaited for more than a day, message figures no longer counted, a stopped service, in-app alerts that stopped or failed, Alertmanager failing to send, and the watchdog of the dead man's switch. Storage filling up and backups missing or not checked ([backup alerts](backup.md#alerts)) |
| [`alertmanager.example.yml`](../infra/observability/alertmanager/alertmanager.example.yml) | The receivers of Alertmanager, copied to the configuration folder by `scripts/init-env.sh` ([monitoring](monitoring.md)) |
| [`alerts.test.yml`](../infra/observability/prometheus/alerts.test.yml) | Unit tests of the alerts on services, messages, jobs, in-app alerts, Alertmanager, storage and backups (`promtool test rules`) |
| [`libredi-services.json`](../infra/observability/grafana/libredi-services.json) | Replicas up, requests per second, server errors, latency, requests in flight, CPU, memory, heap, event loop lag and spans, by service |
| [`libredi-messages.json`](../infra/observability/grafana/libredi-messages.json) | Messages (failed, in progress, the oldest in a step, acknowledgements awaited and the oldest of them), queues (depth, oldest job, wait, outcome and duration of jobs), alerts (in-app alerts sent and failed, the last sweep, sends that did not leave, Alertmanager's included), the synthetic probe (since it last went through, and how long it took) and, once exposed, translation and transports |
| [`libredi-host.json`](../infra/observability/grafana/libredi-host.json) | Storage (volumes, files, disks of the machine), backups (age of the last one and of its check), PostgreSQL (connections, longest transaction, transaction ids, WAL, replication slots, sizes, deadlocks) and the jobs of every pgmq queue |

## Use

On the machine of the stack, `compose.monitoring.yaml` does the first two steps for you and adds
Alertmanager and the dead man's switch: [monitoring](monitoring.md). Elsewhere:

1. Set `METRICS_PORT=9464` on the services (in `compose.yaml` or an override file). The port is
   reached on the internal network only; Compose publishes nothing.
2. Run Prometheus on the same network with `prometheus.yml` and `alerts.yml`. It finds every
   replica through the DNS of Compose, so `--scale worker=5` is scraped without a change.
3. In Grafana, add that Prometheus as a data source, then import the three dashboards (Dashboards,
   New, Import) and choose it.
4. For `libredi-host.json`: node_exporter on the machine (job `libredi-host`), with its textfile
   collector reading the folder that `scripts/check-storage.sh`, `backup.sh`, `verify-backup.sh`
   and `check-postgres.sh` write to with `--metrics` ([operations](operations.md#postgresql)).

## Metrics the dashboards read

From `@libredi/service-kit`, for every service, with the names of its documentation
(`docs/observability.md`), which are final:

| Metric | Labels | Panels |
| --- | --- | --- |
| `up` (Prometheus itself) | `service` | Replicas up; alert when none answers |
| `libredi_http_requests_total` | `method`, `route`, `status` | Requests, server errors; alert above 5 % of 5xx |
| `libredi_http_request_duration_seconds` | `method`, `route` | Latency |
| `libredi_http_requests_in_flight` | | Requests in flight |
| `process_cpu_seconds_total`, `process_resident_memory_bytes`, `nodejs_heap_used_bytes`, `nodejs_eventloop_lag_seconds` | | CPU, memory, heap, event loop lag |
| `libredi_queue_depth` | `queue` | Depth |
| `libredi_queue_oldest_message_age_seconds` | `queue` | Oldest job waiting; alert when a queue is not drained |
| `libredi_jobs_total` | `queue`, `type`, `outcome` (`succeeded`, `retried`, `dead_lettered`) | Jobs by outcome; alerts on failing and dead-lettered jobs |
| `libredi_job_wait_seconds`, `libredi_job_duration_seconds` | `queue`, `type` | Wait in the queue, duration of jobs |
| `tracing_spans_exported_total`, `tracing_spans_dropped_total` | | Spans sent and lost |
| `libredi_storage_used_bytes`, `_free_bytes`, `_used_files`, `_free_files` | `volume` (`database`, `archive`, `backups`, and `system` when it is another disk) | Volumes and files used; alerts on storage (`scripts/check-storage.sh`) |
| `libredi_stack_service_up`, `libredi_stack_check_timestamp_seconds` | `service` | 1 when every container of the service runs and is healthy; alerts on the SFTP gateway, the proxy and the console (`scripts/check-stack.sh --write-metrics`) |
| `libredi_stack_token_end_timestamp_seconds` | | When the first api token ends, of those that end within 30 days or ended in the last week (none: no figure); `LibrediApiTokenEnding` (`scripts/check-stack.sh --write-metrics`) |
| `libredi_backup_last_success_timestamp_seconds`, `libredi_backup_last_verified_timestamp_seconds`, `libredi_backup_last_verified_created_timestamp_seconds` (when the backup checked was made), `libredi_backup_last_size_bytes` | | Backups; alerts when missing, not checked, or checked on an old one (`backup.sh`, `verify-backup.sh`) |
| `libredi_postgres_up`, `_connections{state}`, `_connections_used`, `_connections_max`, `_longest_transaction_seconds`, `_longest_idle_in_transaction_seconds`, `_xid_age`, `_wal_bytes`, `_replication_slots_inactive`, `_database_size_bytes{database}`, `_deadlocks_total{database}` | | PostgreSQL and its alerts (`scripts/check-postgres.sh`) |
| `libredi_postgres_queue_length`, `libredi_postgres_queue_oldest_message_age_seconds` | `queue` | Every pgmq queue, dead letters included; `LibrediQueueStuck`, `LibrediDeadLetters` |
| `libredi_postgres_duplicate_interchanges_last_hour` | `environment` | Files the worker did not process because their interchanges were received already (#556); `LibrediInterchangesReceivedAgain` |

The worker counts its jobs on the same `libredi_jobs_total`, `libredi_job_wait_seconds` and
`libredi_job_duration_seconds`, and reads `libredi_queue_depth` and
`libredi_queue_oldest_message_age_seconds` every 30 seconds, for its queues `messages`,
`worker_events`, `worker_schedules` and `worker_retention`; the connectors, in Go, for theirs. A
job dead-lettered before its handler ran (unreadable, or read too often) is counted with
`type="unknown"`.

From the api, counted in the database every minute while `METRICS_PORT` is set
(`services/api/src/metrics.ts`). Every replica of the api tells the same figures: take their `max`
by environment, never their `sum`.

| Metric | Labels | Panels |
| --- | --- | --- |
| `libredi_messages_in_state` | `environment`, `state` | In progress, and every state |
| `libredi_messages_failed_unhandled` | `environment` | Failed and not replayed: waiting for a person; alert on them |
| `libredi_message_oldest_in_progress_seconds` | `environment` | Alert when a message stays in a step (received to mapped) for an hour |
| `libredi_acknowledgements_awaited` | `environment` | Delivered outbound messages that wait for a CONTRL |
| `libredi_acknowledgement_oldest_wait_seconds` | `environment` | Oldest acknowledgement awaited; alert past a day |
| `libredi_message_figures_timestamp_seconds` | | Alert when the api stops counting, or never counted since its start |

These are close to the conditions of the in-app alerts of `@libredi/alerts` (failed, stuck, not
acknowledged), told to Prometheus as well: they reach the operator through Alertmanager when the
worker or the connectors, which send the in-app alerts, are down. One differs: the acknowledgements
awaited also count the interchanges that did not ask for one, which the in-app alert leaves out
(#653). Without `METRICS_PORT` on the api, none of them is counted, and the alerts that read them
stay silent.

From the worker, about the in-app alerts it sends (#457):

| Metric | Labels | Panels |
| --- | --- | --- |
| `libredi_alert_sweep_timestamp_seconds` | `environment` | Since the last alert sweep; alert past 10 minutes |
| `libredi_alerts_total` | `environment`, `outcome` (`sent`, `failed`) | In-app alerts per hour |
| `libredi_alert_deliveries_failed_total` | | Alerts that did not leave; alert on any |

And from Alertmanager itself, scraped by the job `alertmanager`: `alertmanager_notifications_failed_total`
(`integration`), for the panel of sends that did not leave and `LibrediAlertmanagerNotifyFailing`.

Each count reads the whole of `api.messages` (no index has `state`, on purpose): cheap at the
pilot's volumes, every minute and per replica of the api; watch its time past a few million
messages.

**Proposed**, for the services that do the work, which do not expose them yet. The panels that read
them stay empty until then; rename here if their authors choose other names:

| Metric | Type | Labels | Would come from |
| --- | --- | --- | --- |
| `libredi_messages_total` | counter | `environment`, `direction`, `state` | worker: each transition into `state` |
| `libredi_message_processing_seconds` | histogram | `environment`, `direction` | worker: from receipt to delivery |
| `libredi_translation_duration_seconds` | histogram | `operation` (`parse`, `validate`, `map`, `render`) | translator |
| `libredi_mapping_errors_total` | counter | `code` (the codes of the mapping runner) | translator |
| `libredi_transfers_total` | counter | `protocol`, `direction`, `outcome` | connectors, gateways |

The same rules as for the metrics of `service-kit`: no partner, message, file or token in a label
(they are in the logs and traces, with the message id), and only a few values per label.

## Checks

`scripts/check-observability.sh` runs `promtool check rules` on `alerts.yml`, `promtool test rules`
on `alerts.test.yml`, `promtool check config` on `prometheus.yml`, and `promtool check rules` on
the queries of the Grafana dashboards, which it writes as recording rules of a file of its own:
the syntax, the PromQL of every alert and every panel, the templates of the annotations, and
when the alerts fire. With `amtool`, it checks the example configuration of Alertmanager and its
routes. It downloads promtool from the release of Prometheus, at a pinned version and checksum,
and needs no Docker. CI runs it when `infra/observability` or the script changes.

`packages/contracts/src/observability-metrics.test.ts`, in `pnpm verify`, checks that every metric
an alert reads is exported: registered by a service, by a file of a package that a service uses,
or written by a script of `scripts/`. A rule over a series that nothing writes never fires, and
`promtool test rules` cannot tell, since its tests write the series. The dashboards may also read
the metrics of the table "Proposed" above, and a metric of that table that a service exports
fails the test until it moves to the tables of live metrics.

`packages/contracts/src/runbook.test.ts` checks that every alert links its entry of the
[runbook](runbook.md) (`runbook_url`).

Not checked yet: the import into a real Grafana, and the alerts of the services against real
series. Prometheus and Alertmanager are an optional overlay, `compose.monitoring.yaml`
([monitoring](monitoring.md)); Grafana is a choice of the deployment.
