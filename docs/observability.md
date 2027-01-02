# Observability

Every TypeScript service gets structured logs, Prometheus metrics and OpenTelemetry traces from
[`@libredi/service-kit`](../packages/service-kit), with nothing to write: `runService` sets them
up. What ties them together is the **message**: the trace of a message, and its id, go with the
work from service to service, so that one search finds everything that happened to it.

## Following a message

A call from outside (an ERP, a gateway) can name the message it is about and send its own trace,
here a file posted to the api through the proxy, which removes `/api` (inside Compose, the api is
`http://api:8080/messages`):

```bash
curl -X POST 'http://127.0.0.1:8080/api/messages?environment=test&fileName=order.edi' \
  -H "Authorization: Bearer $LIBREDI_API_TOKEN" \
  -H 'Content-Type: application/octet-stream' --data-binary @order.edi \
  -H 'traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa09a902b7-01' \
  -H 'baggage: libredi.message_id=0b6c9f8e-6d5c-4d8e-9a53-7f1c2e1a4b11'
```

From then on, in every service the message goes through:

- every **log line** written while the work runs carries `traceId`, `spanId`, `messageId` and
  `correlationId`, so `docker compose logs | jq 'select(.messageId == "0b6c9f8e-…")'` lists what
  `api`, `translator` and `worker` did for it, in order;
- every **span** is part of the same trace, as a child of the span that caused it, and has the
  message id as an attribute where it is a job (`libredi.message_id`);
- every **call** to another service sends the same `traceparent` and `baggage`
  (`propagationHeaders()`), and every **job** put in a queue carries them in the fields of its
  envelope (`traceFields()`: `traceparent`, `messageId`, `correlationId`, the names of
  [`job-envelope.schema.json`](../contracts/jobs/job-envelope.schema.json)). The consumer that takes
  the job continues the trace, so the time a job waited in its queue shows in the trace.

The standards are [W3C Trace Context](https://www.w3.org/TR/trace-context/) (`traceparent`) and
[W3C Baggage](https://www.w3.org/TR/baggage/) (the two keys `libredi.message_id` and
`libredi.correlation_id`; the other members of the header are ignored). An id that is not a UUID or
a short token (letters, digits, `.`, `_`, `:`, `-`) is dropped, so that nothing a caller sends can
write a line of its own into a log.
`packages/service-kit/src/follow.test.ts` runs the whole path, with an `api`, a `translator`, a
queue and a `worker`, and checks that one trace and one message id are found in all of it.

## Logs

One JSON object per line on the standard output, which the container runtime collects:

```json
{"time":"2026-12-01T00:30:26.512Z","level":"info","msg":"job done","service":"worker","traceId":"4bf9…","spanId":"9c1d…","messageId":"0b6c…","queue":"parse","type":"message.parse","durationMs":14}
```

`time`, `level`, `msg` and `service` come first, then the ids when the work has a context, then the
fields of the call; a field cannot replace a standard one. `LOG_LEVEL` (`debug`, `info`, `warn`,
`error`; default `info`) sets the least level written; in Compose, `LIBREDI_LOG_LEVEL` of `.env`
sets it for every service. A service writes with
`createLogger({ service })`; `errorFields(error)` gives the fields that say what went wrong.

**What a log line says of an error is its kind, not its text.** The errors of the engine quote the
values of the file they could not read (a price, a GLN, a name), so the text and the stack of an
error can hold **data of a partner**. A line at any level has only `errorName`, `errorCode`,
`errorPosition` and, for a bug of the connectors, `errorAt` (a function and a line of the code); the
text and the stack are written in a separate line at the **debug** level
(`errorDetails`), which an operator turns on to find a bug, and which is to be kept as customer data.
A span that fails says the same, `RangeError` or `MappingError TIMEOUT`, because spans leave for a
collector. Do the same in new code: `logger.error("...", errorFields(error))`, and the text only
through `logger.debug("...", errorDetails(error))`.

**Logs are customer data**, at every level ([ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)):
Compose rotates the logs of each container by size (at most 5 files of 20 MB), and a collector, if
there is one, keeps them no longer than the messages. The alerts follow the same rule as the logs:
the code of an error and a link to the console, never its text.

## Metrics

Prometheus text format, on a port **of its own**: set `METRICS_PORT` (for example `9464`) and
`GET /metrics` answers there. It is not a route of the service, because the port of a service sits
behind the reverse proxy and its metrics are for whoever scrapes the internal network. Nothing is
served when `METRICS_PORT` is not set, which is the default; Compose publishes no port either way.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `libredi_http_requests_total` | counter | `method`, `route`, `status` | Requests answered; `status` is `aborted` when the client left |
| `libredi_http_request_duration_seconds` | histogram | `method`, `route` | Time to answer |
| `libredi_http_requests_in_flight` | gauge | | Requests being handled |
| `libredi_http_places` | gauge | `class` | Requests of a class that a replica handles at once, at most ([overload](operations.md#when-more-comes-than-a-replica-can-handle)) |
| `libredi_http_places_taken` | gauge | `class` | Places taken now |
| `libredi_http_requests_waiting` | gauge | `class` | Requests that wait for a place |
| `libredi_http_place_wait_seconds` | histogram | `class` | Time a request that had to wait for a place waited, when it got one |
| `libredi_http_requests_refused_total` | counter | `class`, `reason` | Requests refused for lack of a place: `full` (no room to wait), `waited` (too long) or `closing` (the service stops) |
| `libredi_http_clients_at_their_pace` | gauge | | Requests without a place while their client sends the body or reads the answer |
| `libredi_http_clients_cut_total` | counter | `reason` | Connections cut: `late` (the answer was not over in time), `slow` (too many clients sent or read slowly), `reading` (others waited for the place of a file being read), `pipelined` (a request sent before the last one was answered) |
| `libredi_http_connections_dropped_total` | counter | | Connections closed as they came, over the 4,000 a service has at most |
| `libredi_jobs_total` | counter | `queue`, `type`, `outcome` | Jobs processed; `outcome` is `succeeded`, `retried`, `deferred` (it waits for something that is down, or busy, and spends no attempt) or `dead_lettered` (a failure on the last attempt) |
| `libredi_job_duration_seconds` | histogram | `queue`, `type` | Time to process a job |
| `libredi_job_wait_seconds` | histogram | `queue`, `type` | Time a job waited in its queue before it was taken (latency) |
| `libredi_queue_depth` | gauge | `queue` | Jobs of a queue that can be taken now: exact up to 10,000, then PostgreSQL's estimate of the table, so that reading it costs the same whatever waits |
| `libredi_queue_oldest_message_age_seconds` | gauge | `queue` | How long the job that has been ready the longest has waited to be taken: a queue that is not drained. A job between two tries is not ready |
| `libredi_circuit_open` | gauge | `dependency` | 1 while a dependency that keeps failing is left alone: its calls fail at once ([failure modes](failure-modes.md)) |
| `libredi_dependency_failures_total` | counter | `dependency` | Calls that a dependency failed: no answer, or an answer that says it is in trouble |
| `process_resident_memory_bytes`, `nodejs_heap_used_bytes`, `process_uptime_seconds`, `nodejs_eventloop_lag_seconds` | gauge | | The process (the event loop lag is the 99th percentile since the previous reading: each reading starts a new window, so one scraper should read them) |
| `process_cpu_seconds_total` | counter | | CPU time of the process |
| `tracing_spans_exported_total`, `tracing_spans_dropped_total` | counter | | Spans sent to the collector, and spans lost |

The translator adds the ones of its workers and of the limits that documents reach
([translator](translator.md#starting-stopping-and-failing)).

The api adds gauges of the messages, counted in the database every minute while `METRICS_PORT` is
set ([health dashboards](health-dashboards.md#metrics-the-dashboards-read)).

The names are the ones that the dashboards and alerts of the pull request that adds
`infra/observability` read: `libredi_` prefix, seconds and bytes, `_total` for counters. The
`service` label is not in the table because Prometheus adds it when it scrapes.

`route` is one of the paths a service declares (`runService({ routes: [...] })`) or `other`, and
`method` is one of the standard HTTP methods or `other`: **a label is never made of what a client
sends**. A metric also stops recording new label sets beyond
1000, and says how many it dropped, so a label made of an id by mistake cannot fill the memory. A
service adds its own with `defaultRegistry.counter(name, help, labelNames)` (also `gauge` and
`histogram`).

A consumer wraps each job in `createJobTracker({ service }).track(job, run)`: it runs the job in
the trace and with the ids of its envelope, counts it, times it and its wait in the queue, and logs
it; a job that throws is counted as `retried` (`dead_lettered` on its last attempt), logged with its
message, and the error goes on. The worker counts the jobs of `@libredi/queue` with
`consumeCounted` instead (`services/worker/src/runtime/metrics.ts`), on the same metrics
(`jobMetrics` of service-kit): there the queue decides the outcome once the job's transaction has
ended, so a job that loses its lease is not counted, and one that throws a `PermanentError` is
`dead_lettered` at its first attempt.
`setQueueDepth(queue, depth)` and `setOldestMessageAge(queue, seconds)` are called by whatever reads
the state of a queue; `lastAttempt` in the job tells the tracker that a failure sends the job to the
dead-letter queue.

## Traces

Spans are sent as OTLP over HTTP with a JSON body (`POST /v1/traces`), which an OpenTelemetry
collector, Jaeger and Tempo accept. They are set up from the standard variables:

| Variable | Meaning |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | The collector, such as `http://collector:4318`. **No span is kept without it**: the work still has its trace context, so logs and calls carry the ids |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | The full URL of the traces endpoint; wins over the one above |
| `OTEL_EXPORTER_OTLP_HEADERS` | `name=value,name=value`, sent with each request, for a collector that wants a token |
| `OTEL_SERVICE_NAME` | `service.name`; default the name of the service |
| `OTEL_TRACES_SAMPLER_ARG` | Share of new traces that are recorded, 0 to 1; default 1. A trace that a caller started keeps the caller's flag |
| `OTEL_SDK_DISABLED` | `true` turns the export off |

In Compose, the services are on internal networks: a collector on one of them needs nothing more, and
one outside the machine needs a network that reaches it ([networks](operations.md#networks)).

A setting that cannot be honoured (`OTEL_EXPORTER_OTLP_PROTOCOL` other than `http/json`, a URL
that is not http, a wrong ratio, a wrong `METRICS_PORT`) stops the service at start with a message,
instead of failing in silence later. A collector that is down loses spans, never the service:
export errors are counted (`tracing_spans_dropped_total`), the queue of spans is bounded, and the
spans still waiting are sent before the service exits, for at most two seconds.

## What is not there yet

- **No OpenTelemetry SDK.** The three formats that are needed (`traceparent`, the Prometheus text
  format, OTLP/JSON) are written in `service-kit` in a few hundred lines, with no dependency: the
  services are bundled into one file with a 150 MiB budget, and the Node.js SDK brings dozens of
  packages for instrumentations that the services do not use. The API has the shape of
  OpenTelemetry's (spans with a kind, attributes, a status and a parent), so that replacing it
  stays inside `service-kit`.
- **Calls to other services are not traced for you**: add `propagationHeaders()` to the headers of
  the call. There is no span for the client side of a call yet.
- **The depth of the queues** is read in three places: the connectors and the worker export
  `libredi_queue_depth` and `libredi_queue_oldest_message_age_seconds` for the queues they
  consume (`api.queue_state`, `packages/db`), and `scripts/check-postgres.sh` writes the length and
  age of every pgmq queue for node_exporter
  ([health dashboards](health-dashboards.md)).
- **No collector, Prometheus or Grafana in `compose.yaml`.** The dashboards, the alert rules and
  the Prometheus configuration are in `infra/observability`
  ([health dashboards](health-dashboards.md)); the services are ready to be scraped and to send
  traces, and running those is a choice of the deployment.
- OTLP over gRPC and protobuf are not supported, only HTTP with JSON.
