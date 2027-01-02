# Draft: counting what an installation processes

- Status: **draft for the founder**, no number, nothing decided
- Date: 2027-01-02
- Issue: #177 (epic #174, milestone M10)

> A proposal: no code, no migration. No hosted offer exists. What is counted here describes an
> installation to whoever runs it, and Libredi sends these figures nowhere.

## The question

The issue asks for the messages per tenant and environment, in a report. Most of it is there:
`GET /usage`, and the *Usage* page of the console, count per day (UTC), environment and direction.
With [#761](https://github.com/imapanda/libredi/pull/761), open today, they read the messages in the
database, and no longer a counter in memory that a restart empties.

Three things are missing before anyone could base a price, or a comparison of two months, on it.

| Missing | Why it matters |
| --- | --- |
| **The unit** | `received` counts files. A file of 10,000 orders counts 1, like a file of one order |
| **Figures that stay** | The report is computed from the messages that are left. [Retention](../operations.md#retention), once an operator applies it, removes those of `test` after 90 days by default, after 30 in the [example](../../contracts/retention/README.md): the same question gives a smaller answer later |
| **The tenant** | Nothing says whose an installation or an environment is ([#175](https://github.com/imapanda/libredi/issues/175)) |

## What to count

**Recommendation: the documents read**, and the files and bytes beside them.

A document is an EDIFACT message (`UNH` to `UNT`) or one document of an ERP file: an order, a
despatch advice, an invoice. `api.documents` has a row for each already, with its type, so nothing
has to be written that is not written today. It is the unit of the work (each one is read, mapped
and written), and the one that a customer can check against its own ERP.

| Unit | For | Against |
| --- | --- | --- |
| **Document** | Follows the work, and what the customer knows | A document of 5,000 lines counts as one of 5 |
| File | Counted today | Depends on how a partner groups its documents, which the customer does not choose |
| Byte | Follows the storage | Nobody can foresee it, and XML is heavier than EDIFACT for the same order |

What counts, and when:

| Case | Counted |
| --- | --- |
| A file that is read | Its documents, on the day the file was received, whatever becomes of them afterwards: a later failure or success changes no past day |
| A file that cannot be read, or fails its validation | No document: none was recorded. It stays in `failed` |
| The same file, or the same interchange, sent again | Nothing: a duplicate is not processed |
| A replay | Nothing: it repairs a message that was counted |
| Acknowledgements (CONTRL), in or out | Nothing: they have no document, and no business content |
| The `test` environment, and the [probe](../monitoring.md#the-synthetic-probe) that runs there | Counted apart, as every row has its environment |

One of these is a choice and not a fact: a file that is read, then fails for good, is counted. So a
file refused because it names another party, then sent again corrected, counts twice. The
alternative is to count what was delivered. It sounds fairer, but a message may be delivered weeks
later by a replay, and a day that was closed would have to change.

## Figures that stay

**Recommendation: close each day, once, in a table of its own.**

`api.usage_days`, a row for each day, environment, direction and type of document (none for the
files that were not read): files, duplicates, documents, bytes, and the moment it was closed. The
worker already has a sweep every hour for the retention; the same kind of sweep closes the days that
are over.

- **By day and not by month.** With a retention of 30 days, the first days of a month are gone when
  the month ends. A month is the sum of its days.
- **A day closes when none of its messages is still moving, or after 7 days**, and then says how
  many were. PostgreSQL or the workers may have been down.
- **Retention waits for it**: it removes no message of a day that is not closed. It never takes one
  that is still moving, but outside production it may be set to a single day, and would take the
  others before they are counted.
- **Written once.** The primary key makes a second replica, or a sweep that starts again, write
  nothing. No service may update or delete a row, as for `api.audit_log`.
- **No write for each message**, and no lock that two messages share. A counter updated by every
  message would be one row that all workers wait for.
- **It stays small**: with two environments, two directions and five types, 20 rows a day, about
  7,000 a year.

`GET /usage` then reads the closed days from the table, and the last ones from the messages, as
today. Days from before the table existed are closed on the first run, but not those that retention
has already reached: they would be wrong for ever. The report says from which day it is complete.

### What it costs

Pages read (8 KiB), which do not depend on the load of the machine, on a database filled by the
seeding tool: 142,109 messages over a year, 171,849 documents, PostgreSQL 18.

| Report | One month, 15,474 files | The year |
| --- | --- | --- |
| Files, as `GET /usage` counts them | 1,291 | 6,660 |
| Documents by type | 7,010 | 9,797 |

- **Counting the documents of a year reads half as much again as counting its files.** On a month,
  PostgreSQL read the whole table of documents, the cheapest way at this size. On a large one it
  should go through the index of each message instead: not measured.
- **The report of a year is what the closed days make cheap**: about 7,000 small rows, where #761
  measured 4 seconds for a year of 2 million messages.
- Closing a day reads the messages of that day, once.

## The tenant

It follows the answer to #175, and changes nothing above.

- **An installation for each customer** (recommended there): the customer is the installation.
  Whoever runs several of them reads `GET /usage` of each. Today that takes an `admin` token, which
  can also change partners and production: it needs **a token that reads the usage and nothing
  else**.
- **Several customers on one**: the environment belongs to the tenant, and every row has its
  environment. The report is grouped by it; the table does not change.

In both, the figures leave an installation only when someone with a token asks. Nothing is sent, and
no key or licence is checked: the software is under AGPL-3.0, and whoever runs it for themselves
owes nobody a count.

## What it does not do

- **It stops nothing.** A count that is too high must never hold an order. The limits that exist
  (files and bytes a day for a partner) protect the machine, and are another subject.
- **It names no partner.** Volumes per partner show with whom a customer trades: they have no place
  in a report that someone else reads.
- **It bills nothing**: no price, no currency, no invoice.
- **It does not measure the cost**: the time of the translator is still 0 in the report. The figure
  of [ADR 10](0010-service-boundaries-and-communication.md) for 1,000 messages comes from load tests
  ([performance](../performance.md)).

## How we would know that it is right

Each is a test on PostgreSQL that fails when the rule is broken:

| What could be wrong | The test |
| --- | --- |
| A file of many documents counts as one | 1 file of 10,000 orders: 1 file, 10,000 documents |
| Something counts twice | A file sent twice, an interchange in another file, a replay, a job done again after a crash |
| A closed day changes | The retention runs, a replay is delivered: the same figures, byte for byte |
| A day is closed too early | A message still in a step: the day stays open, then closes after 7 days and says so |
| Two replicas close the same day | One row for each key |
| The table and the messages disagree | A recount by another query, on a seeded year, equals the sum of the days |
| A token sees another environment | As for `GET /usage` today |

A customer can do the recount too: `GET /messages` lists the files that were counted, as long as
retention keeps them.

## Questions for the founder

1. **The unit**: documents, with files and bytes beside them: yes or no?
2. **A file that is read, then fails for good**: counted (simple, and final), or not?
3. **Days in UTC**, as the report has them today? A file received in France on 1 February at 00:30
   counts in January. The alternative, the time zone of the customer, makes two installations harder
   to compare, and two days a year 23 or 25 hours long.
4. **When.** The documents in `GET /usage` are useful without any offer, for capacity. The closed
   days can wait for the offer: production keeps its messages for 6 years by default, so its days
   can still be closed later. Only those of `test` are lost meanwhile, once retention is applied.

## What would follow a yes

Each a pull request of its own:

1. Documents, by type, in `GET /usage`, the console and the MCP tool. No migration.
2. The table, the sweep that closes the days, and the retention that waits for it. One migration.
3. A token that reads the usage only. With the offer, not before.
