# Retention policy

How long the archive keeps the files of each environment, by kind of document. The format is
described by [`retention.schema.json`](retention.schema.json) (JSON Schema 2020-12), with an
[example](examples/retention.json). The code that applies it is in
[`packages/archive`](../../packages/archive/README.md#retention).

```json
{
  "schemaVersion": 1,
  "environments": {
    "production": { "default": "P6Y", "documents": { "invoice": "P10Y" } },
    "test": { "default": "P30D" }
  }
}
```

| Key | Content |
| --- | --- |
| `environments` | One entry per environment, by name (`production`, `test`...) |
| `default` | The retention of a file whose document type is not listed, or that has none (an acknowledgement, a file that could not be read) |
| `documents` | The retention by canonical document type: `order`, `orderResponse`, `despatchAdvice`, `invoice` |

A duration is an ISO 8601 duration in whole years, months or days (`P10Y`, `P18M`, `P90D`),
counted on the calendar in UTC from the moment the file was archived.

## Rules

- **A file goes only when no record needs it.** The archive stores identical bytes once, so one
  file can be the raw file of several messages. It is removed only when every message that refers
  to it is past its retention and none is on legal hold.
- **What a policy does not say takes the defaults.** Production: 10 years for invoices, the period
  for which French law asks a company to keep its accounting records and their supporting
  documents (Code de commerce, article L123-22), and 6 years for other documents, the period
  during which the tax administration may ask for them (Livre des procédures fiscales, article
  L102 B). Test: 90 days. These are defaults, not legal advice: check them with whoever is in
  charge of your legal obligations, and for other countries.
- **A file that no record ever referred to** (refused by the intake, left by a job that did not end)
  has no environment and no type: once retention is applied, the worker removes it over 30 days after
  it was last stored, and not while a delivery names it, nor when the database may have forgotten what
  referred to it ([operations](../../docs/operations.md#retention)).
- **Shorter than the defaults is allowed, with a warning** in the plan, so that a person decides.
- **An environment with no policy keeps everything**, and the plan says so.
- **Dry run first.** The worker sweeps each environment every hour and only reports what is past
  its retention until `LIBREDI_RETENTION_APPLY=on`
  ([operations](../../docs/operations.md#retention)).
- **What goes is the message.** A record is a message: its retention counts from when it was
  received, by the type of its messages (`ORDERS` and `850` are `order`, `ORDRSP` and `855`
  `orderResponse`, `DESADV` and `856` `despatchAdvice`, `INVOIC` and `810` `invoice`), the longest
  when it has several. A message past its retention goes from the database with its history, and
  its files go when no other message refers to them. A message on legal hold
  (`api.messages.legal_hold`) stays, and so does one still in progress; a failed or delivered one
  goes 30 days after its retention. The audit log stays.
- **A floor in the database**, which only its owner sets (`api.retention_floors`): a retention
  under it is refused, whatever the policy says. Without one, 6 years in a production environment,
  a day elsewhere.
