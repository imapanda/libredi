# @libredi/alerts

Tells people when a message needs attention, once per incident, by email and by webhook, with
settings per environment ([#90](https://github.com/imapanda/libredi/issues/90)). A library: the
worker reads the messages and the settings, calls it on a schedule, and gives it a store and an
SMTP transport. It does no I/O of its own except posting webhooks.

## What alerts

| Kind | When | Setting |
| --- | --- | --- |
| `failed` | The message is in `failed` | `failed: true` |
| `stuck` | The message has stayed in `received`, `parsed`, `validated` or `mapped` for `stuckAfterMinutes` | `stuckAfterMinutes`, or `null` for never |
| `missing-acknowledgement` | The message has been `delivered` for `acknowledgementWithinMinutes` and no CONTRL or MDN moved it to `acknowledged` | `acknowledgementWithinMinutes`, or `null` for never |

Messages of another environment, and messages that are `acknowledged` or `duplicate`, never alert.
`checkSettings` says in plain language what is wrong with settings, for the api to refuse them
before they are saved: delays from 1 minute to a week, a console address without query, email
addresses that cannot add a header, webhooks over https (http only to the machine itself), without
credentials in the URL, and with a secret of at least 32 characters.

## Once per incident

An **incident** is one message entering a state that alerts, at one moment: its id is the SHA-256
of the kind, the message id and the time the message entered its state. Finding it again on the
next run is the same incident; the same message failing again after a replay is a new one.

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
`id` of the event, `Libredi-Event-Id` in emails and webhooks), so a receiver can drop the repeat.

`MemoryAlertStore` is the rules in memory. The worker's store will be a table of PostgreSQL (one
row per incident and channel, claimed with `INSERT ... ON CONFLICT DO NOTHING` and
`FOR UPDATE SKIP LOCKED`), with the data model of [#77](https://github.com/imapanda/libredi/issues/77).

## Webhooks

A `POST` of the event as JSON, as
[`contracts/alerts/alert-event.schema.json`](../../contracts/alerts/alert-event.schema.json)
describes it ([example](../../contracts/alerts/examples/alert-event.json)), with:

| Header | Value |
| --- | --- |
| `Libredi-Event-Id` | The incident id |
| `Libredi-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>" with the channel's secret>` |

A receiver recomputes the HMAC over the raw body and refuses a request whose `t` is more than five
minutes away, so a recorded request cannot be replayed later (`verifySignature` does both). Only a
2xx answer counts: anything else, a redirect (never followed), a timeout (10 s) or a network
failure is a `DeliveryError`, and the alert is tried again.

## Email

`alertEmail(event, to)` writes a plain-text email: the subject is `[Libredi]` and the summary, the
text gives the facts and the link to the message in the console. What a partner sent (a
reference, a name, an error) is cut to one line and to a length before it reaches the subject, so
it cannot add a header; nothing is HTML. The `MailTransport` interface sends it; the worker's will
speak SMTP.

## Open questions

- Settings are per environment. Partners that never acknowledge would need
  `acknowledgementWithinMinutes` per partner or per flow.
- A digest (one email for many incidents at once) would help on a bad day; today each incident is
  one email.
- Where the settings live (a table of the api, edited in the console's alert screen,
  [#135](https://github.com/imapanda/libredi/issues/135)) and how the worker gets the SMTP
  credentials (encrypted secrets, [#147](https://github.com/imapanda/libredi/issues/147)).
