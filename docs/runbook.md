# Runbook

One entry per alert: the rules of Prometheus
([`alerts.yml`](../infra/observability/prometheus/alerts.yml), sent by Alertmanager with
[monitoring](monitoring.md)) and the in-app alerts that the worker sends by email and webhook
([operations](operations.md#alerts)). Each rule links its entry in its `runbook_url` annotation,
and each in-app email in its text; `packages/contracts/src/runbook.test.ts` checks that every rule
has one and that the entry exists.

Each entry says what the alert **means**, how to **confirm** it, what to **do**, and when it is
**resolved**. Commands run from the folder of the stack; `scripts/check-stack.sh` gives the state
of everything at once (operations, "Is my install healthy?"). Severities: `critical`
needs someone now, even at night; `warning` the same day.

## Services and queues

### LibrediServiceDown

- **Means**: no replica of a service (api, worker, translator, mcp, connectors) has answered
  Prometheus for 2 minutes, or none runs. What that service does has stopped; or it works and does
  not serve its metrics (`METRICS_PORT` not set, or already taken: its log says so at start).
- **Confirm**: `docker compose ps`; `docker compose logs --tail 50 <service>`.
- **Do**: `docker compose up --detach --wait <service>`. If it fails again at start, the last log
  lines say why: a wrong setting of `.env`, a configuration file it refuses (connectors, flows,
  alerts), PostgreSQL down ([LibrediPostgresDown](#libredipostgresdown)), a full disk
  ([LibrediStorageAlmostFull](#libredistoragealmostfull)), its memory limit (`OOMKilled` in
  `docker inspect`).
- **Resolved when**: the service is `healthy` and Prometheus scrapes it again.

### LibrediReplicaNotAnswering

- **Means**: a replica of a service has not answered Prometheus for 10 minutes, while another
  replica of that service does: the work goes on, with less to do it.
- **Confirm**: `docker compose ps <service>`: the replica that is `unhealthy` or starting.
- **Do**: read its logs (`docker logs <container>`), then `docker restart <container>`. The jobs it
  held come back to the queue when their lease ends.
- **Resolved when**: every replica of the service answers, or the one that hangs is gone.

### LibrediServiceRestarting

- **Means**: a service has started at least three times in 30 minutes, for 30 minutes more: it
  stops by itself, and Docker starts it again. It may look up between two crashes.
- **Confirm**: `docker compose logs --since 1h <service>`: the lines before each start;
  `docker inspect --format '{{.State.OOMKilled}} {{.RestartCount}}' <container>`.
- **Do**: killed for its memory (`OOMKilled`): a very large file or a limit too low, see
  [how the containers run](operations.md#how-the-containers-run). An error at start: a setting or a
  configuration file it refuses. The same message before each crash: report it with its id.
- **Resolved when**: it has run for 30 minutes.

### LibrediQueueStuck

- **Means**: a job of a queue has been ready for more than 10 minutes and nobody took it: no
  consumer reads the queue, or the consumers cannot keep up. A job that waits for its next try,
  while a partner's server is down, does not count.
- **Confirm**: `scripts/check-postgres.sh --verbose`; `docker compose ps worker connectors`.
- **Do**: [a queue that does not drain](operations.md#a-queue-that-does-not-drain): the consumer
  of that queue runs and is healthy (`messages`, `worker_events`, `worker_schedules`: the worker;
  `connectors_deliver`: the connectors); more replicas if they keep up but slowly.
- **Resolved when**: no job has been ready for more than 10 minutes.

### LibrediJobsFailing

- **Means**: more than 10 % of the jobs of a queue, and several of them, are retried or
  dead-lettered, for 15 minutes.
- **Confirm**: `docker compose logs --since 30m worker | grep '"job"'`, or
  `docker compose logs --since 30m connectors | grep '"jobId"'`: the error code of each failure,
  with its message id.
- **Do**: a partner server or the ERP down (the retries will pass once it is back: check it); a
  configuration error (an endpoint, a flow); a bug (the same error on every job: report it with
  the code and the message id).
- **Resolved when**: the rate falls under 10 %.

### LibrediJobsDeadLettered

- **Means**: jobs failed on their last attempt and went to the dead-letter queue: they will not be
  tried again.
- **Confirm**: [the dead-letter queue](operations.md#the-dead-letter-queue): the reason of each
  letter.
- **Do**: fix the cause first, then send the letters again or replay their messages, as that
  section says.
- **Resolved when**: no job is dead-lettered for 15 minutes; empty the letters as
  [LibrediDeadLetters](#libredideadletters) says.

### LibrediMessagesWaiting

- **Means**: for more than 5 minutes, messages have waited for the translator or the archive, which
  cannot be used. None is lost: they go on by themselves within 6 minutes of the end of the outage,
  and are given up only after three days.
- **Confirm**: `docker compose logs --since 15m worker | grep 'jobs wait for'`: one line a minute,
  whose `errorName` says what they wait for.
- **Do**:
  - `TranslatorUnavailable`: [LibrediDependencyUnavailable](#libredidependencyunavailable);
  - `ArchiveUnavailable`: its `errorCode` says why. `ENOSPC`: make room
    ([LibrediStorageAlmostFull](#libredistoragealmostfull)). `EACCES`: the folder is not the user's
    that the services run as (`LIBREDI_UID`). `EROFS`, `EIO`: the disk. `ARCHIVE_EMPTY`: its folder
    is not mounted, or `LIBREDI_ARCHIVE_PATH` names another one;
  - `TranslatorBusy`: it works, and has more calls than it can take: more replicas
    (`docker compose up --detach --scale translator=2`), or fewer consumers
    (`LIBREDI_WORKER_CONCURRENCY`);
  - `ArchiveNotShared`: the translator does not see the files of the worker: both must mount the same
    `LIBREDI_ARCHIVE_PATH`.
- **Resolved when**: no message has waited for 7 minutes. Do not replay those that waited.

### LibrediDependencyUnavailable

- **Means**: for 5 minutes, a service has failed in its calls to another one (`dependency`), and
  leaves it alone between two tries, a minute apart at most.
- **Confirm**: `docker compose ps <dependency>` and its logs: stopped, restarting (`OOMKilled` in
  `docker inspect`), or too busy to answer.
- **Do**: start it again, give it more memory, or add replicas
  (`docker compose up --detach --scale translator=2`). When it is the `api`, look first at what it
  needs: [the database](operations.md#is-my-install-healthy).
- **Resolved when**: a call has worked, or nothing has needed it for 10 minutes.

### LibrediDeadLetters

- **Means**: jobs wait in a dead-letter queue (`<queue>_dlq`), from `check-postgres.sh`.
- **Confirm**: the query of [the dead-letter queue](operations.md#the-dead-letter-queue).
- **Do**: as [LibrediJobsDeadLettered](#libredijobsdeadlettered).
- **Resolved when**: the dead-letter queue is empty.

### LibrediServerErrors

- **Means**: a service answers more than 5 % of its requests with a 5xx for 10 minutes; or, in
  quiet hours, one in five for most of an hour. Health checks are not counted.
- **Confirm**: `docker compose logs --since 15m <service> | grep '"statusCode":5'`; each line has
  its request id.
- **Do**: PostgreSQL slow or down (the api's `/readyz`), a full disk, a bug (the same route every
  time: report it with the request id). No such line, and `libredi_http_requests_refused_total`
  grows: the replica is full, and refuses what it cannot take
  ([when more comes than a replica can handle](operations.md#when-more-comes-than-a-replica-can-handle)).
- **Resolved when**: errors fall under 5 %.

### LibrediApiTokenExpiring

- **Means**: an API token expires within 14 days, or expired in the last 7. Whatever uses it stops
  when it expires: the connectors' intake (no file is recorded any more), the ERP, the probe, an MCP
  client. Tokens made for 30 days or less are not counted.
- **Confirm**: the console, *API tokens*, or the command of [API tokens](operations.md#api-tokens)
  that lists those that expire soon.
- **Do**: rotate it ([API tokens](operations.md#api-tokens)): both secrets work while you replace
  it where it is used (the connectors': the file that `intake.token` of `connectors.json` names,
  `config/secrets/intake-token` in the install guide, then `docker compose restart connectors`).
  Revoke it if nothing uses it any more.
- **Resolved when**: no token is about to expire: one that is being rotated, or is revoked, no
  longer counts.

## Endpoints

The endpoints of the connectors: a partner's server or mailbox, a folder of the ERP. Each alert
names the endpoint and its environment, as `connectors.json` does.

### LibrediEndpointNotPolled

- **Means**: no poll of an endpoint has gone through for an hour (three intervals, when it is polled
  less often than every 20 minutes): what its partner sends does not come in.
- **Confirm**: `docker compose logs --since 2h connectors | grep '"endpoint":"<name>"'`: the error
  of each poll (`poll failed`, `scan failed`). The console tests the endpoint (*Endpoints*).
- **Do**: as the error says: a server that does not answer (ask the partner), a login refused, a
  folder that is gone; the intake that asks to wait (429), when the partner reached its quota
  ([what a partner may send](operations.md#what-a-partner-may-send)). When every endpoint is
  concerned: the disk of the archive, or the api down.
- **Resolved when**: a poll goes through. The files waited at their source.

### LibrediEndpointFilesFailing

- **Means**: an endpoint answers, but at least one file has failed at every poll for three hours
  (eight intervals, when it is polled less often). The other files come in; those that fail stay at
  their source. Or its folder holds more files than one listing may, and some are never taken, so
  that new ones may be hidden behind them ([limits](connectors.md#in-compose)).
- **Confirm**: `docker compose logs --since 4h connectors | grep '"endpoint":"<name>"'`: `poll
  failed`, with the code of the error; at the debug level (`LOG_LEVEL`), the file. For such a folder,
  one line when it started: `the folder of an endpoint holds more than one listing may`.
- **Do**: a mail the api does not take (a wrong `partner` or environment of the endpoint); a file
  delivered that cannot be removed or moved at its source (the partner's server does not let us:
  ask for the right, or set `moveTo`); a folder with too many files that are not for us: move them
  elsewhere at the source.
- **Resolved when**: a poll ends without an error.

### LibrediSftpGatewayFailing

- **Means**: our SFTP gateway has given no folder to the connectors for 30 minutes: it is down, so
  partners cannot send their files, or it refuses the connectors' key.
- **Confirm**: `docker compose ps sftp-gateway`; `docker compose logs --since 1h connectors | grep
  'scan failed'`.
- **Do**: start it again (`docker compose up --detach --wait sftp-gateway`). When it is up, the
  log of the connectors has a code that starts with `SFTPGO_`: uploads still go through the hook, and
  [LibrediSftpGatewayUsersNotSwept](#libredisftpgatewayusersnotswept) says what to do for each.
- **Resolved when**: a sweep reads the folder of a user: it records what the partners left meanwhile.

### LibrediSftpGatewayFilesLeft

- **Means**: files have been in the `in/` folder of a user of our SFTP gateway for more than a day,
  or every sweep has failed for a user or a file for three hours. They are not messages.
- **Confirm**: `docker compose logs --since 1d connectors | grep 'sftp-gateway-sweep'`: the user, the
  file and the reason.
- **Do**: a temporary name (`.part`, `.filepart`): an upload that never ended; ask the partner to
  send it again, and remove it. A name with control characters: ask for another name. A user that
  cannot be read: its permissions ([files left in `in`](sftp-gateway.md#files-left-in-in)). The
  partner's quota: [what a partner may send](operations.md#what-a-partner-may-send).
- **Resolved when**: no file has stayed for more than a day, and a sweep ends without an error.

### LibrediDeliveriesFailing

- **Means**: in the last three hours, every attempt to deliver to an endpoint failed, and none
  passed: its server is down, or refuses the login or the files.
- **Confirm**: `docker compose logs --since 3h connectors | grep '"endpoint":"<name>"'`, or the test
  of the endpoint in the console.
- **Do**: call the partner, or fix the endpoint. Once every try of a delivery has failed, its message
  fails ([LibrediMessagesFailed](#libredimessagesfailed)) and its job waits in the dead-letter queue:
  once the server answers, send the letters again ([the dead-letter
  queue](operations.md#the-dead-letter-queue)), and do not replay the messages too.
- **Resolved when**: a file is delivered to the endpoint, or nothing was tried for three hours.

### LibrediFilesSetAside

- **Means**: files that came in during the last day were set aside: too large, refused by the intake,
  failed several polls in a row, or a mail without a file that can be taken. They are not messages,
  the console does not show them, and nothing takes them again by itself. `sftp-gateway` is our SFTP
  gateway.
- **Confirm**: `docker compose logs --since 1d connectors | grep -E 'set aside|over the maximum|no
  file in the mail'`: the endpoint and the reason.
- **Do**: fix the cause (the limit of the endpoint or of the partner, the flow that is missing), then
  give the file back: [files that keep failing](connectors.md#files-that-keep-failing) says where
  each kind of endpoint puts it; `in/.rejected/` of the user for the SFTP gateway; the error mailbox
  for a mail; `set-aside/` for [AS2](as2-gateway.md#a-file-set-aside). Or ask the partner for another
  file.
- **Resolved when**: no file was set aside for a day. It does not know whether they were handled.

### LibrediMailsRefused

- **Means**: in the last day, mails that say they are from a sender you allow were refused, since the
  receiving mail server found no valid DMARC or DKIM for them. Either the partner's signatures broke,
  and its orders do not come in, or someone else writes in its name.
- **Confirm**: `docker compose logs --since 1d connectors | grep 'mail refused'` gives the reason of
  each, and [files in](connectors.md#files-in) what each asks for. `no_verdict`, `other_server` and
  `not_checked` are about our mail server, not the partner. The mails are in the error mailbox of the
  endpoint, with their headers.
- **Do**: ask the partner, by another channel, whether it sent them. If it did, its mail
  administrator fixes the signatures ([files in](connectors.md#files-in)), and it sends the files
  again. Never process such a mail before asking.
- **Resolved when**: no such mail for a day.

### LibrediCertificateExpiring

- **Means**: the TLS certificate of an endpoint expires within 10 days. Most renew by themselves
  well before: this one did not. Once expired, every transfer with it is refused.
- **Confirm**: `libredi_connector_certificate_expiry_timestamp_seconds`, or `openssl s_client
  -connect <host>:<port> </dev/null | openssl x509 -noout -enddate`.
- **Do**: tell the partner, with the date; renew yours when the server is your own
  ([a certificate or a host key](operations.md#a-certificate-or-a-host-key)).
- **Resolved when**: the server presents a certificate valid for longer (checked every 12 hours, and
  at a restart of the connectors).

### LibrediEndpointUntrusted

- **Means**: the connectors refuse the server of an endpoint: its certificate is not trusted, or
  its SFTP host key is not the pinned one. Its transfers are refused until it is fixed.
- **Confirm**: the in-app alert of that endpoint (certificate-untrusted, host-key-changed), or
  `libredi_connector_endpoint_untrusted{endpoint="<id>"}` in Prometheus.
- **Do**: [a certificate or a host key](operations.md#a-certificate-or-a-host-key): check with the
  partner, by another channel, before trusting a new certificate or host key.
- **Resolved when**: the endpoint is trusted again (checked every 10 minutes, or at a restart of
  the connectors).

### LibrediEndpointDisabled

- **Means**: the connectors left an endpoint off: its configuration cannot be used (such as a
  mailbox without `authServId` while the sender check is on), or its server refuses them (the login,
  a host key that changed, a destination that is not allowed), and they try again every hour only, as
  more logins could lock the account. The other endpoints run; this one takes no file meanwhile.
- **Confirm**: the line `endpoint disabled` or `polling paused` of the connectors' log, with its
  error: `docker compose logs connectors | grep -E 'endpoint disabled|polling paused'`.
- **Do**: fix the endpoint in `connectors.json` ([files in](connectors.md#files-in) for a
  mailbox), or the account with the partner, then `docker compose restart connectors`.
- **Resolved when**: the connectors start the endpoint, or a poll goes through
  (`libredi_connector_endpoint_disabled` back at 0).

### LibrediIntakeRefused

- **Means**: the api refuses what the connectors send for an endpoint, for a reason that is not the
  file's. Nothing is lost: the files wait at their source (the partner's server, `in/`, the mailbox,
  the ERP's folder), and are taken once it is fixed.
- **Confirm**: the code in the connectors' log, `docker compose logs connectors | grep INTAKE_`:
  - `INTAKE_TOKEN_REFUSED`: the token of `intake.token` expired, was revoked, or does not have the
    role or the environment of the endpoint (console, *API tokens*);
  - `INTAKE_REFUSED`: the api does not have the endpoint or the partner that `connectors.json`
    names, or the two services do not share one archive. The api's log says which.
- **Do**: make a new token ([install](install.md#first-partner-over-sftp), step 4), write it to
  `config/secrets/intake-token`, then `docker compose restart connectors`; or create the endpoint, or
  correct `connectors.json`.
- **Resolved when**: the api has refused the connectors for no file of the endpoint for 30 minutes,
  and a poll of it went through: up to its interval after the fix, or at once with a restart. The
  files themselves are taken at the next poll.

### LibrediSftpGatewayUsersNotSwept

- **Means**: for an hour, the connectors' sweeper has not been able to look at the files of one or
  more users of `sftpGateway`. Uploads still go through the hook; one whose hook call fails waits in
  the user's `in/`.
- **Confirm**: `docker compose logs connectors | grep SFTPGO_`, which also names the user:
  - `SFTPGO_NO_IN_FOLDER`: the gateway has no `in/` of this user: it is not created yet, or its home
    folder is elsewhere;
  - `SFTPGO_ACCOUNT_REFUSED`, `SFTPGO_KEY_REFUSED`: the sweeper's account or its API key, so every user;
  - `SFTPGO_USER_REFUSED`: without an account, SFTPGo does not let the sweeper act as this user;
  - `SFTPGO_ADDRESS_BANNED`: the defender has banned the connectors; `SFTPGO_FULL`: the gateway is at
    its cap of connections, so every user.
- **Do**: create the user (`scripts/sftp-gateway.sh user <name> --key <file>`), or remove it from
  `connectors.json`; make [the account](sftp-gateway.md#the-sweepers-account) and its key again
  (`scripts/sftp-gateway.sh sweeper`), then restart the connectors. After a ban,
  `docker compose restart sftp-gateway connectors` lifts it.
- **Resolved when**: the sweeper looks at every user
  (`libredi_sftp_gateway_unswept_users` back at 0).

### LibrediAs2CertificateExpiring

- **Means**: the current certificate of an AS2 identifier in use, ours or a partner's, ends in less
  than 30 days. Messages still go through.
- **Confirm**: `GET /environments/<environment>/as2-certificates` lists the certificates of each
  identifier, with their end and which one is current.
- **Do**: [change it](as2-gateway.md#changing-a-certificate). Ours takes the longest: each partner
  has to install the new one before it is made current.
- **Resolved when**: the new certificate is the current one.

### LibrediAs2CertificateEnding

- **Means**: as above, with less than 7 days left, or none (a negative number): the gateway and the
  partner then refuse each other's messages and receipts.
- **Confirm** and **do**: as [LibrediAs2CertificateExpiring](#libredias2certificateexpiring),
  today, and by telephone. What could not be sent waits on the message, and is sent again with a
  replay.
- **Resolved when**: the new certificate is the current one.

### LibrediAs2EndpointNotReady

- **Means**: the gateway was not given an AS2 endpoint: it neither sends to the partner nor takes
  its messages.
- **Confirm**: `docker compose logs connectors | grep 'cannot exchange'` names the endpoint and the
  reason: `NO_CERTIFICATE` or `NO_PARTNER_CERTIFICATE` (none that is valid today), `PRIVATE_KEY`
  (ours cannot be opened: the sealing keys changed), `SETTINGS`, `NO_PARTNER`.
- **Do**: add the certificate ([docs](as2-gateway.md#certificates)), or correct the endpoint. An
  endpoint you do not need any more: switch it off.
- **Resolved when**: the endpoint is ready; the connectors look every few seconds.

### LibrediAs2FilesWaiting

- **Means**: for a quarter of an hour, files have waited in the folders the connectors share with
  the AS2 gateway. `to_send`: the gateway does not take them. `received`: the connectors do not
  record what it received. Nothing is lost: they wait.
- **Confirm**: `docker compose ps as2-gateway`, then its log and the connectors'.
- **Do**:
  - `to_send`: the gateway is down or not healthy; its health check says why (a disk nearly full,
    outcomes it cannot write). It starts again by itself after a crash. A partner that is slow to
    answer does not set this alert off: its files wait their turn.
  - `received`: the api or PostgreSQL is down, or the intake refuses the files (a partner's quota):
    the connectors' log has the code. `INTAKE_TURNED_OFF`: the endpoint or its partner was turned
    off just after they came. The partner has its receipts: turn it on again until they are
    recorded, or ask the partner.
- **Resolved when**: the folders are empty again.

## Messages

### LibrediMessagesFailed

- **Means**: messages received in the last 9 days are `failed`, were not replayed, and nobody
  acknowledged their alert: they wait for a person (counted by the api every minute).
- **Confirm**: the console, *Messages*, state `failed`: each with its error in plain language.
- **Do**: [a failed message, and replay](operations.md#a-failed-message-and-replay): fix the cause
  (the partner's file, a mapping, an endpoint), then replay. When nothing is left to do, such as a
  file that the partner corrected and sent again, acknowledge its alert with a note (the console,
  *Alerts*; in production, with an admin token): the message stays `failed`, and waits for nobody. An
  environment whose saved alert settings turn the alerts on failed messages off raises none.
- **Resolved when**: every failed message of the environment was replayed, or its alert
  acknowledged. Do not silence the alert: a silence hides the next failure too.

### LibrediMessagesStuck

- **Means**: a message has been in one step for an hour, which the alert names (received, parsed,
  validated, mapped): nothing moves it on. A message that stays `mapped` waits for its delivery.
- **Confirm**: the console, *Messages*, filtered on that state; its history shows the step.
- **Do**, when they are `mapped`, look first at the server they go to: a partner or an ERP that is down
  keeps them there, tried again for a day (`deliver.retryFor`), and they go out by themselves once it
  is back ([LibrediDeliveriesFailing](#libredideliveriesfailing)). Otherwise the service of that step
  is down or its queue does not drain:
  [LibrediServiceDown](#librediservicedown), [LibrediQueueStuck](#librediqueuestuck). Once it runs
  again, the message goes on by itself.
- **Resolved when**: no message stays in a step for an hour.

### LibrediAcknowledgementsOverdue

- **Means**: an interchange delivered to a partner has waited more than a day for its CONTRL.
- **Confirm**: the console, *Messages*, outbound, state `delivered`, oldest first.
- **Do**: ask the partner whether they received the file; send it again if they did not. A
  partner that never sends a CONTRL keeps this alert on: raise the delay in `alerts.yml`, or
  silence it for that environment in Alertmanager.
- **Resolved when**: the CONTRL arrives (the message becomes `acknowledged`) or no interchange
  waits more than a day.

### LibrediMessageFiguresStale

- **Means**: the api has not counted the messages for 15 minutes (10 without a count, then 5 more
  before it fires): the three alerts above are blind.
- **Confirm**: `docker compose logs --since 15m api | grep 'cannot count the messages'`.
- **Do**: PostgreSQL down or slow (the count reads `api.messages`), or no replica of the api with
  `METRICS_PORT`.
- **Resolved when**: the api counts again (`libredi_message_figures_timestamp_seconds` moves).

### LibrediProbeFailing

- **Means**: no probe of `scripts/probe.sh` has gone through the whole chain (intake, worker,
  translator, connectors, delivery) for 30 minutes, while the probe runs: messages are received
  but not processed or not delivered, even if every service answers.
- **Confirm**: the mail of its cron job, or `scripts/probe.sh --partner <id>` by hand: it says
  where the message stopped (its state) and its id; the console shows its history, with the code
  of its error. Each run acknowledges the alerts of the probes that failed, so that
  [LibrediMessagesFailed](#libredimessagesfailed) does not stay on after them.
- **Do**: as the step says: [LibrediServiceDown](#librediservicedown) or
  [LibrediQueueStuck](#librediqueuestuck) for a step that does not move; a `failed` probe with a
  code of mapping or delivery, when the configuration of the probe's flow or endpoint changed
  ([monitoring](monitoring.md#the-synthetic-probe)).
- **Resolved when**: a probe is delivered again.

### LibrediProbeNotRunning

- **Means**: `scripts/probe.sh` has not run for 30 minutes: the chain is not proved meanwhile.
- **Confirm**: its cron line; `ls -l` of the metrics folder (`libredi_probe.prom`).
- **Do**: run it by hand with `--metrics`; fix its cron line, its token
  (`LIBREDI_PROBE_TOKEN_FILE`) or the folder it writes in.
- **Resolved when**: it runs again every 15 minutes.

### LibrediInterchangesReceivedAgain

- **Means**: in the last hour, files were not processed because their interchanges (sender,
  recipient, control reference) were received already; each was answered with a CONTRL that
  rejects it as a duplicate (26). From `check-postgres.sh`.
- **Confirm**: the console, *Messages*, state `duplicate`, each with its original.
- **Do**: [interchanges received again](operations.md#interchanges-received-again): nothing for a
  partner that sent a file again; replay once each message that is new, when a partner's control
  references started again, and ask the partner to number on from where it was.
- **Resolved when**: no file is recorded as a duplicate for an hour.

## In-app alerts

### LibrediAlertSweepStopped

- **Means**: the worker has not swept an environment for 20 minutes (10 without a sweep, then 10
  more before it fires): no in-app alert of a failed, stuck or unacknowledged message goes out.
  The alerts of Prometheus still do.
- **Confirm**: `docker compose logs --since 15m worker | grep -E 'schedules|alerts'`;
  `scripts/check-stack.sh` (section Scheduler).
- **Do**: no worker runs ([LibrediServiceDown](#librediservicedown)), or the queue
  `worker_schedules` does not drain ([LibrediQueueStuck](#librediqueuestuck)).
- **Resolved when**: each environment is swept again every minute.

### LibrediAlertsNotDelivered

- **Means**: in-app alerts were refused by their mail relay or webhook, or the worker could not
  hand them to the connectors. They are tried again 6 times while the incident lasts.
- **Confirm**: `docker compose logs --since 1h worker | grep 'not delivered'`;
  `docker compose logs --since 1h connectors`: the answer of the relay or the webhook.
- **Do**: fix the endpoint of the channel in `connectors/connectors.json` (server, password,
  URL), then `docker compose restart connectors`.
- **Resolved when**: no alert fails for 30 minutes.

### In-app failed

- **Means**: the email or webhook of the worker for one message that is `failed`.
- **Do**: open the link of the alert; [a failed message, and replay](operations.md#a-failed-message-and-replay).
- **Resolved when**: the message is replayed or closed. The alert is sent once per incident.

### In-app stuck

- **Means**: one message has stayed in a step for `stuckAfterMinutes` (alert settings).
- **Do**: as [LibrediMessagesStuck](#libredimessagesstuck).
- **Resolved when**: the message moves on.

### In-app missing-acknowledgement

- **Means**: one message has been `delivered` for `acknowledgementWithinMinutes` without a CONTRL.
- **Do**: as [LibrediAcknowledgementsOverdue](#librediacknowledgementsoverdue).
- **Resolved when**: the CONTRL arrives.

### In-app acknowledgement-not-delivered

- **Means**: a partner's interchange was read and answered, and the connectors gave up delivering the
  answer (its CONTRL) to the partner. The message itself goes on: only the partner does not know.
- **Do**: read the error in the history of the message (`GET /messages/{id}/history`,
  `acknowledgements`, or the MCP tool `get_message`), and fix the endpoint the flow sends its
  acknowledgements to (`acknowledgements.endpoint`), or ask the partner to. Then send it again:
  `POST /environments/{environment}/messages/{id}/acknowledgements/{sha256}/resend`, with the SHA-256
  of its file (an operator in test, an admin in production). It is the same CONTRL, under the same
  reference.
  Replaying the message does not send it again: a replay answers the partner nothing.
- **Resolved when**: the CONTRL is delivered.

### In-app certificate-expiring

- **Means**: the TLS certificate of an endpoint expires soon.
- **Do**: ask the partner for the renewed certificate, or renew yours;
  [a certificate or a host key](operations.md#a-certificate-or-a-host-key).
- **Resolved when**: the endpoint presents a certificate valid long enough.

### In-app certificate-expired

- **Means**: the TLS certificate of an endpoint has expired: transfers with it fail.
- **Do**: as [In-app certificate-expiring](#in-app-certificate-expiring), now.
- **Resolved when**: transfers with the endpoint pass again.

### In-app certificate-untrusted

- **Means**: an endpoint presents a certificate that its trust settings do not accept.
- **Do**: check with the partner that the certificate is theirs before trusting it;
  [a certificate or a host key](operations.md#a-certificate-or-a-host-key).
- **Resolved when**: the certificate is trusted, or replaced by one that is.

### In-app host-key-changed

- **Means**: the SFTP server of a partner presents another host key: Libredi does not connect
  until a person checks it (it could be someone else's server).
- **Do**: check the new fingerprint with the partner by another channel, then update the endpoint;
  [a certificate or a host key](operations.md#a-certificate-or-a-host-key).
- **Resolved when**: the endpoint knows the new key and transfers pass.

### In-app test

- **Means**: an administrator asked for a test alert (console, *Settings > Alerts*) to check that
  a channel reaches someone. Nothing needs a person.
- **Do**: nothing; if the test did not arrive on a channel, check that channel's settings and
  [LibrediAlertsNotDelivered](#libredialertsnotdelivered).
- **Resolved when**: it needs no resolution; each test is sent once.

## Monitoring

### LibrediWatchdog

- **Means**: always firing while Prometheus and Alertmanager work: the heartbeat of the
  [dead man's switch](monitoring.md#the-dead-mans-switch). It must go to the heartbeat receiver,
  never to a person.
- **Do**: nothing. If a person receives it, fix the routes of `config/alertmanager/alertmanager.yml`.
  When your outside service says the heartbeat stopped: the machine, Docker, Prometheus or
  Alertmanager is down; reach the machine and `docker compose ps`.

### LibrediAlertmanagerNotifyFailing

- **Means**: Alertmanager cannot send by a kind of receiver (email, webhook): alerts do not reach
  you that way.
- **Confirm**: `docker compose logs --since 30m alertmanager | grep -i 'notify'`: the answer of the
  relay or the webhook.
- **Do**: fix the receivers of `config/alertmanager/alertmanager.yml` (address left at
  `example.com`, relay, password file, URL), then `docker compose restart alertmanager`; test
  with `docker compose exec alertmanager amtool alert add ...`
  ([monitoring](monitoring.md#testing-the-receivers)).
- **Resolved when**: no send fails for 10 minutes.

### LibrediRulesFailing

- **Means**: Prometheus cannot evaluate rules of a group: its alerts may be blind, while the
  watchdog, another rule, still fires.
- **Confirm**: `docker compose logs --since 30m prometheus | grep -i 'evaluating rule failed'`: the
  rule and the error, often two series where the rule expects one.
- **Do**: a rule you changed: `scripts/check-observability.sh`. A rule as shipped: report it with
  that line.
- **Resolved when**: no evaluation fails for 15 minutes.

### LibrediHostMetricsDown

- **Means**: Prometheus cannot reach node_exporter: storage, backups and PostgreSQL are not watched.
- **Confirm**: `docker compose ps node-exporter` (or your own node_exporter).
- **Do**: `docker compose up --detach --wait node-exporter`; its folder must exist
  (`LIBREDI_METRICS_PATH`).
- **Resolved when**: node_exporter answers.

## Storage and backups

### LibrediStorageFilling

- **Means**: a volume (database, archive, backups) is more than 80 % full.
- **Confirm**: `scripts/check-storage.sh --archive ./data/archive --backups /backups`.
- **Do**: [storage](operations.md#storage): grow the volume, move old backups off the machine,
  check the retention.
- **Resolved when**: under 80 %.

### LibrediStorageAlmostFull

- **Means**: a volume is more than 90 % full: it will be full soon, and a full database stops
  every flow. It stops the changes made in the console or with the api too, revoking a token
  included ([when something leaks](security-operations.md#when-something-leaks)).
- **Confirm** and **do**: as [LibrediStorageFilling](#libredistoragefilling), now.
- **Resolved when**: under 90 %.

### LibrediStorageOutOfFiles

- **Means**: a volume has used more than 80 % of its files (inodes): the archive is one file per
  object, and a file system out of inodes refuses new files while it still has space.
- **Confirm**: `df -i` on the volume.
- **Do**: [storage](operations.md#storage): a larger file system, or one made with more inodes.
- **Resolved when**: under 80 %.

### LibrediStorageFillsWithinThreeDays

- **Means**: a volume more than half full will be full within three days, at the pace of the last
  six hours and of the last day.
- **Confirm**: the dashboard `libredi-host.json`, or `check-storage.sh` an hour apart.
- **Do**: find what grows: a partner sending much more, retention not purging, a loop of
  duplicates. Then as [LibrediStorageFilling](#libredistoragefilling).
- **Resolved when**: the free space no longer falls that fast.

### LibrediStorageNotChecked

- **Means**: `scripts/check-storage.sh` has not measured every volume for 30 minutes: storage is
  not watched.
- **Confirm**: its cron job, and its mail; `ls -l` of the metrics folder.
- **Do**: run it by hand with `--metrics`, fix what it says (a volume it cannot measure, a folder
  it cannot write in), and its cron line ([backup](backup.md#schedule)).
- **Resolved when**: it writes its figures every 10 minutes.

### LibrediHostDiskFilling

- **Means**: a disk of the machine is more than 85 % full (Docker's own files count too). Only with
  a node_exporter of your own that reads the disks: that of `compose.monitoring.yaml` does not, and
  the volume `database` of [LibrediStorageFilling](#libredistoragefilling) is on Docker's disk.
- **Confirm**: `df -h`; `docker system df`.
- **Do**: [storage](operations.md#storage); remove unused images (`docker image prune`), never
  volumes: they hold the database and the SFTP gateway's keys.
- **Resolved when**: under 85 %.

### LibrediBackupMissing

- **Means**: no backup has succeeded for more than 26 hours.
- **Confirm**: the mail of the cron job of `scripts/backup.sh`; `ls -lt /backups | head`.
- **Do**: run the backup by hand ([backup](backup.md#back-up)); fix what it says (the stack down,
  the recipients file, a full backup volume, a configuration folder it cannot read).
- **Resolved when**: a backup succeeds (its `--metrics` file is written).

### LibrediBackupNotVerified

- **Means**: no backup has been restored and checked for more than 8 days.
- **Do**: `scripts/verify-backup.sh` on the latest backup, where the private key is
  ([verify](backup.md#verify)).
- **Resolved when**: a check succeeds with `--metrics`.

## Point-in-time recovery

For an installation that [turned it on](point-in-time-recovery.md#turn-it-on). `scripts/pitr-check.sh
--verbose` gives the figures behind all of these.

### LibrediPitrLogNotArchived

- **Means**: the write-ahead log has not reached the repository for more than 5 minutes. Orders go on,
  what came in since is on the disk of the database only, and the log grows there.
- **Confirm**: `docker compose logs --since 10m postgres | grep pitr`; `df -h` of `LIBREDI_PITR_PATH`.
- **Do**: mount the folder again (after a reboot without its disk, PostgreSQL holds an empty folder
  instead: `docker compose up --detach --wait --force-recreate --no-deps postgres`), or make room in
  it (`scripts/pitr-base.sh --prune --keep 3` removes the older base backups and their log, and takes
  none). If its rights changed: it belongs to `LIBREDI_UID`, mode 2770. PostgreSQL archives what
  waited by itself.
- **Resolved when**: `scripts/pitr-check.sh` is quiet.

### LibrediPitrLogGivenUp

- **Means**: the log could not be archived, the disk of the database had less than 10 % free, and a
  part of the log was given up rather than stop the gateway; or a file of it has gone from the
  repository. No recovery can go past that moment; what comes after it is protected by the nightly
  backup only.
- **Confirm**: `scripts/pitr-check.sh` names the file that is missing;
  `docker compose exec postgres cat /var/lib/postgresql/pitr-gap` says what was given up, and when.
- **Do**: as above, then `scripts/pitr-base.sh`: recovery works again from there. Then find why the
  disk of the database was nearly full ([storage](operations.md#storage)).
- **Resolved when**: the base backup succeeded.

### LibrediPitrBaseMissing

- **Means**: no base backup has succeeded for more than 26 hours. A recovery works from the last one,
  and replays more log every day.
- **Confirm**: the mail of the cron job of `scripts/pitr-base.sh`.
- **Do**: run it by hand and fix what it says: the repository full or gone, the stack down.
- **Resolved when**: it succeeds.

### LibrediPitrNotCopied

- **Means**: `scripts/pitr-copy.sh` has not succeeded for more than 15 minutes: the last files are not
  signed, and not in the bucket. They are safe from a lost disk, not from a lost machine.
- **Confirm**: the mail of its cron job, or run it by hand.
- **Do**: the network, the credentials or the quota of the bucket; the signing key. The next run goes
  on from where it stopped. An object that is there "with other contents" was not written by this
  machine: change the keys of the bucket and find who has them, then give `LIBREDI_PITR_BUCKET` another
  prefix.
- **Resolved when**: it succeeds.

### LibrediPitrRepositoryFilling

- **Means**: the volume of the repository is more than 85 % full. Full, it takes no more of the log.
- **Do**: keep fewer base backups (`scripts/pitr-base.sh --prune --keep 3`, and the same `--keep` in
  the cron line), or make the volume larger
  ([its size](point-in-time-recovery.md#the-size-of-the-repository)). Folders of earlier databases
  (other system identifiers) are never removed by the scripts: remove them once you no longer need
  them.
- **Resolved when**: it is under 85 %.

### LibrediPitrKeysReplaced

- **Means**: the recipients file (`LIBREDI_PITR_RECIPIENTS`) was replaced, and the container of
  PostgreSQL still has the one of before: the log and the base backups are encrypted to the old keys.
  Once the old private key is destroyed, nobody can recover from them.
- **Do**: [a new key](point-in-time-recovery.md#a-new-key): make the container again, then a base
  backup. Do not destroy the old private key before the older base backups are gone.
- **Resolved when**: `scripts/pitr-check.sh` is quiet.

### LibrediPitrNotRehearsed

- **Means**: no recovery has been rehearsed for 35 days, or none ever. The log arrives and no file is
  missing, but nobody knows that the private key opens it, nor how long a recovery takes now.
- **Do**: [rehearse](point-in-time-recovery.md#rehearse) one, where the private key is. If it
  fails, a recovery would too: what it says is what to repair, today.
- **Resolved when**: a rehearsal succeeds with `--metrics`.

### LibrediPitrNotChecked

- **Means**: nobody knows whether the recovery works: `scripts/pitr-check.sh` has not run for 10
  minutes, or PostgreSQL does not answer it or does not archive its log.
- **Confirm**: run it by hand. "does not archive its log": `compose.pitr.yaml` is no longer in
  `COMPOSE_FILE` of `.env`.
- **Do**: put it back, then `docker compose up --detach --wait`; the cron line; PostgreSQL
  ([LibrediPostgresDown](#libredipostgresdown)).
- **Resolved when**: it runs every minute and exits 0.

## The archive

Told by `scripts/check-archive.sh --metrics`, when it runs from cron
([the check of the archive](operations.md#the-check-of-the-archive)).

### LibrediArchiveNotSound

- **Means**: files that the database refers to are missing from the archive, damaged, or cannot be
  read. Their messages cannot be downloaded, replayed or delivered again. New messages are not
  concerned.
- **Confirm**: the output of the check, which cron mails or logs: one line for each file, with the
  messages that need it. Later, run the check of the part that the alert names again
  (`--read --part 3/30`).
- **Do**: [bring the files back from a backup](operations.md#the-check-of-the-archive). Damaged or
  unreadable: look at the disk before anything else.
- **Resolved when**: the same check, with the same `--part`, `--read` and `--metrics`, finds them in
  place: run it by hand rather than wait for its night. A whole `--read` with `--metrics` stands for
  every other.

### LibrediArchiveCheckStopped

- **Means**: the last check of that part stopped before its end: what is in the rest of it is not
  known. What it had found is told by the alert above.
- **Confirm**: its output says what stopped it: the database, the disk of the archive, or a time
  limit.
- **Do**: run it again with the same options. A check that does not fit in its night wants more parts.
- **Resolved when**: a check of that part goes to its end with `--metrics`.

### LibrediArchiveNotChecked

- **Means**: a part of the archive was not checked for a week more than it takes to come back to it,
  one part a night, or no check ever left its result. A file damaged there is not known.
- **Confirm**: the dates of the files `libredi_archive_check*.prom` in the folder of node_exporter.
- **Do**: put the [cron line](operations.md#the-check-of-the-archive) in place, or run the
  check of that part by hand. After a change in the number of parts, or from parts to the whole,
  remove the `.prom` files of the old ones: nothing writes them any more.
- **Resolved when**: every part that has a file there was checked within that time.
- **Not told**: a part that never left a result, such as the one of a night on which the machine is
  always off. Count the files once the cron line has run for a month: one for each part.

## PostgreSQL

The section [PostgreSQL](operations.md#postgresql) of operations has the queries.

### LibrediPostgresDown

- **Means**: PostgreSQL does not answer: every service that uses it stops working.
- **Confirm**: `docker compose ps postgres`; `docker compose logs --tail 50 postgres`.
- **Do**: a full disk ([LibrediStorageAlmostFull](#libredistoragealmostfull)), memory, a crash;
  `docker compose up --detach --wait postgres`.
- **Resolved when**: it answers, and the services are healthy again.

### LibrediPostgresNotChecked

- **Means**: `scripts/check-postgres.sh` has not run for 5 minutes: PostgreSQL and the queues are
  not watched.
- **Do**: its cron line ([PostgreSQL](operations.md#postgresql)); run it by hand.
- **Resolved when**: it writes its figures every minute.

### LibrediPostgresConnectionsHigh

- **Means**: more than 80 % of the connections are used: the next replicas cannot connect.
- **Confirm**: `scripts/check-postgres.sh --verbose`, and who holds them with the query of
  [connections](operations.md#connections).
- **Do**: fewer replicas, or a larger `LIBREDI_POSTGRES_MAX_CONNECTIONS`, within the memory of the
  postgres service ([connections](operations.md#connections)).
- **Resolved when**: under 80 %.

### LibrediPostgresConnectionsNearLimit

- **Means**: more than 95 % of the connections are used: PostgreSQL refuses the next sessions
  (`53300`). A worker replica that starts stops, and starts again until there is room; the api's
  pool cannot grow (500s at intake), a connector cannot poll.
- **Confirm**: as for `LibrediPostgresConnectionsHigh`; the worker's start-up line
  `PostgreSQL has no room for this replica`: it then stops, and starts again, without taking any.
- **Do**: at once, scale a service down (`docker compose up -d --scale worker=<n>`), or end
  connections that are not given back (`pg_terminate_backend`). Then size the budget
  ([the connections of PostgreSQL](scaling.md#the-connections-of-postgresql)).
- **Resolved when**: under 95 %; `LibrediPostgresConnectionsHigh` may still fire.

### LibrediPostgresLongTransaction

- **Means**: a transaction has run for more than 15 minutes: it holds locks and stops vacuum. The
  dump of the nightly backup is not counted.
- **Confirm**: the query of `pg_stat_activity` of [PostgreSQL](operations.md#postgresql).
- **Do**: a job that hangs, a person's `psql` left open: `pg_cancel_backend`, then
  `pg_terminate_backend`.
- **Resolved when**: no transaction runs that long.

### LibrediPostgresIdleInTransaction

- **Means**: a session has been idle in a transaction for 5 minutes.
- **Confirm** and **do**: as [LibrediPostgresLongTransaction](#libredipostgreslongtransaction).
- **Resolved when**: the session ends.

### LibrediPostgresWraparound

- **Means**: transaction ids are more than a billion old: PostgreSQL will stop writing to avoid a
  wraparound if vacuum does not catch up.
- **Do**: `VACUUM (FREEZE, VERBOSE)` the largest tables, and remove what stops vacuum (a long
  transaction, a replication slot); [PostgreSQL](operations.md#postgresql).
- **Resolved when**: the age falls under a billion.

### LibrediPostgresReplicationSlotInactive

- **Means**: a replication slot that no replica uses keeps every WAL file: the disk fills.
- **Do**: Libredi uses none; check with whoever added it, then drop it
  ([PostgreSQL](operations.md#postgresql)).
- **Resolved when**: no inactive slot remains.

### LibrediPostgresDeadlocks

- **Means**: PostgreSQL broke more than 5 deadlocks in the last hour; each job is tried again. A
  few are harmless, and raise nothing.
- **Confirm**: `docker compose logs postgres | grep -i deadlock`: the statements.
- **Do**: many are a bug: report them with the statements.
- **Resolved when**: an hour passes with 5 or fewer.
