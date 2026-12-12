# Connectors service

`services/connectors` moves files between Libredi and the outside: partners' SFTP and FTP
servers, ERP drop folders, mailboxes, webhooks. It brings files **in** to the api's message
intake, and sends files **out** when a `transport.deliver` job asks for it.

Without configuration it only serves `/healthz`. Point `CONNECTORS_CONFIG` at a JSON file
to make it work; [`connectors.example.json`](../services/connectors/connectors.example.json)
shows every kind of endpoint, and a test keeps it valid.

## Configuration

The file is read and checked when the service starts: an unknown key, a missing section,
an endpoint without host key verification or an unreadable secret stops the start-up with
exit code 2 and every problem listed, instead of failing hours later. Secrets are never in
the file: each is `{"env": "NAME"}`, `{"file": "/run/secrets/name"}` or, for an endpoint
only, `{"stored": "password"}` ([stored secrets](#stored-secrets)).

| Key | Meaning |
| --- | --- |
| `replicaId` | Name of this replica in leases; the host name when absent, which is right in almost every deployment. Each replica needs its own: a value copied to every replica would let two of them hold the same lease and take the same file |
| `database` | PostgreSQL with pgmq: leases shared by the replicas, and the `transport.deliver` queue. Without it, leases hold in one process only: run a single replica |
| `archiveDir` | The shared archive volume, with the layout of `@libredi/archive` |
| `intake` | `url`, `token` (an operator API token, for every environment the endpoints serve) and `environment` of the api, whose `POST /messages/archived` records received files; `environment` is also the one of the endpoints that name none ([environments](#environments)). Required when an endpoint polls |
| `certificateCheck` | `interval` (12 h by default) or `off`, and the `environment` (`test` or `production`) and `consoleUrl` every alert names: the checks of certificates and host keys, below |
| `sftpGateway` | The hook SFTPGo's upload action calls, served at `/hooks/sftpgo/upload`: `username` and `password` (a secret reference) of the action's HTTP basic credentials, and `partners`, the partner id of each SFTPGo user; `environments`, the environment of each SFTPGo user's uploads (`intake.environment` for the others); `sweep`, the sweeper that sends again the files a failed hook call left in `/in` ([files left in in](sftp-gateway.md#files-left-in-in)). Needs `intake` ([SFTP gateway](sftp-gateway.md)) |
| `deliver` | Takes `transport.deliver` jobs from `queue` (`connectors_deliver` by default) with `concurrency` workers. Needs `database`. The queues (`connectors_deliver`, its `_dlq`, and `worker_events` for the results) are created by the database migrations; the service checks they exist at start-up and stops with their names if not |
| `connectionTest` | `allowedDirs`: the folders the connection test may read files from (secrets, CA bundles, known hosts) and test as drop folders, `/run/secrets` only when absent; `allowedEnvPrefixes`: prefixes of the environment variables it may read besides those the endpoints use ([testing an endpoint](#testing-an-endpoint)) |
| `egress` | `allow`: the internal destinations endpoints may reach, as CIDRs, addresses or host names ([outbound destinations](#outbound-destinations)) |
| `endpoints` | The endpoints, below |

## In Compose

In [`compose.yaml`](../compose.yaml) the connectors read `connectors/connectors.json` of the
configuration folder (`LIBREDI_CONFIG_PATH`, `./config` by default), mounted read-only, and its
`secrets/` folder is their `/etc/libredi/secrets`. They share the archive folder with the api and the
worker, connect to PostgreSQL as `libredi_connectors_login` (`LIBREDI_DATABASE_URL`, set by
Compose), and run as the owner of the folders, `LIBREDI_UID` ([install](install.md#configuration-and-data)).

`scripts/init-env.sh` starts the folder with
[`connectors.compose.json`](../services/connectors/connectors.compose.json): the database, the
archive and the `transport.deliver` consumer, and no endpoint, so the service starts before you
have any. To add the first endpoint that polls, which needs the api's intake:

1. Create an API token with the role `operator` for the environment the endpoints serve
   (`POST /api/tokens`, or the console), and write it to `config/secrets/intake-token`, mode 600.
2. Add the intake and the endpoint to `config/connectors/connectors.json`, with every secret by
   file under `/etc/libredi/secrets`:

   ```json
   "intake": {
     "url": "http://api:8080",
     "token": { "file": "/etc/libredi/secrets/intake-token" },
     "environment": "test"
   },
   ```

3. `docker compose restart connectors`, then `docker compose logs connectors`: a configuration
   error stops the start with every problem listed.

The secrets folder holds only what the endpoints need, and the connectors know no database
password but their own login's: the owner's stays with the `migrate` service.

The secrets are not under `/run/secrets` on purpose: a [connection test](#testing-an-endpoint)
reads the files its request names under `connectionTest.allowedDirs` (`/run/secrets` by default)
and sends them to the host its request names, so a folder it may read is a folder whose secrets
anyone allowed to run tests can send to a server of theirs. In Compose a test therefore cannot use
the secrets of the configured endpoints by file. To test a new endpoint before configuring it, put
its secret in a folder of its own, mount it, and list that folder in `allowedDirs`.

## Endpoints

Each endpoint has a `name` (the one jobs use), a `kind`, the section of that kind, an
`environment` (`test` or `production`; `intake.environment` when absent), optionally a
`partner` id passed to the intake, and its `id` in the api (the number the console shows;
digits, no leading zero), which an endpoint with a stored secret needs.

| Kind | Brings files in with `poll` | Sends files out |
| --- | --- | --- |
| `sftp`, `ftp` | `poll`: `interval`, `dir`, `pattern`, `moveTo` | with `push`: `dir` |
| `folder` | `poll`: `interval` (the folder's own `pattern`, pickup mode, done and error folders) | when it has no `poll` |
| `imap` | `poll`: `interval` (allowed senders, mailboxes) | no |
| `smtp` | no | to `to`, with `subject`, as an attachment or as the body (`body`, below) |
| `webhook` | no (inbound webhooks go through the api) | signed POST |

Durations are strings such as `"30s"` or `"2m"`, the `timeout` of a transport section too (an
integer is still read as nanoseconds, as earlier versions wrote it).

## Stored secrets

An admin can enter an endpoint's password, private key or webhook secret in the console: the
api seals it and keeps it in the database (`api.endpoint_secrets`), and the connectors are
the only service that opens it ([format](../contracts/secrets/README.md)). In the
configuration, the endpoint names it with `{"stored": "<field>"}` where it would put `env` or
`file`, and gives its `id`:

```json
{
  "id": "12",
  "name": "acme-sftp",
  "kind": "sftp",
  "sftp": { "host": "sftp.acme.example", "user": "libredi", "password": { "stored": "password" },
            "hostKeyFingerprint": "SHA256:... (ED25519)" },
  "push": { "dir": "/in" }
}
```

- The field (`password`, `privateKey`, `secret`) is the one the console stored, and the
  secret is the one sealed for this endpoint id: a value copied to another endpoint does not open.
  Any stored field of the endpoint may fill any of its secret settings: what binds a secret is
  its endpoint, and so its destination.
- Only endpoints may have one. `database`, `intake.token` and `sftpGateway.password` stay `env` or
  `file`: they are what opens the stored ones. The configuration also needs `database`, and
  the service `LIBREDI_MASTER_KEYS` (`id:base64key` pairs, the first one current), the same
  value as the api.
- The secrets are read once, at start-up, like the others: a missing keyring, a field never
  stored, a value that does not open (`UNKNOWN_KEY`, `TAMPERED`, `MALFORMED`) stops the
  start-up with exit code 2, naming the endpoint, the field and the code, never the value.
  After a change in the console, restart the service.
- The connectors' database role reads one value at a time, through functions of its own
  (migration `endpoint_secrets`), and cannot read the table.

**Rotating the master keys**: put the new key first in `LIBREDI_MASTER_KEYS`, keep the old
ones after it, restart the api and the connectors, then run

```sh
docker compose run --rm connectors rewrap-secrets
```

It needs the same `CONNECTORS_CONFIG` (for its `database`) and `LIBREDI_MASTER_KEYS` as
the service, listens on no port, and seals again every value under an old key, with a new data
key. A value an admin sets at the same moment is left alone (counted as `changedMeanwhile`).
It logs one line with the counts and, for a value that does not open, its endpoint id, field and
code; the exit code is 0 when nothing failed, 1 when a value or the database failed, 2 for a bad
configuration. Remove an old key once a run reports nothing left.

### Environments

Partners, endpoints, flows and messages belong to an environment, `test` or `production`, and
the connectors keep them apart (#437):

- A `transport.deliver` job goes only through an endpoint of its envelope's `environment`
  with the name it gives. Two endpoints may share a name in two environments: a test flow
  and its production copy share their folder, hence their `deliver.yaml`, and each reaches
  its own endpoint. A job that names an endpoint of the other environment only is sent
  nowhere: it fails at once with the code `WRONG_ENVIRONMENT`.
- A file received at an endpoint is recorded in the endpoint's environment, and an upload to
  the SFTP gateway in its user's (`sftpGateway.environments`). The intake token must be
  allowed both environments when the endpoints serve both.
- Certificate and host key alerts name the endpoint's environment, and so does the gauge of
  the days left; each poller holds the lease of its endpoint in its environment. The other
  metrics and the logs name an endpoint by its name only: two endpoints sharing a name share
  their series. One folder cannot be polled by two endpoints.
- Without `intake`, every endpoint must name its `environment`: a configuration of
  destinations only that names none no longer loads.

One connectors deployment (with as many replicas as needed) serves every environment of a
database: two deployments with different endpoints would take each other's jobs from the
shared `connectors_deliver` queue, and fail them. Names are unique within an environment.

```json
"endpoints": [
  { "name": "erp-orders", "environment": "test", "kind": "folder", "folder": { "dir": "/srv/erp-test/in" } },
  { "name": "erp-orders", "environment": "production", "kind": "folder", "folder": { "dir": "/srv/erp/in" } }
]
```

## Files in

Every source runs under a lease named after it, so among N replicas one polls it at a
time. A received file is stored in the shared archive, then recorded by the api's intake
by reference, `POST /messages/archived`: only the SHA-256, the size, the endpoint, the
remote name and the time travel, never the bytes again (ADR 10, section 4), and the api
checks that the archive holds the object with that size. The idempotency key is
`connectors:<endpoint>:<sha256>`: a file received twice (a poll that crashed before
removing it) gives one message. Only then is the remote file removed or moved, the
drop-folder file moved to `done/`, or the mail flagged.

From a mail of an allowed sender, an `imap` endpoint takes the attachments, the parts that have
a file name (inline, or `text/plain; name="orders.edi"`, as EDI translators often send them) and
the parts of an EDI type (`application/edifact`, `application/edi-x12`,
`application/edi-consent`). It keeps their bytes as sent: a text part is not converted from its
charset, so an interchange in ISO 8859-1 stays as it was. The text of the mail and the pictures
of an HTML body (inline, with a `Content-ID`) are not files. A mail without any file is never
consumed silently: it goes to `errorMailbox`, or is marked as seen when there is none, and is
reported as a failed poll (`poll failed` in the logs, `libredi_connector_poll_errors_total`). So
does a mail that does not parse, with a part in a transfer encoding that cannot be decoded, or
with more than 100 files; such a mail delivers none of its files.

A login the server refuses for its credentials stops the mailbox's poller until the service
restarts, so that a wrong password is not tried again and again until the account is locked: a
`NO` without a code, or with `AUTHENTICATIONFAILED`, `AUTHORIZATIONFAILED`, `EXPIRED` or another
code that does not say it is temporary. So does a certificate that fails verification. A
connection cut during the login, a `BAD` or `BYE` answer, and a refusal the server says is
temporary ([RFC 5530](https://www.rfc-editor.org/rfc/rfc5530): `UNAVAILABLE`, `LIMIT`, `INUSE`,
`SERVERBUG`) are tried again, as SFTP and FTP do. Since some servers answer a wrong password by
cutting the connection, each login failure in a row doubles the wait before the next poll, up to
an hour; a poll that does not fail at the login goes back to the interval.

The pollers and the SFTP gateway hook record files through one client
(`services/connectors/internal/intake`), built on the Go client generated from
`contracts/openapi/api.yaml`, so the request, the headers (bearer token, `traceparent`) and the
reading of the answers are written once: a 4xx other than 408 and 429 is a refusal that retrying
will not change (422: the object is missing or of another size), anything else is tried again.

## Files out

The api or the worker enqueues a `transport.deliver` job
([schema](../contracts/jobs/transport-deliver.schema.json)) on `connectors_deliver`, with
the endpoint, the file name and the archive reference. The consumer
(`services/connectors/internal/jobs`: leases, fencing, retries, dead-lettering) sends the
file and completes the job; a transport failure is retried with backoff, then
dead-lettered to `connectors_deliver_dlq`. A job for
an unknown endpoint, of another type or version, or with an invalid payload is
dead-lettered at once. Every job is first checked against the schemas of `contracts/jobs`
(the envelope and the payload, formats and patterns included), embedded in the binary by
`scripts/generate-go.sh` (`internal/jobschema`, #401); its dead letter says where and which
rule, never a value of the job, and a job whose envelope breaks its schema gets no result. A job
over 64 KiB, with two keys that differ only in case (Go would read the one the schema did not
check), or with a number written with an exponent is refused before that.
Retries do not duplicate: the SFTP and FTP pushes and the drop
folder find the same bytes already there (and a drop folder in the marker mode gets the
marker a stopped try did not write); webhooks carry a key of the delivery as
`Idempotency-Key`, and mails a Message-ID made of it. The key is the SHA-256 of the message
id, the endpoint, the file name and the archive reference: the same on every retry of one
delivery, and another for each file of a message, so that a receiver that drops a key it
already had never drops the second file of a message.

A delivery is completed in the database once its file is sent. When that statement fails
(PostgreSQL restarting, a dropped connection), the connectors try it again with the same
claim, every 200 ms up to every 5 s, while they keep the job's lease: the job is not taken
again, and its file not sent again, unless the replica stops or loses the lease meanwhile.
A stopping replica leaves such a job to its lease rather than giving it back at once. The
log line `job done but not completed` says which jobs wait.

An `smtp` endpoint sends the file as an attachment by default (`"body": "attachment"`),
which suits EDI files: the subject is the endpoint's `subject`, or else the file name.
With `"body": "inline-text"` the file **is** the mail, a single `text/plain` part in
UTF-8: that is how alerts reach a mailbox, the worker archiving the text of the alert
under its subject followed by `.txt`. The subject is the endpoint's `subject`, or else the
file name without `.txt`. The file must be UTF-8 text of at most 256 KiB, with no control
character but tab, line feed, carriage return and form feed; any other file fails at once,
without a retry, with the code `NOT_TEXT`.

A mail is sent once: when the relay has accepted it (its answer to the end of the data), an
error that follows, such as a `QUIT` that fails because the relay closed the connection, is
ignored instead of sending the mail again.

## Outbound destinations

A configured address (an SFTP or FTP host, a mail server, a webhook URL) must not become a
way into the internal network: every connection the endpoints open goes through one
destination guard, `services/connectors/internal/egress`, and so do the certificate checks
and the connection test (`POST /v1/endpoints/test`), which answers `DESTINATION_FORBIDDEN`
at its `tcp` step. The guard is on from start-up, with or without a configuration file.
The api intake and the database are internal by design and do not go through it.

The guard refuses by default the loopback (`127.0.0.0/8`, `::1`), private (RFC 1918
`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, carrier-grade NAT `100.64.0.0/10`, ULA
`fc00::/7`), link-local (`169.254.0.0/16`, `fe80::/10`) and cloud metadata
(`169.254.169.254`, `fd00:ec2::254`) addresses, and the unspecified, documentation,
benchmarking, multicast and reserved ones. IPv4-mapped and NAT64 (`64:ff9b::/96`)
addresses are checked as the IPv4 address they reach.

The check runs in `net.Dialer.Control`, on the address the connection is about to be made
to, after name resolution: a name that resolves to a public address when it is configured
and to an internal one at delivery time (DNS rebinding) is refused just the same. Webhooks
never follow redirects. A refused connection is not retried: the delivery fails at once
with the code `DESTINATION_FORBIDDEN` and a generic text that does not tell which address
the name resolved to.

To reach an ERP or a partner over a private network, list it under `egress.allow`:

```json
"egress": { "allow": ["10.20.0.0/16", "192.168.1.10", "erp.internal"] }
```

A CIDR or an address opens that network whatever name leads to it; a host name is trusted
whatever it resolves to, so name only hosts whose DNS you control. An invalid entry stops
the start-up like any other configuration error.

## Results

When a delivery job ends, delivered or given up on, the service sends a
`transport.result` job ([schema](../contracts/jobs/transport-result.schema.json)) to the
worker's `worker_events` queue, **in the same transaction** as the end of the delivery job
(the fenced delete of pgmq): a result is never lost and never sent twice, and a replica
that lost the job's lease sends none. The envelope names the message; the payload carries
the `deliveryId` (the id of the `transport.deliver` job in its queue), the file delivered
(`archiveSha256`), the outcome (`delivered` or `failed`), the time and the attempt. A
failure has a code (`UNKNOWN_ENDPOINT`, `WRONG_ENVIRONMENT`, `INVALID_JOB`,
`FILE_UNAVAILABLE`, `CONFLICT`, `DESTINATION_FORBIDDEN`, `NOT_TEXT`, `REJECTED`, `UNREACHABLE`,
`WORKER_STOPPED`) and a generic text: no data from the file or the partner's answer, which
stays in the debug logs.
A job given back for a retry has no result yet.

## Certificates and host keys

Every 12 hours (`certificateCheck.interval`; `certificateCheck.off` turns it off), under a
lease so that one replica checks, the service connects to each endpoint without logging
in and reads:

- the TLS certificate of FTPS servers (explicit or implicit), webhook receivers (HTTPS)
  and mail servers (SMTP and IMAP, STARTTLS or implicit TLS), verified as a real
  connection verifies it: it alerts **30, 7 and 1 days** before the certificate expires
  (once per certificate and threshold), when it has expired, and when it is not trusted
  (unknown authority, wrong name);
- the SSH host key of SFTP servers, compared with the pinned one: a different key alerts
  once, since the transfers already refuse it.

An endpoint that cannot be reached is logged, not alerted: its polls and deliveries
already fail. The alerts use the envelope of `contracts/alerts` (`type: libredi.alert`,
`version`, a stable `id`, `kind`, `environment`, `since`, `summary`) with an endpoint as
subject (`endpointId`, `notAfter`, `daysLeft`, `hostKeyFingerprint`, a `link` to the
endpoint in the console) and the kinds
`certificate-expiring`, `certificate-expired`, `certificate-untrusted` and
`host-key-changed`; they are written as error log lines until
the alerts of the platform take endpoint incidents. `libredi_connector_certificate_days_left`
gives the days left per endpoint and environment.

**Pinning an SFTP host key.** An SSH server has host keys of several types (a stock OpenSSH
server has Ed25519, ECDSA and RSA ones) and presents the one of the first type the client asks
for. The transfers and this check ask for the pinned key's type, so they see the key you pinned:

- with `hostKeyFingerprint`, write the key's type after the fingerprint, as `ssh-keygen -l`
  prints it: `"SHA256:... (ED25519)"` (`ED25519`, `ECDSA` or `RSA`; the whole line,
  `256 SHA256:... comment (ED25519)`, is read too). Get the fingerprint from the partner, or
  read it with `ssh-keyscan -t ed25519 <host> | ssh-keygen -lf -` and confirm it with them;
- with `knownHostsFile`, the types of the file's lines for the host and port are asked for;
- `hostKeyAlgorithms` (for example `["ssh-ed25519"]`), when set, is asked for instead. An RSA
  key is asked for signed with SHA-2 (`rsa-sha2-512`, `rsa-sha2-256`): a server that only signs
  with SHA-1 needs `"hostKeyAlgorithms": ["ssh-rsa"]`.

A fingerprint without its type gets Go's order, ECDSA first: an Ed25519 fingerprint then refuses
a server that also has an ECDSA key (`host key mismatch for ...: got SHA256:... (ECDSA)`). Add
the type and restart. A key the pin refuses, by fingerprint or by `knownHostsFile` (a host the
file does not have included), and a server that no longer has a key of the pinned type, stop the
endpoint's poller and fail its deliveries for good, until the configuration is fixed and the
service restarted; this check then reads the key the server presents and alerts it.

## Observability

The connectors follow the conventions of the TypeScript services (`docs/observability.md`):

- **Logs**: one JSON object per line, `time`, `level`, `msg` and `service` first, then
  `traceId`, `spanId`, `messageId` and `correlationId` for the work of a job (read from its
  envelope) or of a received file (a new trace). `LOG_LEVEL` is `debug`, `info` (default),
  `warn` or `error`. An error is logged by its kind only (`errorName`, `errorCode`); its
  text, which can quote a partner's file or answer, is written at the debug level only.
- **Traces**: a job continues the trace of its `traceparent`; the `transport.result` it
  sends carries a span of the same trace; a received file starts a trace, sent to the
  intake as a `traceparent` header.
- **Metrics**: set `METRICS_PORT` and `GET /metrics` answers there, in the Prometheus text
  format, on a port of its own.

| Metric | Type | Labels |
| --- | --- | --- |
| `libredi_jobs_total` | counter | `queue`, `type`, `outcome` (`succeeded`, `retried`, `dead_lettered`) |
| `libredi_job_duration_seconds` | histogram | `queue`, `type` |
| `libredi_job_wait_seconds` | histogram | `queue`, `type` |
| `libredi_queue_depth` | gauge | `queue` (read every 15 s) |
| `libredi_queue_oldest_message_age_seconds` | gauge | `queue` |
| `libredi_connector_files_received_total` | counter | `endpoint` |
| `libredi_connector_files_delivered_total` | counter | `endpoint` |
| `libredi_connector_poll_errors_total` | counter | `endpoint` |
| `libredi_sftp_gateway_swept_total` | counter | `outcome` (`recorded`, `rejected`, `failed`) |
| `process_uptime_seconds`, `process_resident_memory_bytes`, `go_goroutines`, `go_heap_inuse_bytes` | gauge | |

`endpoint` is the name from the configuration, never a value a partner sends; a job type
that does not match the envelope's pattern is counted as `unknown`. Each metric keeps at
most 1000 label sets and counts the others in `libredi_metric_series_dropped_total`.

## Testing an endpoint

The console's "test the connection" button goes through the api, which calls the
connectors' `POST /v1/endpoints/test` ([contract](../contracts/openapi/connectors.yaml)) on
the internal network, with the deployment's shared service secret as a bearer token: set
`CONNECTORS_API_SECRET`, or `CONNECTORS_API_SECRET_FILE` for a mounted secret, in both
services. Without it, the route refuses every call.

The request is the endpoint's kind and settings, secrets by reference, plus `write` to
also check the right to write, and `endpointId` (the api's id) when a secret is `stored`.
The connectors run the steps a transfer would, and stop at the first failure: `dns`, `tcp`,
then `tls` (certificate trusted, its expiry and days left) or `ssh-host-key` (the
fingerprint presented, against the pinned one),
`authentication`, `list` (the number of files, never their names), and `write` (a
`.libredi-test-*` file created then removed). Each step has its duration and, when it
fails, a code and a generic message; the whole test takes at most 10 seconds. Webhook
endpoints are only checked up to TLS: a test request would reach the ERP as a delivery.
The SFTP gateway's folders and AS2 cannot be tested from the connectors.

The request comes from the api, but the connectors do not trust the paths in it: every
file it names (a secret by `file`, a `caFile`, a `knownHostsFile`) and the folder of a
`local-folder` test must lie under one of `connectionTest.allowedDirs`, once the symbolic
links are resolved (`/run/secrets` only, without the setting). Anything else is refused
with a 400 that is the same whether the path exists or not, so that a request can neither
read a file elsewhere on the host nor learn that it exists. A link inside an allowed
folder that points outside is refused too, and so is a path with ".." anywhere in it.

A secret by environment variable (`{"env": "NAME"}`) is read only if an endpoint of the
loaded configuration already uses that variable, so that testing an existing endpoint
needs no setting, or if it starts with one of `connectionTest.allowedEnvPrefixes` (none by
default), to test an endpoint before it is configured, for example `["LIBREDI_ENDPOINT_"]`.
The variables of the service itself are always refused, whatever the lists say:
`LIBREDI_DATABASE_URL`, `DATABASE_URL`, `PG*` and `CONNECTORS_API_SECRET*`. Without this, a
request could send the database URL or the service secret, as a password, to a server it
names. A refused variable is never read; the 400 is the same whether it is set or not, and
no value is ever logged.

A stored secret (`{"stored": "password"}`) lets the console test an endpoint without ever
seeing its password, but a request must not be able to send it elsewhere. It is opened only if
the request has an `endpointId` and the connectors' configuration has an endpoint with that `id`,
and only if the request reaches that endpoint the way the configuration does: the same kind,
host (ASCII, case and a final dot aside) and port, the same user, the same TLS mode and CA file,
and for SFTP the same pinned host key settings (for a webhook, the same scheme too), so that a
request cannot turn TLS off or pin another key. Anything else is a 400 with the same generic
text, so a caller cannot send a stored password to a server of its choice, nor learn which
endpoints and fields exist. A secret that is not stored for that field, or does not open, is the
step `authentication` failing with `SECRET_UNAVAILABLE`. Without `LIBREDI_MASTER_KEYS` and
`database`, every request with a stored secret is refused.

## Stopping

On `SIGTERM` the service stops polling, lets running jobs finish for 8 seconds, gives the
others back to the queue for another replica, then stops its HTTP server: within the
20 seconds `compose.yaml` allows.

## Not there yet

- S3 archives: the Go side reads and writes the filesystem layout only.
