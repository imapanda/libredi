# 14. What errors, logs and alerts quote of a partner's document

- Status: accepted
- Date: 2026-12-11
- Decided by: delegated by the founder on 2026-12-04 ("fais au mieux" on the items of the threat
  model), for [#400](https://github.com/imapanda/libredi/issues/400)

## Context

A partner's document holds business data: prices, quantities, GLNs, names, addresses. The errors
of the engine quote it to be useful: the validator's `found` and `expected`
([validation errors](../validation-errors.md)), a mapping that fails on a value, a CSV cell that
is not a number. Those errors travel: into the message store and the console, into the dead-letter
row of a job, into log lines, into the alerts sent by email or webhook.

[#277](https://github.com/imapanda/libredi/issues/277) already kept the text of an error out of
the logs of the services built on `@libredi/service-kit`, and the Go connectors do the same. The
threat model (#244) found the places that did not: the worker logged the text of a failed job at
`info`, the translator and the api the text of an unexpected error at `error`, and an alert sent
the text of the error to every mailbox and webhook of the environment. Nothing said how long logs
are kept, or whether they are customer data.

## Decision

Where the text of a document may appear:

| Place | May quote | Never |
| --- | --- | --- |
| Log lines from `info` up, spans, metrics | The name, code and position of an error (segment number, tag, element and component index), ids, states, counts, sizes, hashes | A value of the document, the text of an error |
| Debug log lines (`LOG_LEVEL=debug`) | The text and the stack of an error too | Secrets |
| Message store (`api.messages.error`, transitions), console, api and MCP views of a message | The error in plain language, with the values it needs (`found` and `expected` cut after 32 characters) | Secrets |
| Dead-letter rows (`*_dlq`) | The name and the text of the error, cut after 2,000 characters | Secrets |
| Alerts (email, webhook) | Kind, environment, message id and state, the partner's name, the message's reference, the error code, a link to the console | The text of the error: a fixed sentence points to the console |

- **Logs are customer data**, at every level: even without values, a line names partners,
  references and what happened to their messages. They are kept as the messages are, and no longer.
  Compose rotates the logs of every container by size (at most 5 files of 20 MB); a log collector,
  if the installation has one, keeps them no longer than the messages. Debug is turned on to find a
  bug, and off once found. Logs are not in the backups.
- **The message store and the dead-letter queues are customer data in the database**: protected,
  backed up and deleted with it, under the retention of the messages.
- **An alert leaves Libredi**, to mailboxes and systems we do not control: it says which message
  failed and how to reach it, and the console, behind its sign-in, says why.
- A **message reference** (the interchange or document number) may be quoted in alerts and in the
  console: it is how operators and partners name a message. It is an identifier, not content.
- Under the hosted offer, all of the above is the customer's data, processed on its behalf.

## How it is enforced

- `errorFields(error)` (`@libredi/service-kit`) gives the fields a line may carry; the text goes
  through `errorDetails(error)` at debug only. The worker's job outcomes (`@libredi/queue` carries
  `errorName` and `errorCode` apart from the text), its consumer, the translator's failures and the
  api's error handler follow it; the worker's log writer drops lines under `LOG_LEVEL`.
- `@libredi/alerts` replaces the text of an error by a fixed sentence.
- Tests put a price and a GLN in an error and fail if one reaches a line from `info` up, an alert
  event or its email: `services/worker/src/runtime/log.test.ts`,
  `services/translator/src/mappings.test.ts`, `services/api/src/problem.test.ts`,
  `packages/alerts/src/event.test.ts`, `packages/queue/src/queue.test.ts`, and those of #277 in
  `packages/service-kit` and the connectors. `packages/contracts/src/compose.test.ts` checks that
  every container rotates its logs.

## Consequences

- An operator reads the detail of an error in the console, not in the logs or the alert.
- Finding a bug in production may need `LOG_LEVEL=debug` (`LIBREDI_LOG_LEVEL` in `.env`) for a
  while; those lines are kept as customer data, and the level goes back to `info` after.
- New code that logs an error uses `errorFields`, never the error itself; a reviewer checks it.
- The retention of the messages and of the archive runs as the scheduled job `retention.sweep` of
  the worker, every hour (#241, since #496). It only reports what is past its retention until
  `LIBREDI_RETENTION_APPLY=on`. The dead-letter rows are not part of it: they stay until a person
  sends them again or removes them ([operations](../operations.md#what-is-kept-and-for-how-long)).
- The worker writes no line under `LOG_LEVEL` any more: its `debug` line for each job done is
  written only with `LOG_LEVEL=debug` (a note for the release).
