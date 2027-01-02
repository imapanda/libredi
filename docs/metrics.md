<!-- Written from contracts/metrics/metrics.json: change that file, then run
    pnpm --filter @libredi/contracts generate:metrics -->

# Metrics

Every metric that the services and the scripts of Libredi export, in the Prometheus text format. The
services serve theirs on `METRICS_PORT`, the scripts write theirs for the textfile collector of
node_exporter with `--metrics` ([observability](observability.md#metrics), [monitoring](monitoring.md)).

The names and the labels are a contract
([`contracts/metrics/metrics.json`](../contracts/metrics/metrics.json)): the test of each
service compares it with what the service registers, and every alert and dashboard of
`infra/observability` is checked against it. Durations are in seconds, sizes in bytes, times in
Unix seconds; a counter ends in `_total`; `1` is yes and `0` is no. Prometheus adds `job`,
`instance` and `service` when it scrapes.

## Messages, and the tokens of the api

| Metric | Type | Labels | Meaning | From |
| --- | --- | --- | --- | --- |
| `libredi_acknowledgement_oldest_wait_seconds` | gauge | `environment` | Seconds since the oldest delivered outbound message still waiting for its acknowledgement was delivered, by environment; 0 when none waits. | api |
| `libredi_acknowledgements_awaited` | gauge | `environment` | Messages delivered to a partner in the last 9 days that asked for an acknowledgement (CONTRL) and wait for it, by environment. | api |
| `libredi_api_token_next_expiry_timestamp_seconds` | gauge | none | When the next API token expires, or expired in the last 7 days, among those not revoked and made for more than 30 days; 0 when none does. | api |
| `libredi_message_figures_timestamp_seconds` | gauge | none | When the api last counted the messages of the database for its gauges; when it started, until its first count. | api |
| `libredi_message_oldest_in_progress_seconds` | gauge | `environment`, `state` | Seconds since the oldest message in a step of processing entered it, by environment and step (received, parsed, validated, mapped); 0 when none is. | api |
| `libredi_messages_failed_unhandled` | gauge | `environment` | Failed messages of the last 9 days that wait for a person, by environment: not those that were replayed, nor those whose alert was acknowledged. | api |
| `libredi_messages_in_state` | gauge | `environment`, `state` | Messages in each step of processing now, and those that failed, by environment and state. | api |
| `libredi_partner_files_refused_total` | counter | `environment`, `code` | Files the intake refused because of what their partner may send (size, rate, daily quotas), by environment and reason; a file tried again counts again. | api |

## Jobs and queues

| Metric | Type | Labels | Meaning | From |
| --- | --- | --- | --- | --- |
| `libredi_job_duration_seconds` | histogram | `queue`, `type` | Time to process a job, by queue and job type. | worker, connectors |
| `libredi_job_wait_seconds` | histogram | `queue`, `type` | Time a job waited in its queue before it was taken, by queue and job type. | worker, connectors |
| `libredi_jobs_total` | counter | `queue`, `type`, `outcome` | Jobs processed, by queue, type and outcome: succeeded, retried, deferred (it waits for something that is down, or busy) or dead_lettered. | worker, connectors |
| `libredi_queue_depth` | gauge | `queue` | Jobs of a queue that can be taken now. | worker, connectors |
| `libredi_queue_oldest_message_age_seconds` | gauge | `queue` | How long the job of a queue that has been ready the longest has waited to be taken; 0 when none is ready. | worker, connectors |

## Endpoints

| Metric | Type | Labels | Meaning | From |
| --- | --- | --- | --- | --- |
| `libredi_connector_certificate_days_left` | gauge | `endpoint`, `environment` | Days that were left, at the last check, before the TLS certificate of an endpoint expires. | connectors |
| `libredi_connector_certificate_expiry_timestamp_seconds` | gauge | `endpoint`, `environment` | When the TLS certificate of an endpoint expires, as the last check that reached it read. | connectors |
| `libredi_connector_delivery_errors_total` | counter | `endpoint`, `environment` | Attempts to deliver a file to an endpoint that failed. | connectors |
| `libredi_connector_endpoint_disabled` | gauge | `endpoint`, `environment` | 1 for an endpoint left off: its configuration cannot be used, or its server refuses the connectors, which try it again every hour. | connectors |
| `libredi_connector_endpoint_untrusted` | gauge | `endpoint`, `environment` | 1 while the host key or the certificate of an endpoint is refused. | connectors |
| `libredi_connector_files_changing` | gauge | `endpoint`, `environment` | Files of an endpoint whose size or time changed at every poll for an hour or more: they are not taken. | connectors |
| `libredi_connector_files_delivered_total` | counter | `endpoint`, `environment` | Files delivered to an endpoint. | connectors |
| `libredi_connector_files_quarantined_total` | counter | `endpoint`, `environment`, `code` | Files of a source endpoint set aside: refused for good (REFUSED), over the limit (TOO_LARGE), failed too many polls in a row (FAILED), a mail without a file to take (MAIL), or a file of the AS2 gateway that is not the one it describes (DAMAGED). | connectors |
| `libredi_connector_files_received_total` | counter | `endpoint`, `environment` | Files received from an endpoint and recorded by the intake. | connectors |
| `libredi_connector_files_too_large_total` | counter | `endpoint`, `environment` | Files over the maxFileBytes of their endpoint, left at their source. | connectors |
| `libredi_connector_intake_refusals_total` | counter | `endpoint`, `environment` | Files of an endpoint left at their source because the api refused the connectors rather than the file: their token, or what the configuration says. | connectors |
| `libredi_connector_intake_turned_off_total` | counter | `endpoint`, `environment` | Files of an endpoint left at their source because an administrator turned the endpoint or its partner off in the api. | connectors |
| `libredi_connector_last_clean_poll_timestamp_seconds` | gauge | `endpoint`, `environment` | When a poll of an endpoint last ended without any file failing; when the connectors started, until the first one. | connectors |
| `libredi_connector_last_intake_refusal_timestamp_seconds` | gauge | `endpoint`, `environment` | When the api last refused the connectors for a file of an endpoint. | connectors |
| `libredi_connector_last_poll_timestamp_seconds` | gauge | `endpoint`, `environment` | When a poll of an endpoint last went through its whole listing, whatever became of each file; when the connectors started, until the first one. | connectors |
| `libredi_connector_mails_refused_total` | counter | `endpoint`, `environment`, `reason` | Mails of a mailbox refused for their sender, by reason: not in allowedSenders, or why the receiving mail server does not vouch for it. | connectors |
| `libredi_connector_poll_errors_total` | counter | `endpoint`, `environment` | Polls or scans of an endpoint that failed. | connectors |
| `libredi_connector_poll_interval_seconds` | gauge | `endpoint`, `environment` | How often an endpoint is polled, as configured. | connectors |
| `libredi_connector_shadow_mode` | gauge | none | 1 in shadow mode: every delivery goes to the shadow folder, none to its endpoint. | connectors |

## The SFTP gateway

| Metric | Type | Labels | Meaning | From |
| --- | --- | --- | --- | --- |
| `libredi_sftp_gateway_files_left` | gauge | none | Files that have stayed in an in folder of the SFTP gateway for more than a day, whatever keeps them there. | connectors |
| `libredi_sftp_gateway_last_clean_sweep_timestamp_seconds` | gauge | none | When a sweep of the SFTP gateway last ended without an error; when the connectors started, until the first one. | connectors |
| `libredi_sftp_gateway_last_sweep_timestamp_seconds` | gauge | none | When a sweep last read the in folder of at least one user; when the connectors started, until the first one. | connectors |
| `libredi_sftp_gateway_oldest_waiting_seconds` | gauge | none | Age of the oldest file that waits to be sent again after a failed hook call, at the last sweep; 0 when none does. | connectors |
| `libredi_sftp_gateway_sweep_errors_total` | counter | none | Sweeps of the SFTP gateway in which a file or the folder of a user failed. | connectors |
| `libredi_sftp_gateway_sweep_interval_seconds` | gauge | none | How often the SFTP gateway is swept, as configured. | connectors |
| `libredi_sftp_gateway_swept_total` | counter | `outcome` | Files a failed hook call left in an in folder of the SFTP gateway, by what the sweeper did: recorded, rejected (set aside for good) or failed (tried again). | connectors |
| `libredi_sftp_gateway_unswept_users` | gauge | none | Users of the SFTP gateway the sweeper cannot look at, SFTPGo refusing it or having no in folder for them: an upload whose hook call failed stays there. | connectors |
| `libredi_sftp_gateway_uploads_total` | counter | `outcome` | Calls of the SFTP gateway's hook, by how they ended: recorded, refused for good, unnamed (sftpGateway.endpoints does not name the user, so nothing takes its files), failed or crowded (the sweeper sends those two again), denied (the password of the rules is not the connectors'), invalid (not a call of the rules) or skipped (a name that is not a file to record). | connectors |
| `libredi_sftp_gateway_waiting_files` | gauge | none | Files of the SFTP gateway's users that wait to be sent again after a failed hook call, at the last sweep. | connectors |

## The AS2 gateway

| Metric | Type | Labels | Meaning | From |
| --- | --- | --- | --- | --- |
| `libredi_as2_certificate_days_left` | gauge | `as2_id`, `environment` | Days before the current certificate of an AS2 identifier in use expires, from 90 days on, negative after | connectors |
| `libredi_as2_configuration_errors_total` | counter | none | Times the configuration of the AS2 gateway could not be read or written | connectors |
| `libredi_as2_endpoint_ready` | gauge | `endpoint`, `environment` | 1 for an AS2 endpoint the gateway serves, 0 for one it cannot (the log says why) | connectors |
| `libredi_as2_oldest_file_age_seconds` | gauge | `direction` | Age of the oldest file waiting in the folders of the AS2 gateway: to_send (the gateway has not taken it) or received (not recorded yet) | connectors |

## In-app alerts

| Metric | Type | Labels | Meaning | From |
| --- | --- | --- | --- | --- |
| `libredi_alert_deliveries_failed_total` | counter | none | In-app alerts that the connectors could not deliver (their endpoint, mail relay or webhook refused them). | worker |
| `libredi_alert_sweep_timestamp_seconds` | gauge | `environment` | When the worker last swept an environment for messages that need a person. | worker |
| `libredi_alerts_total` | counter | `environment`, `outcome` | In-app alerts handed to the connectors (sent) or that could not be (failed), by environment. | worker |

## The synthetic probe

| Metric | Type | Labels | Meaning | From |
| --- | --- | --- | --- | --- |
| `libredi_probe_duration_seconds` | gauge | none | How long the last probe delivered took, from intake to delivery. | `probe.sh` |
| `libredi_probe_first_run_timestamp_seconds` | gauge | none | When scripts/probe.sh first ran with this folder. | `probe.sh` |
| `libredi_probe_last_run_timestamp_seconds` | gauge | none | When scripts/probe.sh last ran. | `probe.sh` |
| `libredi_probe_last_success_timestamp_seconds` | gauge | none | When a probe was last delivered in time. | `probe.sh` |
| `libredi_probe_success` | gauge | none | 1 when the last probe was delivered in time, 0 otherwise. | `probe.sh` |

## The translator

| Metric | Type | Labels | Meaning | From |
| --- | --- | --- | --- | --- |
| `libredi_translator_documents_waiting` | gauge | none | Documents that wait for their turn. | translator |
| `libredi_translator_limits_reached_total` | counter | `limit` | Documents stopped by a limit, by the name of the limit. | translator |
| `libredi_translator_run_seconds` | histogram | none | Time a document was in the pool of workers, whether it was mapped or not. | translator |
| `libredi_translator_wait_seconds` | histogram | none | Time a document waited for its turn. | translator |
| `libredi_translator_workers` | gauge | `state` | Workers of this replica, by state: busy with a document, idle, or stopping. | translator |
| `libredi_translator_workers_ended_total` | counter | `reason` | Workers that ended: idle for a while, stopped for their time or their memory, failed by themselves, or closed with the service. | translator |
| `libredi_translator_workers_max` | gauge | none | Workers this replica may run at once. | translator |

## PostgreSQL

| Metric | Type | Labels | Meaning | From |
| --- | --- | --- | --- | --- |
| `libredi_postgres_check_timestamp_seconds` | gauge | none | When scripts/check-postgres.sh last ran. | `check-postgres.sh` |
| `libredi_postgres_connections` | gauge | `state` | Client connections to PostgreSQL, by state. | `check-postgres.sh` |
| `libredi_postgres_connections_max` | gauge | none | Connections PostgreSQL gives its clients, those of superusers apart. | `check-postgres.sh` |
| `libredi_postgres_connections_used` | gauge | none | Client connections to PostgreSQL. | `check-postgres.sh` |
| `libredi_postgres_database_size_bytes` | gauge | `database` | Size of each database. | `check-postgres.sh` |
| `libredi_postgres_deadlocks_total` | counter | `database` | Deadlocks PostgreSQL broke, by database. | `check-postgres.sh` |
| `libredi_postgres_duplicate_interchanges_last_hour` | gauge | `environment` | Files of the last hour not processed: their interchanges were received already. | `check-postgres.sh` |
| `libredi_postgres_longest_idle_in_transaction_seconds` | gauge | none | How long a session has been idle in a transaction, at most. | `check-postgres.sh` |
| `libredi_postgres_longest_transaction_seconds` | gauge | none | How long the longest transaction of a client has run, the dump of the backup apart. | `check-postgres.sh` |
| `libredi_postgres_queue_length` | gauge | `queue` | Jobs in each queue of pgmq, dead-letter queues included, whether they are ready or not. | `check-postgres.sh` |
| `libredi_postgres_queue_oldest_message_age_seconds` | gauge | `queue` | How long the job of a queue that has been ready the longest has waited to be taken; 0 when none is ready. | `check-postgres.sh` |
| `libredi_postgres_replication_slots_inactive` | gauge | none | Replication slots that no replica reads: each keeps every WAL file. | `check-postgres.sh` |
| `libredi_postgres_up` | gauge | none | 1 when scripts/check-postgres.sh could query PostgreSQL. | `check-postgres.sh` |
| `libredi_postgres_wal_bytes` | gauge | none | Size of the write-ahead log. | `check-postgres.sh` |
| `libredi_postgres_xid_age` | gauge | none | Age of the oldest transaction id not frozen, in transactions: writes stop at 2 billion. | `check-postgres.sh` |

## Storage and backups

| Metric | Type | Labels | Meaning | From |
| --- | --- | --- | --- | --- |
| `libredi_backup_last_size_bytes` | gauge | none | The size of the last backup of scripts/backup.sh. | `backup.sh` |
| `libredi_backup_last_success_timestamp_seconds` | gauge | none | When the last backup of scripts/backup.sh ended. | `backup.sh` |
| `libredi_backup_last_verified_timestamp_seconds` | gauge | none | When scripts/verify-backup.sh last restored a backup successfully. | `verify-backup.sh` |
| `libredi_storage_check_timestamp_seconds` | gauge | none | When scripts/check-storage.sh last measured every volume. | `check-storage.sh` |
| `libredi_storage_free_bytes` | gauge | `volume` | Space left for the services on the file system of a volume of Libredi. | `check-storage.sh` |
| `libredi_storage_free_files` | gauge | `volume` | Files (inodes) left on the file system of a volume of Libredi. | `check-storage.sh` |
| `libredi_storage_used_bytes` | gauge | `volume` | Space used on the file system of a volume of Libredi. | `check-storage.sh` |
| `libredi_storage_used_files` | gauge | `volume` | Files (inodes) used on the file system of a volume of Libredi. | `check-storage.sh` |

## More than a service can do, and what it depends on

| Metric | Type | Labels | Meaning | From |
| --- | --- | --- | --- | --- |
| `libredi_circuit_open` | gauge | `dependency` | 1 while the calls to a dependency that keeps failing are refused, 0 otherwise, by dependency. | worker, mcp, connectors |
| `libredi_dependency_failures_total` | counter | `dependency` | Calls to a dependency that it failed (no answer, or an answer that says it is in trouble), by dependency. | worker, mcp, connectors |
| `libredi_http_clients_at_their_pace` | gauge | none | Requests without a place while their client sends the body or reads the answer. | api, mcp |
| `libredi_http_clients_cut_total` | counter | `reason` | Connections cut, by reason: late (the answer was not over in time), slow (too many clients sent or read slowly), reading (others waited for the place of the answer) or pipelined (a second request before the first was answered). | api, mcp |
| `libredi_http_connections_dropped_total` | counter | none | Connections closed as they came, because the server had as many as it may have. | api, translator, mcp, worker |
| `libredi_http_place_wait_seconds` | histogram | `class` | Time requests that had to wait for a place waited, by class, when they got one. | api, mcp |
| `libredi_http_places` | gauge | `class` | Requests of a class that this replica handles at once, at most. | api, mcp, connectors |
| `libredi_http_places_taken` | gauge | `class` | Requests of a class that have a place. | api, mcp, connectors |
| `libredi_http_requests_refused_total` | counter | `class`, `reason` | Requests refused for lack of a place, by class and reason (full, waited or closing). | api, mcp, connectors |
| `libredi_http_requests_waiting` | gauge | `class` | Requests of a class that wait for a place. | api, mcp |

## Every service

| Metric | Type | Labels | Meaning | From |
| --- | --- | --- | --- | --- |
| `go_goroutines` | gauge | none | Goroutines of the process. | connectors |
| `go_heap_inuse_bytes` | gauge | none | Heap in use of the process. | connectors |
| `libredi_http_request_duration_seconds` | histogram | `method`, `route` | Time to answer an HTTP request, by method and route. | api, translator, mcp, worker |
| `libredi_http_requests_in_flight` | gauge | none | HTTP requests being handled. | api, translator, mcp, worker |
| `libredi_http_requests_total` | counter | `method`, `route`, `status` | HTTP requests answered, by method, route and status. | api, translator, mcp, worker |
| `libredi_metric_series_dropped_total` | counter | `metric` | Observations not recorded, by metric: it had too many label sets. | api, translator, mcp, worker, connectors |
| `nodejs_eventloop_lag_seconds` | gauge | none | 99th percentile of the lag of the event loop since the previous reading of the metrics: each reading starts a new window, so only one scraper should read them. | api, translator, mcp, worker |
| `nodejs_heap_used_bytes` | gauge | none | Heap in use of the process. | api, translator, mcp, worker |
| `process_cpu_seconds_total` | counter | none | CPU time of the process, user and system, in seconds. | api, translator, mcp, worker, connectors |
| `process_resident_memory_bytes` | gauge | none | Resident memory of the process. | api, translator, mcp, worker, connectors |
| `process_uptime_seconds` | gauge | none | Seconds since the process started. | api, translator, mcp, worker, connectors |
| `tracing_spans_dropped_total` | counter | none | Spans lost: the queue was full, or the collector did not take them. | api, translator, mcp, worker |
| `tracing_spans_exported_total` | counter | none | Spans sent to the trace collector. | api, translator, mcp, worker |

## Labels

**A label is never made of what a partner or a client sends**: no partner, message, file or token
is in one (they are in the logs, with the message's id). Each has few values:

| Label | Values | Meaning |
| --- | --- | --- |
| `environment` | `test`, `production` | The environment of the message, the endpoint or the sweep. |
| `state` | `received`, `parsed`, `validated`, `mapped`, `failed`, `active`, `idle`, `idle in transaction`, `idle in transaction (aborted)`, `fastpath function call`, `disabled`, `busy`, `stopping` | The step of a message in progress, from received to mapped, or failed; for libredi_postgres_connections, that of a session of PostgreSQL, from active to disabled; for libredi_translator_workers, that of a worker (busy, idle, stopping). |
| `queue` | `messages`, `messages_dlq`, `worker_events`, `worker_events_dlq`, `connectors_deliver`, `connectors_deliver_dlq`, `worker_schedules`, `worker_schedules_dlq`, `worker_retention`, `worker_retention_dlq` | A queue of pgmq, named by the migrations; `<queue>_dlq` is its dead-letter queue. |
| `type` | `message.parse`, `message.map`, `message.render`, `contrl.receive`, `transport.deliver`, `transport.result`, `alerts.sweep`, `retention.sweep`, `unknown` | The type of a job, one that the code declares; `unknown` for a job that could not be read. |
| `outcome` | `succeeded`, `retried`, `deferred`, `dead_lettered`, `sent`, `failed`, `recorded`, `rejected`, `refused`, `unnamed`, `crowded`, `denied`, `invalid`, `skipped` | What became of a job, an alert or a file, as the metric's help says. |
| `method` | 8 at most | A standard HTTP method, or `other`. |
| `route` | 100 at most | The pattern of a route the service declares (`/messages/:id`), or `other`: never the path a client sends. |
| `status` | 20 at most | The HTTP status answered, or `aborted` when the client left. |
| `endpoint` | As many as configured | The name of an endpoint of connectors.json, chosen by who configures it; always with its environment, since a name may be used in both. |
| `code` | `FAILED`, `REFUSED`, `TOO_LARGE`, `MAIL`, `DAMAGED`, `FILE_TOO_LARGE`, `PARTNER_RATE_REACHED`, `PARTNER_DAILY_FILES_REACHED`, `PARTNER_DAILY_BYTES_REACHED` | Why the connectors set a file aside, or the api refused it for what its partner may send. |
| `volume` | `database`, `archive`, `backups` | A volume that scripts/check-storage.sh measures. |
| `database` | 3 at most | A database of the PostgreSQL of the stack. |
| `metric` | 60 at most | A metric of this list that had too many label sets. |
| `limit` | `timeoutMs`, `maxDepth`, `maxAtOnce`, `maxSequence`, `maxPadLength`, `maxPictureLength`, `maxStringLength`, `maxValueSize`, `maxNesting`, `maxOutputSize`, `maxFields`, `maxExpressionLength`, `maxMappingLength`, `memoryMb`, `residentMb`, `other` | A limit of a mapping, by its name in the configuration. |
| `reason` | `sender_not_allowed`, `no_verdict`, `other_server`, `unreadable`, `not_checked`, `ambiguous`, `other_domain`, `no_signature`, `odd_signature`, `several_senders`, `result_none`, `result_fail`, `result_policy`, `result_neutral`, `result_temperror`, `result_permerror`, `result_other`, `idle`, `time`, `memory`, `failed`, `closed`, `no_sender`, `late`, `slow`, `reading`, `pipelined`, `full`, `waited`, `closing` | Why a mail was refused for its sender ([files in](connectors.md#files-in)), or why a worker of the translator ended; why a request had no place, or a connection was cut. |
| `class` | `intake`, `files`, `console`, `tools`, `tests` | The requests that share the places of a service: of the api, the files that come in (`intake`), those that are read (`files`) and everything else (`console`); the tools of mcp; the tests of an endpoint by the connectors. |
| `dependency` | `translator`, `api` | What a service calls, and leaves alone while it keeps failing. |
| `as2_id` | As many as configured | An AS2 identifier, ours or a partner's, as the configuration has it; always with its environment. |
| `direction` | `to_send`, `received` | A folder shared with the AS2 gateway: what it has to send, or what it received. |

## From elsewhere

What the alerts and the dashboards also read, from the programs that watch:

| Metric | Labels | From |
| --- | --- | --- |
| `up` | `job`, `instance`, `service` | Prometheus, for each target it scrapes |
| `ALERTS` | `alertname`, `alertstate`, `severity`, `environment`, `endpoint`, `queue`, `volume` | Prometheus: the alerts that fire or are about to |
| `prometheus_rule_evaluation_failures_total` | `rule_group` | Prometheus itself (job prometheus) |
| `alertmanager_notifications_failed_total` | `integration`, `reason` | Alertmanager itself (job alertmanager) |
| `node_filesystem_avail_bytes` | `fstype`, `mountpoint`, `device` | A node_exporter of your own that reads the disks: that of compose.monitoring.yaml does not |
| `node_filesystem_size_bytes` | `fstype`, `mountpoint`, `device` | The same |
