# Monitoring and alerts

How the operator of one machine is told, within minutes and out of band, that Libredi is not
processing: a service down, PostgreSQL down, a queue stuck, messages failed or stuck, the in-app
alerts silent, or the whole machine gone (#457). `compose.monitoring.yaml` adds three containers to
the stack:

| Container | Does |
| --- | --- |
| `prometheus` | Scrapes the services and node_exporter every 30 s, evaluates the rules of [`alerts.yml`](../infra/observability/prometheus/alerts.yml), keeps 15 days of figures (2 GB at most) |
| `alertmanager` | Sends what fires to you, by email and/or webhook, once per problem, again while it lasts (every 2 hours for a critical alert, every day for a warning), and when it is over; and the heartbeat, every minute, to a URL outside the machine |
| `node-exporter` | Only its textfile collector: the figures that `check-storage.sh`, `check-postgres.sh`, `check-archive.sh`, `backup.sh` and `verify-backup.sh` write with `--metrics` |

Nothing is published on the host, no account is needed anywhere, and the stack runs as before
without the file. The metrics and rules are described in [health dashboards](health-dashboards.md),
and what to do for each alert in [operations](operations.md#dashboards-and-alerts).

## Turning it on

1. Run `scripts/init-env.sh` once more (it keeps what exists): it creates
   `config/alertmanager/alertmanager.yml`, from
   [`alertmanager.example.yml`](../infra/observability/alertmanager/alertmanager.example.yml), and
   the folders `data/alertmanager` and `data/metrics`.
2. Set the receivers in `config/alertmanager/alertmanager.yml` ([below](#receivers)), and put each
   secret alone in a file of that folder, readable by you only:

   ```bash
   (umask 077 && read -rs secret && printf '%s' "$secret" >config/alertmanager/smtp-password)
   ```

   It reads the password without showing it or keeping it in the shell's history.

3. Add the file to `COMPOSE_FILE` in `.env`, after the ones already there (`scripts/install.sh`
   writes `compose.yaml:compose.images.yaml`):

   ```bash
   COMPOSE_FILE=compose.yaml:compose.images.yaml:compose.monitoring.yaml
   ```

4. Start it, and check your copy of the configuration:

   ```bash
   docker compose up --detach --wait
   docker compose exec alertmanager amtool check-config /etc/alertmanager/alertmanager.yml
   ```

5. Point the cron jobs of [backup](backup.md#schedule), of the
   [check of the archive](operations.md#the-check-of-the-archive) and of
   [`check-postgres.sh`](operations.md#postgresql) at `--metrics ./data/metrics` (or set
   `LIBREDI_METRICS_PATH` to the folder they already use). Until they run, the alerts on backups,
   storage, the archive and PostgreSQL say that nothing measures them: that is on purpose.
6. [Test](#testing-the-receivers) the receivers and the heartbeat.

The overlay sets `METRICS_PORT=9464` on the api, the worker, the translator, the MCP server and the
connectors: the api then counts the messages every minute for its gauges
([health dashboards](health-dashboards.md#metrics-the-dashboards-read)).

## Receivers

`config/alertmanager/alertmanager.yml` is yours: an upgrade never replaces it. Compare it then with
[`alertmanager.example.yml`](../infra/observability/alertmanager/alertmanager.example.yml), whose
routes and inhibitions follow the rules.

| Receiver | Gets | Said again |
| --- | --- | --- |
| `urgent` | The critical alerts, but those of the test environment: what should wake someone. Give it a pager or a phone; until then it sends an email | Every 2 hours |
| `operator` | The warnings, and every alert of the test environment: to be dealt with the same day | Every day |
| `heartbeat` | The watchdog only ([below](#the-dead-mans-switch)) | Every minute |

**One incident, one message.** When PostgreSQL stops, the services, the queues, the probe and the
partners' polls all raise an alert of their own within the hour. The inhibitions of the example hold
what a cause brings with it, so that you are told of the cause; an alert that outlasts its cause is
told then. What is held shows with `docker compose exec alertmanager amtool alert query --inhibited
--alertmanager.url=http://127.0.0.1:9093`. `scripts/check-observability.sh` tests the routes with
`amtool`, and runs Alertmanager on the incidents of
[`incidents.test`](../infra/observability/alertmanager/incidents.test): for each, the alerts that
fire, and those you are told of.

As shipped, the copy fails open: it sends to `example.com` and its heartbeat goes nowhere.
`scripts/init-env.sh` says so at each run while `COMPOSE_FILE` names `compose.monitoring.yaml`, and
`LibrediAlertmanagerNotifyFailing` fires when a receiver cannot send (a wrong address, relay,
password or URL). Prometheus scrapes Alertmanager for that; the alert goes out through the other
receivers if one works, and `docker compose logs alertmanager` says why.

- **Email**: the relay, the sender and the login in `global`, the password in the file
  `smtp_auth_password_file` names, the address in `to`. Use the relay of the `smtp` endpoint of
  `connectors.json` and the address of the email channel of `config/alerts/alerts.json`: the
  alerts of Prometheus and the in-app alerts then reach the same person the same way.
- **Webhook** (a chat, an incident tool): `webhook_configs` with `url_file`, a file of the folder
  that holds the URL, which often carries a token. Alertmanager posts its own JSON
  ([format](https://prometheus.io/docs/alerting/latest/configuration/#webhook_config)).

## The dead man's switch

Nothing on a machine can say that the machine is off. `LibrediWatchdog` always fires while
Prometheus and Alertmanager work; the `heartbeat` receiver posts it every minute to a URL outside the
machine, and the service behind that URL tells you when the posts stop: the machine, Docker,
Prometheus or Alertmanager is down.

Choose that service yourself; Libredi needs no account anywhere. Without any third party: a
[Healthchecks](https://github.com/healthchecks/healthchecks) or
[Uptime Kuma](https://github.com/louislam/uptime-kuma) ("push" monitor) that you run on another
machine, expecting a ping every minute with a grace of five. Put its URL in
`config/alertmanager/heartbeat-url` (mode 600) and uncomment the `webhook_configs` of `heartbeat`.
Use a public `https` address only for it and the webhooks: Alertmanager posts to whatever they
name.

The same outside service can also fetch `https://<your domain>/api/healthz` every few minutes:
that sees a proxy or an api down even when Alertmanager is fine.

## The synthetic probe

Services that answer do not prove that messages go through. `scripts/probe.sh` sends a fictitious
order to the intake of the api, in the **test** environment, as a partner kept for it, then follows
the message until it is delivered: parsed, validated, mapped by the translator, delivered by the
connectors. From cron every 15 minutes, with `--metrics`, it feeds `LibrediProbeFailing` (no probe
through for 30 minutes) and `LibrediProbeNotRunning`.

Set it up once:

1. **A partner of the test environment** for the probe, with the GLN of the sample
   (`9520000000011`, fictitious), and **one inbound flow** of its own: the reference flow
   `examples/flows/orders-to-csv`, imported with `libredi flow import --partner <it>
   --destination <its endpoint>` ([install](install.md#first-partner-over-sftp)), delivering to
   an endpoint of its own, a folder on this machine such as `./data/probe` mounted into the
   connectors. The intake finds the flow from the partner, since it has only one. Mark that
   folder, and only it, as the probe's sink: `touch ./data/probe/.libredi-probe-sink`. With
   `--sink`, the probe removes every file older than an hour from it, and refuses a folder
   without the mark.
2. **An api token** of the role `operator`, for the test environment only, in a file readable by
   you only: `LIBREDI_PROBE_TOKEN_FILE`. Create the file empty with its mode first,
   `install -m 600 /dev/null /etc/libredi/probe-token`, then write the token into it.
3. **The cron line**, from the folder of the stack:

   ```cron
   */15 * * * * cd /srv/libredi && LIBREDI_PROBE_TOKEN_FILE=/etc/libredi/probe-token scripts/probe.sh --partner 7 --sink ./data/probe --metrics ./data/metrics --quiet
   ```

Each run makes its file unique (its interchange reference and order number), so that the intake
records a new message rather than a duplicate; `--sink` removes what the probe delivered more than
an hour ago. It also acknowledges the alerts of the probes that failed before, so that
`LibrediMessagesFailed` does not stay on in the test environment once the chain works again. The
probe's messages stay in the test environment, under the retention of its settings: about a hundred
a day. The E2E test of the stack runs the probe once (`scripts/e2e-compose.sh`).

## What tells you what

Every way a customer can be let down, and the alert that says so. *Critical* needs someone now, even
at night; the others the same day. The delay is the time from the failure to the alert.

| Problem | Told by | Within |
| --- | --- | --- |
| The machine, Docker, Prometheus or Alertmanager down | The heartbeat (`LibrediWatchdog`) stops: your outside service | What you set there |
| A service stopped or not answering (api, worker, translator, mcp, connectors) | `LibrediServiceDown` (critical) | 3 minutes |
| A replica that hangs, or a service that crashes again and again | `LibrediReplicaNotAnswering`, `LibrediServiceRestarting` | 10 minutes, 1 hour |
| A service that answers with errors | `LibrediServerErrors` | 15 minutes; an hour when a request comes every few minutes |
| The api up, and PostgreSQL out of its reach | `LibrediMessageFiguresStale` | 15 minutes |
| Messages received but not processed or delivered, every service up | `LibrediProbeFailing` (critical), with the [synthetic probe](#the-synthetic-probe) | 35 minutes |
| A message stuck in a step, which the alert names | `LibrediMessagesStuck` | 1 hour |
| A message that failed, a job given up on | `LibrediMessagesFailed`, `LibrediJobsDeadLettered`, `LibrediDeadLetters`, and the in-app alert of the message | 5 minutes |
| The translator or the archive that cannot be used (stopped, hung, a full disk, a folder that is not mounted): the messages wait for it | `LibrediMessagesWaiting` (critical), `LibrediDependencyUnavailable` (critical) | 15 minutes, 6 minutes |
| A queue that nobody drains, jobs that fail | `LibrediQueueStuck` (critical), `LibrediJobsFailing` | 15 minutes |
| A partner unreachable: its files do not come in, or ours do not leave | `LibrediEndpointNotPolled`, `LibrediDeliveriesFailing` | 1 hour |
| A partner at its quota | `LibrediEndpointNotPolled`: its files wait at their source | 1 hour |
| A login, a host key or a certificate refused | `LibrediEndpointDisabled` (critical), `LibrediEndpointUntrusted` (critical) | 1 minute |
| A certificate about to expire | `LibrediCertificateExpiring` | 10 days before |
| An AS2 certificate about to end, ours or a partner's ([AS2](as2-gateway.md)) | `LibrediAs2CertificateExpiring`, `LibrediAs2CertificateEnding` (critical) | 30 days, 7 days before |
| An AS2 partner with whom nothing can be exchanged, or files that stay between the connectors and the AS2 gateway | `LibrediAs2EndpointNotReady` (critical), `LibrediAs2FilesWaiting` (critical) | 5 minutes, 20 minutes |
| Our SFTP gateway down, or some of its users out of the connectors' reach | `LibrediSftpGatewayFailing` (critical), `LibrediSftpGatewayUsersNotSwept` | 35 minutes, 1 hour |
| A file that came in and did not become a message | `LibrediFilesSetAside`, `LibrediMailsRefused`; `LibrediEndpointFilesFailing`, `LibrediSftpGatewayFilesLeft` when it stays at its source | 1 minute; 3 hours, 1 day |
| The api refuses the connectors (their token, or what `connectors.json` names), or a token is about to expire | `LibrediIntakeRefused` (critical), `LibrediApiTokenExpiring` | 10 minutes, 14 days before |
| An interchange received twice, or a control reference used again | `LibrediInterchangesReceivedAgain` | 1 minute |
| A CONTRL that does not come | `LibrediAcknowledgementsOverdue`, and the in-app alert of the message | 1 day |
| PostgreSQL down, near its connection limit, or held by a transaction | `LibrediPostgresDown` (critical), `LibrediPostgresConnectionsHigh`, `LibrediPostgresConnectionsNearLimit` (critical), `LibrediPostgresLongTransaction`, `LibrediPostgresIdleInTransaction`, `LibrediPostgresDeadlocks` | 3 to 20 minutes |
| PostgreSQL about to stop writing | `LibrediPostgresWraparound` (critical), `LibrediPostgresReplicationSlotInactive` | Weeks, days before |
| A disk or a volume that fills up, or runs out of files | `LibrediStorageFillsWithinThreeDays`, `LibrediStorageFilling`, `LibrediStorageAlmostFull` (critical), `LibrediStorageOutOfFiles`, `LibrediHostDiskFilling` | Before it is full |
| A backup that did not run, or was never checked | `LibrediBackupMissing` (critical), `LibrediBackupNotVerified` | 27 hours after the last one, 8 days |
| [Point-in-time recovery](point-in-time-recovery.md), where it is on: the log not archived, or given up; not copied off the machine; no base backup; the repository that fills up; still encrypted to the key of before; the check that no longer runs; no recovery rehearsed | `LibrediPitrLogNotArchived`, `LibrediPitrLogGivenUp` (critical); `LibrediPitrNotCopied`; `LibrediPitrBaseMissing`; `LibrediPitrRepositoryFilling`; `LibrediPitrKeysReplaced`; `LibrediPitrNotChecked`; `LibrediPitrNotRehearsed` | 10 minutes, 1 minute; 20 minutes; 27 hours after the last one; before it is full; 10 minutes; 15 minutes; 35 days |
| A file of the archive lost or damaged | `LibrediArchiveNotSound` (critical) | The next check of its part: a month, with 30 parts |
| The archive, or a part of it, not checked | `LibrediArchiveCheckStopped`, `LibrediArchiveNotChecked` | The night of the check, a week |
| The in-app alerts silent: the sweep stopped, or their mails and webhooks refused | `LibrediAlertSweepStopped`, `LibrediAlertsNotDelivered` | 20 minutes, 1 minute |
| A check of the machine that no longer runs, rules that cannot be evaluated | `LibrediPostgresNotChecked`, `LibrediStorageNotChecked`, `LibrediHostMetricsDown`, `LibrediProbeNotRunning`, `LibrediRulesFailing` | 10 to 35 minutes |
| A receiver of Alertmanager that cannot send | `LibrediAlertmanagerNotifyFailing` (critical), through the other receivers | 10 minutes |

Each alert is tested to fire on its failure
([`alerts.test.yml`](../infra/observability/prometheus/alerts.test.yml)), and none fires on three
normal days: quiet nights, a Saturday without traffic, an upgrade, a partner's server down for 40
minutes, a burst on Monday morning
([`normal-days.test.yml`](../infra/observability/prometheus/normal-days.test.yml)).

**What nothing tells yet:**

- A partner who should have sent something and did not: a silent partner looks like a quiet day.
- A file whose name does not match the `pattern` of its endpoint, or a mail of a sender who is not
  allowed: left out as configured, and counted for the mails only
  (`libredi_connector_mails_refused_total`, reason `sender_not_allowed`).
- A file that a server lists with another time or size at every poll looks as if it were still being
  written, and is not taken. After an hour and ten polls, the connectors' log says so (`a file changes
  at every poll`) and `libredi_connector_files_changing` counts it, but no alert reads that yet.

The in-app alerts of `config/alerts/alerts.json` are sent by the worker through the connectors: they
name the message, but cannot report an outage of the worker, the connectors or PostgreSQL. The
alerts of Prometheus cover those, and the heartbeat covers Prometheus.

Each alert links its entry of the [runbook](runbook.md) (`runbook_url`), which the emails of
Alertmanager show with the other annotations; the emails of the in-app alerts link theirs too.

## Testing the receivers

Send a test alert through Alertmanager; it reaches the `operator` receiver within a minute, and the
`urgent` one with `severity=critical`:

```bash
docker compose exec alertmanager amtool alert add LibrediTest severity=warning \
  --annotation=summary="A test of the receivers of Libredi" --alertmanager.url=http://127.0.0.1:9093
```

`docker compose logs alertmanager` says when a send fails (`Notify for alerts failed`), with the
answer of the relay or the webhook. Check also that your outside service sees the heartbeat.

## Looking at it

Prometheus and Alertmanager publish no port. To see them in a browser, publish them on the
machine's loopback in a `compose.override.yaml`, then reach them through an SSH tunnel. Prometheus
is on internal networks only, where Docker publishes no port, so it needs one more, with no way out
([networks](operations.md#networks)):

```yaml
networks:
  look:
    driver_opts:
      com.docker.network.bridge.enable_ip_masquerade: "false"
services:
  prometheus:
    networks: [look]
    ports: ["127.0.0.1:9090:9090"]
  alertmanager:
    ports: ["127.0.0.1:9093:9093"]
```

A published port lets anyone who can log in to the machine read the figures and add or remove
silences (neither has a login): publish only while you look. Or ask them from the command line:
`docker compose exec prometheus wget -qO-
http://127.0.0.1:9090/api/v1/alerts`. Grafana is not part of the stack: import the dashboards of
[health dashboards](health-dashboards.md) into yours, with this Prometheus as its source.

## Security and cost

- Prometheus reaches the services on their internal networks only (`data`, `translate`, and
  `metrics-mcp`, which it shares with the MCP server alone), so it has no route to the Internet.
  It only scrapes: no admin API, no remote write, no port on the host. The translator, alone on
  `translate`, can reach Prometheus's API there, which holds figures and never a document value
  ([ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)); it still cannot reach PostgreSQL.
- The services serve their metrics on every network they are on, without a login: the proxies and
  the console, on `app`, could read those of the api and the MCP server, and the SFTP gateway, on
  `sftp`, those of the connectors. They are figures with bounded labels, never a partner, a message
  or a token.
- Alertmanager alone reaches the Internet, on a network of its own (`alerting`), for the relay, the
  webhooks and the heartbeat. It runs as `LIBREDI_UID`, so its secret files stay mode 600.
- `config/alertmanager` holds those secrets: keep it with `.env`, as [backup](backup.md) says of
  the configuration folder.
- The three containers may use 1.2 GB of memory at most, and Prometheus 2 GB of disk; the api's
  minute count of the messages reads `api.messages` once per replica.

## Without the overlay

If you run Prometheus elsewhere, use [`prometheus.yml`](../infra/observability/prometheus/prometheus.yml)
and `alerts.yml` as they are, with `METRICS_PORT` set on the services, and change the targets of
`alerting` and of the job `libredi-host` to where your Alertmanager and node_exporter listen. Without
any Prometheus, the cron jobs of [backup](backup.md#alerts) and `check-postgres.sh` mail what needs
you, through a mail transfer agent of the machine, but nothing tells you of a service down.
