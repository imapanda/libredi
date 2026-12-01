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
the file: each is `{"env": "NAME"}` or `{"file": "/run/secrets/name"}`.

| Key | Meaning |
| --- | --- |
| `replicaId` | Name of this replica in leases; the host name when absent, which is right in almost every deployment. Each replica needs its own: a value copied to every replica would let two of them hold the same lease and take the same file |
| `database` | PostgreSQL with pgmq: leases shared by the replicas, and the `transport.deliver` queue. Without it, leases hold in one process only: run a single replica |
| `archiveDir` | The shared archive volume, with the layout of `@libredi/archive` |
| `intake` | `url`, `token` (an operator API token) and `environment` of the api, whose `POST /messages/archived` records received files. Required when an endpoint polls |
| `sftpGateway` | The hook SFTPGo's upload action calls, served at `/hooks/sftpgo/upload`: `username` and `password` (a secret reference) of the action's HTTP basic credentials, and `partners`, the partner id of each SFTPGo user. Needs `intake` ([SFTP gateway](sftp-gateway.md)) |
| `deliver` | Takes `transport.deliver` jobs from `queue` (`connectors_deliver` by default) with `concurrency` workers. Needs `database`. The queues (`connectors_deliver`, its `_dlq`, and `worker_events` for the results) are created by the database migrations; the service checks they exist at start-up and stops with their names if not |
| `endpoints` | The endpoints, below |

## Endpoints

Each endpoint has a `name` (the one jobs use), a `kind`, the section of that kind, and
optionally a `partner` id passed to the intake.

| Kind | Brings files in with `poll` | Sends files out |
| --- | --- | --- |
| `sftp`, `ftp` | `poll`: `interval`, `dir`, `pattern`, `moveTo` | with `push`: `dir` |
| `folder` | `poll`: `interval` (the folder's own `pattern`, pickup mode, done and error folders) | when it has no `poll` |
| `imap` | `poll`: `interval` (allowed senders, mailboxes) | no |
| `smtp` | no | to `to`, with `subject` |
| `webhook` | no (inbound webhooks go through the api) | signed POST |

Durations are strings such as `"30s"` or `"2m"`.

## Files in

Every source runs under a lease named after it, so among N replicas one polls it at a
time. A received file is stored in the shared archive, then recorded by the api's intake
by reference, `POST /messages/archived`: only the SHA-256, the size, the endpoint, the
remote name and the time travel, never the bytes again (ADR 10, section 4), and the api
checks that the archive holds the object with that size. The idempotency key is
`connectors:<endpoint>:<sha256>`: a file received twice (a poll that crashed before
removing it) gives one message. Only then is the remote file removed or moved, the
drop-folder file moved to `done/`, or the mail flagged.

## Files out

The api or the worker enqueues a `transport.deliver` job
([schema](../contracts/jobs/transport-deliver.schema.json)) on `connectors_deliver`, with
the endpoint, the file name and the archive reference. The consumer
(`services/connectors/internal/jobs`: leases, fencing, retries, dead-lettering) sends the
file and completes the job; a transport failure is retried with backoff, then
dead-lettered to `connectors_deliver_dlq`. A job for
an unknown endpoint, of another type or version, or with an invalid payload is
dead-lettered at once. Retries do not duplicate: the SFTP and FTP pushes and the drop
folder find the same bytes already there; webhooks carry the message id as
`Idempotency-Key`; mails carry a Message-ID derived from it.

## Results

When a delivery job ends, delivered or given up on, the service sends a
`transport.result` job ([schema](../contracts/jobs/transport-result.schema.json)) to the
worker's `worker_events` queue, **in the same transaction** as the end of the delivery job
(the fenced delete of pgmq): a result is never lost and never sent twice, and a replica
that lost the job's lease sends none. The envelope names the message; the payload carries
the `deliveryId` (the id of the `transport.deliver` job in its queue), the file delivered
(`archiveSha256`), the outcome (`delivered` or `failed`), the time and the attempt. A
failure has a code (`UNKNOWN_ENDPOINT`, `INVALID_JOB`, `FILE_UNAVAILABLE`, `CONFLICT`,
`REJECTED`, `UNREACHABLE`, `WORKER_STOPPED`) and a generic text: no data from the file or
the partner's answer, which stays in the debug logs. A job given back for a retry has no
result yet.

## Stopping

On `SIGTERM` the service stops polling, lets running jobs finish for 8 seconds, gives the
others back to the queue for another replica, then stops its HTTP server: within the
20 seconds `compose.yaml` allows.

## Not there yet

- Compose does not mount a configuration, the archive volume or the database URL into
  the `connectors` service yet: that comes with the archive and intake of the api.
- S3 archives: the Go side reads and writes the filesystem layout only.
- The `timeout` fields of the transport sections are integer nanoseconds, unlike the
  top-level durations.
