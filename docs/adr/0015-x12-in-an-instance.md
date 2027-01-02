# 15. X12 files in an instance

- Status: proposed
- Date: 2027-01-02
- Decided by: nobody yet. This is a design for the founder, for
  [#179](https://github.com/imapanda/libredi/issues/179). Nothing of it is built.

## Context

[`@libredi/x12`](../../packages/x12/README.md) reads, checks, maps and acknowledges ANSI X12 files
against a schema the user writes ([ADR 7](0007-standards-licensing.md)), and `libredi x12` does it
from the command line ([X12 with your own schemas](../x12.md)). An instance cannot: no service uses
the package.

Some of the way is there already. `api.flows` has a `syntax` that is `edifact` or `x12`, the partner
identifiers have a scheme `x12`, and the mapping format has the syntax `x12`. The worker refuses a
flow that is not EDIFACT (`FLOW_NOT_CONFIGURED`), so none of this does anything yet.

What the pipeline assumes of a partner's file is in one place, the handlers of the worker: who sent
each interchange (UNB), how interchanges are told apart, the structure of the messages, the trees
that go to the mappings, the CONTRL, and how an outbound interchange is numbered and written.
Everything after the mapping (the ERP files, the deliveries, the alerts, the replays, the retention)
works on documents and files, whatever they came from. One name does not fit: the trees of the
messages that the console shows are recorded as `edifact` (`api.documents.edifact_sha256`).

## Proposed decision

### 1. One port for the syntax of the partner, two adapters

The handlers call a port, `PartnerSyntax`, and no engine: survey a file, name the sender of each
interchange, validate, give the keys of the interchanges, read the documents, acknowledge, write.
Today's code becomes the EDIFACT adapter, in a pull request that changes no behaviour and whose
tests are those of today. The X12 adapter comes after.

*Alternative*: an `if (syntax === "x12")` at each of these places. Shorter at first, and each later
change of the pipeline has to be made twice.

### 2. The flow says what a file is

Nothing is detected. A file has the flow of the endpoint it comes through, or else the only flow of
its partner in that direction, as today, and the flow has the syntax, the type (`message_type`, the
first element of ST) and the version (`message_version`, the eighth element of GS). A file that is
something else fails with the code of today, `UNEXPECTED_MESSAGE`, and a file that is not X12 at all
with the issue of the validator.

*Alternative*: look at the first bytes (ISA or UNA/UNB). Useful for a message to the operator ("this
flow reads X12, and the file is EDIFACT"), not to choose a flow: the wrong one would map an order.

### 3. Schemas are stored like mappings, in versions

A table of schemas and one of their versions, with the statuses `draft`, `promoted` and `retired`,
in each environment. A flow refers to one version. The api checks a schema with `loadSchema` before
it stores it and gives back all its problems; a promotion copies the very version that was tested.

- A schema decides whether a partner's order is refused, as a mapping decides what is in it: it
  deserves the same history, audit and way back.
- The worker keeps the loaded schemas in memory by version, which never changes.
- **A schema is the user's, and may hold what a licence does not let them pass on.** It is in the
  backups of the instance and in its export, and nowhere else: not in logs, errors or alerts ([ADR
  14](0014-what-errors-logs-and-alerts-quote.md)), and **an assistant gets it only if an
  administrator allows it**, since giving it to a service outside is passing it on.

*Alternative*: a folder on the machine, as for the EDIFACT registries (`LIBREDI_REGISTRIES_DIR`).
Much less to build, and enough for one partner; but it has no history, the same file serves test and
production, and every replica needs its copy.

### 4. What ISA says that Libredi does not know

The codes of ISA come from the standard, so they are settings of the flow, filled in from the
partner's guide. In `settings.envelope`, for a flow of syntax `x12`:

| Setting | For |
| --- | --- |
| `sender`, `receiver` | qualifier and identifier of ISA |
| `group` | sender, receiver, agency and version of GS |
| `authorization`, `password`, `acknowledgementRequest`, `version` | the other elements of ISA |
| `usage.test`, `usage.production` | which code of the fifteenth element means what |
| `delimiters`, `lineBreak`, `encoding` | the form of the file |

**A test file never reaches the ERP of production.** With `usage` filled in, a file whose code is
the one of the other environment fails, as an EDIFACT interchange marked as a test will with
[#863](https://github.com/imapanda/libredi/pull/863) (`TEST_IN_PRODUCTION`). Without it, an inbound
flow cannot be enabled in production: Libredi would not know which files are tests.

### 5. Numbers

- **ISA** takes the counter `interchange` of `api.reference_counters`, **GS** a new kind, `group`.
  Both are whole numbers of 9 digits at most, without a prefix, which the api checks when the
  partner is configured.
- **ST** counts from `0001` in its group and needs no counter.
- An answer needs one number for the interchange and one for each group, which can be thousands:
  `api.allocate_references(environment, partner, kind, count)` gives them in one statement.
  `acknowledgeInterchange` takes them as they are.
- As for EDIFACT, the file is written once with provisional numbers and checked before a number is
  taken, and the numbers go back if the transaction does.

### 6. The same interchange twice

`api.interchanges` holds the sender, the receiver, their qualifiers and the number of ISA, which
fit. Its unique index has no syntax, so an EDIFACT and an X12 interchange of one partner with the
same number would be taken for one. The index gets the syntax, built beside the old one, without a
lock, before the old one goes.

### 7. Acknowledgements

- **Ours**: `acknowledgement` of a flow takes a third value, `x12`, which needs a schema with an
  `acknowledgement`. Rejected files are answered too, as with CONTRL, and a transaction set that the
  schema does not describe is rejected (`notChecked: "reject"`).
- **Theirs**: Libredi cannot know which element of an answer says what. A mapping can: from the
  acknowledgement, described in the user's schema, to a small canonical document (the numbers of the
  group and of the transaction sets, accepted or not, why). The worker then moves the messages as it
  does for a CONTRL. This comes last, and until then a message stays "delivered".

### 8. Limits

The ones of the engine hold for a worker: 256 KiB for a segment, 500,000 segments and values for a
document, and 100,000 groups and transaction sets for a file that is answered. The limit on the
files in hand at the same time is the one of EDIFACT, by bytes. How long the largest file keeps the
worker busy, with a schema, has not been measured: it has to be before the limit of 50 MiB is kept
for X12.

## Order of the work

Each line is a pull request that can ship alone.

1. The port and the EDIFACT adapter, no change of behaviour.
2. Schemas in the api, with versions and promotion; `libredi flow import` takes them.
3. Inbound: the X12 adapter, the settings, the usage code, the syntax in the key of the interchanges
   and in the trees that the console shows.
4. Our acknowledgements, and the counters.
5. Outbound.
6. The console: schemas, the envelope of a flow, an X12 file and its segments.
7. Their acknowledgements.

1 to 4 are enough for a partner that sends orders in X12.

## Consequences

- EDIFACT users see nothing but a refactoring, which is the risk of step 1: the pipeline is what the
  pilot runs on. It should not land between a release candidate and its release.
- Libredi still ships no X12 content. An installation without a schema cannot run an X12 flow, and
  the console has to say so plainly, since most tools come with the definitions.
- Support has to ask for a schema in private, and never in an issue.

## Questions for the founder

1. **When?** Recommended: after 1.0, and not before a partner asks for it. Nothing in the documents
   of the pilot speaks of X12.
2. **Schemas in the database (3), or a folder first?** Recommended: the database. The folder would
   be thrown away.
3. **Is the layout of the acknowledgement the user's to write?** It is today, because the segments
   of a 997 are content of the standard. Alternative: buy the licence that lets Libredi ship it, or
   ask a lawyer whether a hand-written one is allowed. Without it, every user writes the same page.
4. **Do assistants see schemas?** Recommended: not by default.
