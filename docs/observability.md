# Health dashboards

> Status: **draft**, ahead of the metrics. The services do not expose Prometheus metrics yet: that
> is [#102](https://github.com/imapanda/libredi/issues/102). This page proposes the names the
> dashboards and alerts below read, so that #102 can expose them as they are, or rename them here
> in the same pull request.

The repository holds two Grafana dashboards and alert rules for Prometheus:

| File | Shows |
| --- | --- |
| [`libredi-services.json`](../infra/observability/grafana/libredi-services.json) | Replicas up, requests per second, server errors, latency, memory, CPU and event loop lag, by service |
| [`libredi-messages.json`](../infra/observability/grafana/libredi-messages.json) | Messages received, delivered, failed and duplicate, what waits for a person, time from receipt to delivery, acknowledgements overdue, queues, mapping errors, transfers |
| [`alerts.yml`](../infra/observability/prometheus/alerts.yml) | A service down, failed messages, a queue not drained, dead-lettered jobs, overdue acknowledgements, server errors |

Import a dashboard in Grafana (Dashboards, New, Import) and choose your Prometheus data source.
The messages dashboard filters by environment.

## Metrics the dashboards read

Prometheus scrapes every replica under the job `libredi`, with a label `service` (`api`, `worker`,
`translator`, `mcp`, `connectors`). Names follow the
[Prometheus conventions](https://prometheus.io/docs/practices/naming/): a `libredi_` prefix,
seconds and bytes, `_total` for counters.

| Metric | Type | Labels | Exposed by |
| --- | --- | --- | --- |
| `libredi_http_requests_total` | counter | `service`, `route`, `method`, `status` | every HTTP service |
| `libredi_http_request_duration_seconds` | histogram | `service`, `route`, `method` | every HTTP service |
| `process_resident_memory_bytes`, `process_cpu_seconds_total` | gauge, counter | `service` | every service (the default metrics of the client library) |
| `nodejs_eventloop_lag_seconds` | gauge | `service` | the TypeScript services |
| `libredi_messages_total` | counter | `environment`, `direction`, `state` | worker: each transition into `state` |
| `libredi_messages_in_state` | gauge | `environment`, `state` | worker: messages in each state now, read from the database |
| `libredi_message_processing_seconds` | histogram | `environment`, `direction` | worker: from receipt to delivery |
| `libredi_acknowledgements_overdue` | gauge | `environment` | worker: interchanges whose acknowledgement is late |
| `libredi_queue_depth` | gauge | `queue` | worker: jobs waiting in each pgmq queue |
| `libredi_queue_oldest_message_age_seconds` | gauge | `queue` | worker |
| `libredi_jobs_total` | counter | `queue`, `outcome` (`succeeded`, `retried`, `dead_lettered`) | worker, connectors |
| `libredi_translation_duration_seconds` | histogram | `operation` (`parse`, `validate`, `map`, `render`) | translator |
| `libredi_mapping_errors_total` | counter | `code` (the codes of the mapping runner) | translator |
| `libredi_transfers_total` | counter | `protocol`, `direction`, `outcome` | connectors, gateways |

Rules for the labels, so that the number of series stays small: no partner, message, file or
token in a label (they are in the logs and traces, with the request id); `route` is the route
pattern (`/messages/:id`), never the path; `environment` takes the few values of the instance.

## Not yet

A Prometheus and Grafana add-on for the Compose file, traces (OpenTelemetry) and the request id
that follows a message across services come with #102. Dashboards for PostgreSQL itself are the
exporter's own.
