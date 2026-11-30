# Health dashboards

Grafana dashboards and Prometheus alerts for a running Libredi, on the metrics that
`@libredi/service-kit` exposes on `METRICS_PORT` (#102, in review in pull request 277, which
describes them in `docs/observability.md`).

| File | Shows |
| --- | --- |
| [`prometheus.yml`](../infra/observability/prometheus/prometheus.yml) | A scrape configuration for the Compose stack: every replica of each service, labelled `service` |
| [`alerts.yml`](../infra/observability/prometheus/alerts.yml) | A service down, a queue not drained, failing jobs, more than 5 % server errors; and, once the worker exposes them, failed messages and overdue acknowledgements |
| [`libredi-services.json`](../infra/observability/grafana/libredi-services.json) | Replicas up, requests per second, server errors, latency, memory, heap and event loop delay, by service |
| [`libredi-messages.json`](../infra/observability/grafana/libredi-messages.json) | Queues (depth, wait, outcome, duration of jobs) and, once exposed, messages, translation and transports |

## Use

1. Set `METRICS_PORT=9464` on the services (in `compose.yaml` or an override file). The port is
   reached on the internal network only; Compose publishes nothing.
2. Run Prometheus on the same network with `prometheus.yml` and `alerts.yml`. It finds every
   replica through the DNS of Compose, so `--scale worker=5` is scraped without a change.
3. In Grafana, add that Prometheus as a data source, then import the two dashboards (Dashboards,
   New, Import) and choose it.

## Metrics the dashboards read

From `@libredi/service-kit`, for every service (see its documentation for the details):

| Metric | Labels | Panels |
| --- | --- | --- |
| `up` (Prometheus itself) | `service` | Replicas up; alert when none answers |
| `http_server_requests_total`, `http_server_request_duration_seconds` | `method`, `route`, `status` | Requests, server errors, latency |
| `process_resident_memory_bytes`, `nodejs_heap_used_bytes`, `nodejs_eventloop_delay_p99_seconds` | | Memory, heap, event loop delay |
| `libredi_queue_depth` | `queue` | Depth; a queue not drained |
| `libredi_jobs_total` | `queue`, `type`, `outcome` (`ok`, `error`) | Jobs by outcome; failing jobs |
| `libredi_job_wait_seconds`, `libredi_job_duration_seconds` | `queue`, `type` | Wait in the queue, duration of jobs |

**Proposed**, for the services that do the work, which do not expose them yet. The panels that read
them stay empty until then; rename here if their authors choose other names:

| Metric | Type | Labels | Would come from |
| --- | --- | --- | --- |
| `libredi_messages_total` | counter | `environment`, `direction`, `state` | worker: each transition into `state` |
| `libredi_messages_in_state` | gauge | `environment`, `state` | worker: messages in each state now, read from the database |
| `libredi_message_processing_seconds` | histogram | `environment`, `direction` | worker: from receipt to delivery |
| `libredi_acknowledgements_overdue` | gauge | `environment` | worker: interchanges whose acknowledgement is late |
| `libredi_translation_duration_seconds` | histogram | `operation` (`parse`, `validate`, `map`, `render`) | translator |
| `libredi_mapping_errors_total` | counter | `code` (the codes of the mapping runner) | translator |
| `libredi_transfers_total` | counter | `protocol`, `direction`, `outcome` | connectors, gateways |

The same rules as for the metrics of `service-kit`: no partner, message, file or token in a label
(they are in the logs and traces, with the message id), and only a few values per label.

Not checked yet: the import into a real Grafana and the queries against a real Prometheus. The
stack has no Prometheus or Grafana add-on; running them is a choice of the deployment.
