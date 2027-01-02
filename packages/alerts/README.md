# @libredi/alerts

Tells people when a message needs attention, once per incident, by email and by webhook, with
settings per environment ([#90](https://github.com/imapanda/libredi/issues/90)). A library: the
worker reads the messages and the settings, calls it on a schedule, and gives it a store and the
senders. It does no I/O of its own: email and webhooks are sent by the connectors.

## What alerts

| Kind | When | Setting |
| --- | --- | --- |
| `failed` | The message is in `failed` | `failed: true` |
| `acknowledgement-not-delivered` | The CONTRL of a message received could not be delivered to the partner, whatever the message's own state (`undeliveredAcknowledgements`) | `failed: true` |
| `stuck` | The message has stayed in `received`, `parsed`, `validated` or `mapped` for `stuckAfterMinutes` | `stuckAfterMinutes`, or `null` for never |
| `missing-acknowledgement` | The message has been `delivered` for `acknowledgementWithinMinutes` and no CONTRL or MDN moved it to `acknowledged`; the worker gives this rule outbound messages only (an inbound one goes to the ERP, which sends none), and leaves out a message whose interchange asked its partner for no CONTRL (UNB 0031 not `1`: `acknowledgementRequest` of the flow's envelope), as the database recorded it when it was sent (#653), or else as the file it sent says (#572) | `acknowledgementWithinMinutes`, or `null` for never |

The connectors also report problems of an **endpoint**, which has no message and no state (#329):
they build the incident with `endpointIncident(kind, endpoint)` and hand it to `sendAlerts`.

| Kind | When |
| --- | --- |
| `certificate-expiring` | The endpoint's certificate expires in 30, 7 or 1 days (`daysLeft`, `notAfter`) |
| `certificate-expired` | It has expired (`notAfter`) |
| `certificate-untrusted` | It is not trusted: unknown authority, wrong name, revoked |
| `host-key-changed` | The SFTP server presented another host key than the one pinned (`hostKeyFingerprint`) |

The event (`contracts/alerts/alert-event.schema.json`) has the same envelope for both (`type`,
`version`, `id`, `kind`, `environment`, `since`, `link`, `summary`), and a message (`messageId`,
`state`, `reference`, `partner`, `error`) or an endpoint (`endpointId`, `notAfter`, `daysLeft`,
`hostKeyFingerprint`) as its subject; `kind` says which. The email says what to do in each case.

Messages of another environment, and messages that are `acknowledged` or `duplicate`, never alert.
`checkSettings` says in plain language what is wrong with settings, for the api to refuse them
before they are saved: delays from 1 minute to a week, a console address without query, email
addresses that cannot add a header, webhooks over https (http only to the machine itself), without
credentials in the URL, and with a secret of at least 32 characters.

## Many at once

`tellTogether(incidents, now)` keeps one alert per incident while a kind has 10 at most. Beyond, it
makes one incident for each partner that has more than 10, one for the others when they are still
more than 10, or one for all when more than 10 partners do. It is about the oldest message, its
summary says how many they are, and its id is the same for an hour (#834). The caller records the
incidents a group told of, so that none is told again; not the stuck ones, as one that stays once
the others have moved on is an incident of its own.

## Once per incident

An **incident** is one message entering a state that alerts (or whose acknowledgement could not be
delivered), at one moment: its id is the SHA-256
of the kind, the message id and the time the message entered its state. Finding it again on the
next run is the same incident; the same message failing again after a replay is a new one.

An endpoint incident's id is the SHA-256 of the kind, the endpoint and what makes it one: the
certificate and the threshold for `certificate-expiring` (one alert at 30 days, one at 7, one at
1), the certificate for `certificate-expired`, the certificate and the day for
`certificate-untrusted`, and the key presented for `host-key-changed`. A check that runs every
hour finds the same incident and sends nothing more.

`sendAlerts(incidents, settings, { store, senders, now })` sends each incident to each channel
once. The `AlertStore` decides, so that several worker replicas finding the same incident at the
same time send it once:

- `claim(key)` is true for one caller only; `sent(key)` makes it final; `failed(key)` lets it be
  claimed again after `retryAfterMs` (default 5 minutes). A claim that is never settled, because
  the replica died while sending, can be taken again after a lease (5 minutes).
- A channel that fails does not stop the others. The report lists what failed, naming a webhook by
  its origin only, never its secret.
- The key is the incident and the channel: a channel is known by whom it reaches (the sorted
  addresses, or the webhook URL), so reordering channels or rotating a secret sends nothing again.

Nothing can promise exactly once to a mail server or a webhook: a replica that dies after sending
and before recording it sends it again after the lease. Every alert carries the incident id (the
`id` of the event: `Libredi-Event-Id` in emails, `Idempotency-Key` in webhooks), so a receiver
can drop the repeat.

`MemoryAlertStore` is the rules in memory. The worker's store is the table `worker.alert_sends`
(migration `0016`, `PgAlertStore` of the worker, #420): one row per incident and channel, claimed
with `INSERT ... ON CONFLICT DO UPDATE ... WHERE` in a savepoint of the sweep's transaction, so
that the claim, the job that carries the alert and its `sent` commit together.

## How alerts leave

This package makes no network call. Only the `connectors` service reaches the Internet
([ADR 10](../../docs/adr/0010-service-boundaries-and-communication.md)), so both senders of
`sendAlerts` are ports the worker gives:

- `webhook(channel, event)`: the worker sends a job to the connectors, which post the event
  (JSON, as [`contracts/alerts/alert-event.schema.json`](../../contracts/alerts/alert-event.schema.json)
  describes it, [example](../../contracts/alerts/examples/alert-event.json)) with the signed
  webhook of the connectors: `Libredi-Timestamp`, `Libredi-Signature: sha256=<hex>` (HMAC-SHA256 of
  `timestamp.body` with the channel's secret) and `Idempotency-Key`, which is the event id, so a
  receiver drops a repeat;
- `mail.send(message)`: the same, to the SMTP sender of the connectors.

A sender resolves once the job is sent, and throws if it could not be: the alert is then tried
again. The job is `transport.deliver` of [`contracts/jobs`](../../contracts/jobs) (#311): the worker
archives the event (webhook) or the email text, and the job names the archived file and the
outbound endpoint of the connectors that the channel stands for. How a channel names that endpoint
is [#315](https://github.com/imapanda/libredi/issues/315).

## Email

`alertEmail(event, to)` writes a plain-text email: the subject is `[Libredi]` and the summary, the
text gives the facts and the link to the message in the console. What a partner sent (a
reference, a name, an error) is cut to one line and to a length before it reaches the subject, so
it cannot add a header; nothing is HTML. The `MailTransport` interface sends it; the worker's will
speak SMTP.

## Open questions

- Settings are per environment. A partner that is asked for a CONTRL and never sends one would
  need `acknowledgementWithinMinutes` per partner or per flow; a partner that is not asked raises
  nothing (#572).
- A digest (one email for many incidents at once) would help on a bad day; today each incident is
  one email.
- Where the settings live: the worker reads them from `alerts/alerts.json` of the configuration
  folder (#420, [operations](../../docs/operations.md#alerts)); a table of the api, edited in the
  console's alert screen, is [#135](https://github.com/imapanda/libredi/issues/135). The SMTP and
  webhook credentials are those of the connectors' endpoints.
