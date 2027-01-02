# worker

Moves messages through their lifecycle ([architecture](../../docs/architecture.md),
[#85](https://github.com/imapanda/libredi/issues/85)). Today the service starts, answers its health
check and stops cleanly; with a database (below) it runs the pipeline of `src/pipeline`.

## Running it

| Variable | Default | Meaning |
| --- | --- | --- |
| `LIBREDI_DATABASE_URL` | none | PostgreSQL with the schema of [`packages/db`](../../packages/db/README.md), as a login role member of `libredi_worker`. Without it the worker takes no job (its queues are in PostgreSQL) and says so; it only answers its health check |
| `LIBREDI_TRANSLATOR_URL` | none | The translator service (#254). Without it, mappings run one at a time in a process that the worker starts, with the same limits (`ProcessTranslator`), and a warning |
| `LIBREDI_ARCHIVE_DIR` | `/var/lib/libredi/archive` | The archive folder shared with the api and the connectors (the layout of #229 and of the Go connectors) |
| `LIBREDI_REGISTRIES_DIR` | none | The registries (JSON) of the EDIFACT directories the flows read and write |
| `LIBREDI_WORKER_CONCURRENCY` | 4 | Jobs of the pipeline handled at the same time (ADR 12): as many consumers of `messages`, each with its own connection. A replica holds this + 8 PostgreSQL connections ([operations](../../docs/operations.md#connections)) |
| `LIBREDI_WORKER_BATCH` | 1 | Jobs each consumer reads at once; more than one leases jobs that wait behind the one in hand |
| `LIBREDI_ALERTS_FILE` | `/etc/libredi/alerts/alerts.json` | Who is told of a failed, stuck or unacknowledged message, per environment ([`alerts.example.json`](alerts.example.json), [operations](../../docs/operations.md#alerts)). Without it nobody is, and the worker says so; a file it cannot use stops it at start |
| `LIBREDI_RETENTION_FILE` | `/etc/libredi/retention/retention.json` | The [retention policy](../../contracts/retention/README.md) of each environment. Without it, Libredi's defaults (production: 6 years, 10 for invoices; test: 90 days); a file that is not a valid policy stops the worker at start |
| `LIBREDI_RETENTION_APPLY` | `off` | `on`: remove every hour what is past its retention; `off`: only report it ([operations](../../docs/operations.md#retention)) |
| `LIBREDI_WORKER_SCHEDULER_SECONDS` | 30 | How often each replica looks for the due jobs of `worker.schedules` |

With a database, it consumes `messages` (the pipeline, with `LIBREDI_WORKER_CONCURRENCY`
consumers), `worker_events` (results of deliveries, one consumer) and `worker_schedules` (the
scheduled jobs: the alert sweep of each environment every minute, #420, and the retention sweep
every hour, #456), each consumer on its own connection, the heartbeats of the leases and the
scheduler on a shared pool of two (#557), with the
stores of `packages/db` (#318), whose functions are all the worker may call. On SIGTERM each
consumer finishes the job in hand and hands the others back; a consumer whose database goes away
stops the process, to be restarted. The queues are created by the migration `0011_queues.sql`.

`src/runtime/runtime.test.ts` runs it on PostgreSQL (`scripts/test-database.sh`), as a login role
of `libredi_worker`: an ORDERS recorded as the api's intake records it goes to `mapped` with one
`transport.deliver` whose archived CSV is the reference flow's, then to `delivered` on the
connectors' `transport.result`, every transition recorded under the worker's login role; a message
left `received` for two hours is alerted through the scheduler, the sweep and a `transport.deliver`
to the alert's endpoint; a new mapping version runs at the next message without a restart;
production refuses a draft; and the worker stops cleanly. `src/runtime/alerts.test.ts` checks the
settings file, and the sweep on PostgreSQL: each alert once per channel with three replicas sweeping
at once, sent again 5 minutes after the connectors could not deliver it, and given up after its
sixth attempt.

## Alerts and scheduled jobs (#420)

Every replica calls `worker.run_due_schedules` every `LIBREDI_WORKER_SCHEDULER_SECONDS`; each
period of a schedule sends one job to `worker_schedules`, whatever the number of replicas
(migrations `0007` and `0016`). The schedules are one `alerts.sweep` per environment, every
minute: it reads, of the messages of its environment received in the last 9 days, the ones that
wait (`api.worker_alert_messages`), finds the incidents with
[`@libredi/alerts`](../../packages/alerts/README.md) under the settings of `LIBREDI_ALERTS_FILE`,
and sends each alert once per channel as a `transport.deliver` to the endpoint the channel names,
recorded in `worker.alert_sends` in the same transaction: at most 100 incidents a sweep, one sweep
at a time per environment (an advisory lock). A `transport.result` that says an alert failed marks
it `failed`; the next sweep sends it again after 5 minutes, while the incident lasts, up to 6
attempts. Each replica also removes, every hour, the temporary files that interrupted writes left
in the archive's `tmp/`.

## Retention (#456)

`retention.sweep`, one per environment every hour on its own queue `worker_retention` (migration
`0021`), applies the policy of `LIBREDI_RETENTION_FILE` (`src/runtime/retention.ts`), one sweep at
a time per environment (an advisory lock), each job one short transaction:

- **Dry run** (`LIBREDI_RETENTION_APPLY=off`, the default): `api.worker_retention_report` counts
  the messages past their retention and the oldest; the sweep logs them, and removes nothing.
- **Applied**: first, up to 1,000 files that left the database at least an hour ago go from the
  archive with `applyRetention` of [`@libredi/archive`](../../packages/archive/README.md), by
  batches of 100 that `api.worker_archive_removals_due` locks and checks first (a file that
  something refers to again stays). Then `api.worker_retention_sweep` removes up to 1,000 messages
  past their retention and done with (none in progress; a failed or delivered one 30 days later),
  oldest first, with what hangs on them, keeps an original while a duplicate of it stays, removes
  the rows of `api.archive_objects` that nothing refers to any more and plans their files in
  `worker.archive_removals`, and writes one entry in the audit log. While more is due, the job
  sends a follow-up (up to 100 an hour), which goes on from where it stopped
  (`worker.retention_progress`); the next scheduled sweep starts again from the oldest. The
  database counts on its own clock and refuses a retention under the floor of the environment
  (`api.retention_floors`, which only its owner sets: 6 years in production without one), whatever
  the worker passes; the sweep checks it first and says so, removing nothing.

A row of `api.archive_objects` recorded again cancels the removal of its file, and is refused
while the worker removes it, so the writer's retry stores the bytes again. Each job of the
pipeline also looks, before it commits, for the files it stored or read
(`src/pipeline/archive-guard.ts`): when one is no longer there, the job fails and is tried again,
which stores it again. A file the worker cannot remove is put off an hour.

A policy is written by document type (`invoice`); the database knows message types (`INVOIC`):
`MESSAGE_TYPES` maps one to the other, for EDIFACT and X12. A message's retention counts from when
it was received, the longest of its types (its flow's and its documents'), the default otherwise;
a message on legal hold (`api.messages.legal_hold`) stays.

`src/runtime/retention.test.ts` checks the policy file and what it gives the database, then a sweep
on PostgreSQL as the worker's login role: the dry run reports and removes nothing; applied, an
order past 90 days goes with its transitions and its rendered CSV, while its recent replay (and the
file they share), a recent order, an invoice and an order holding an invoice (a year), a message on
legal hold, the file a recent message shares, and two originals with a recent duplicate (of the
message, of its interchange) stay; the files leave the archive an hour later, not before, except
one stored again meanwhile; the originals go with their duplicates; a retention under a day is
refused, and the worker cannot plan a file itself. Then: messages in progress stay, a failed or
delivered one goes 30 days after its retention; a file another environment's message refers to
stays; bytes recorded again cancel their removal, and are refused while it runs; a legal hold set
and lifted gives two audit entries; a full job sends a follow-up; production refuses less than a
year. `src/pipeline/archive-guard.test.ts` checks the guard of a job's files.

## The flows it runs

The worker runs the flows the api stores (#452), never files: the flow of each message in its
environment, read through `api.worker_flow` (migration `0020`) on the connection of the job, with
its mapping versions in order and the names of its endpoints. What the columns of a flow do not
say is in its `settings` ([contracts/flow](../../contracts/flow/README.md#in-the-database)): the
ERP format, the envelope of an outbound flow, the endpoint of the CONTRLs. The ERP files go to its
destination endpoint.

| Rule | Why |
| --- | --- |
| A message runs the flow's mapping versions as they are when each step runs; the move to `mapped` and the output record their ids | The history says which versions produced the output |
| A replay runs the versions recorded on it when it was replayed (`replay_mapping_version_ids`), not those of the flow | An operator who replays with a fixed version gets that version |
| Production runs promoted versions only: a flow whose chain holds a draft or a retired version fails its messages; a replay may run a retired version it was given | Only a promotion, after the fixtures pass, freezes versions for production; a version is retired, not deleted, to be replayed with |
| A flow that cannot run fails the message with `FLOW_NOT_CONFIGURED` and the reason, from the step it was at | A configuration error is visible in the console, and fixed by a person; no dead letter |
| A flow that lists expected parties for its environment checks the NAD segments of each message: `MISSING_PARTY` or `UNEXPECTED_PARTY`, inbound before mapping, outbound before the interchange takes a reference | A message to or from the wrong party stops, by position only, with an entry in the audit log (migration `0025`) ([contracts/flow](../../contracts/flow/README.md#the-expected-parties)) |
| A flow with an [e-invoice format](../../contracts/erp-formats/README.md#e-invoice) writes one XML file per invoice, completed with the data of the format; an invoice that fails a check of [`packages/einvoice`](../../packages/einvoice/README.md#what-is-checked-before-writing) fails the message with `EINVOICE_NOT_WRITTEN`, the first problems by code and place, and their count. All are checked before the first is written; then they are written and archived one at a time, and sent once the last one is | An invoice that fails one of these checks is not sent, nor are the others of its file, and a file of thousands of invoices never has them all in memory |
| Flows are kept in memory, and forgotten when the configuration changes | A trigger notifies `libredi_configuration` on each change (migration `0020`); each worker listens on a connection of its own. A flow is read again once it is a minute old in any case: a notification lost while the listener reconnected, or data a restore loaded, take effect within a minute |

**Behind a connection pooler in transaction mode** (PgBouncer with `pool_mode = transaction`, the
poolers of some managed databases), `LISTEN` gets nothing: the session that listens is not kept.
The worker then hears of no change, and runs a changed flow once what it keeps of it is a minute
old. Point `LIBREDI_DATABASE_URL` at PostgreSQL itself, or at a pooler in session mode, for a
promotion to take effect at once; the pgmq wake-ups of the queues need it too.

`LIBREDI_FLOWS_DIR` and `LIBREDI_FLOW_FOLDERS`, which earlier versions read, are ignored, with a
warning at start: import those folders with `libredi flow import`
([upgrades](../../docs/upgrades.md)).

## The pipeline of an inbound message

One job per step, on the `messages` queue of [`@libredi/queue`](../../packages/queue/README.md), as
`libredi convert` does them in one go:

| Job | From → to | Does |
| --- | --- | --- |
| `message.parse` | `received` → `parsed` → `validated` | Validates the file with the registries of its flow, as the partner's rules change them (#711). An error of syntax or envelope fails it at `received`, an error of structure or data at `parsed`, a message of another type than the flow reads too. So does one of which a rule hides a part that has no place in the directory (`MESSAGE_NOT_READ`). Each message of the file is read as a document ([`readMessage`](../../packages/edifact/README.md)) and archived, a few messages at a time. A file of more than 10,000 messages (`MOST_MESSAGES_PER_FILE`) fails at `received` with `TOO_MANY_MESSAGES` before it is validated, without a CONTRL; its interchanges and groups count too. One whose interchanges ask for more than 500 CONTRLs (`MOST_ACKNOWLEDGEMENTS_PER_FILE`) fails there too, with `TOO_MANY_INTERCHANGES`, before any is written. A valid file claims its interchanges first (#556): one whose interchanges were all received already, in any file, moves to `duplicate` of the original, and one that repeats some of them fails with `INTERCHANGE_RECEIVED_ALREADY`; neither is processed, and their CONTRL rejects the repeated interchanges with 26 (duplicate detected) and the others with the file. A replay claims them too when no message of its file did |
| `message.map` | `validated` → `mapped` | Runs the mappings of the flow on each document through the translator, by archive reference. The transition records the flow and the mapping versions. A mapping that fails on the document fails the message; a translator that does not answer is retried. Documents are mapped four at a time, and a job that has worked for 10 s leaves the rest to another (see "A file of many messages") |
| `message.render` | `mapped` | Writes the ERP files with [`@libredi/erp-formats`](../../packages/erp-formats/README.md), archives them, records them on the message, and sends one `transport.deliver` job per file to the connectors (`connectors_deliver` queue, #311) |

- **Idempotent.** A job delivered again (a retry, a lease that ended after the commit) finds the
  message past its step and does nothing: the store records a move only from the state it
  expects, and the ERP files only once.
- **One transaction per step.** The next job is sent with the client of the job's transaction,
  and the queue removes the job in that transaction, fenced by its attempt: a step commits with
  its next job, or not at all. The stores of the data model will write through the same client;
  the in-memory stores of `src/pipeline/memory.ts`, for the tests, cannot.
- **A file of many messages.** A file of the 10,000 messages it may have goes through like any
  other, in a memory and a time that grow with its size and no faster:
  - a message of more than 100 documents does each step in a job of its own, and its
    `message.map` jobs work for about 10 s each (`MAPPING_SLICE_MS`; longer with a slow translator,
    so that 64 jobs are enough): each commits what it mapped and sends the next (version 2 of the
    job) with the documents left, so that no time limit bounds the file, a crash redoes one job, and
    the messages of other partners are taken in between. All are mapped by the same versions: if
    the flow's change meanwhile, the new ones start from the first document. A call to the
    translator that fails is made once more; a job that then fails keeps its work if it did its
    share;
  - 8 files are written or read and 4 documents mapped at a time (`src/pipeline/in-parallel.ts`).
    The jobs of a replica have as many calls to the translator in hand together as it runs jobs, so
    a large file takes the places that the others leave. A translator that has all it can take is
    waited for as it asks (`Retry-After`), which is no failure of the job. A job asks the translator
    for 2 minutes at most, its waits included;
  - what writes the files holds one document at a time as an object, the others compressed
    (`src/pipeline/packed-documents.ts`), and a job keeps the addresses of its files, not their
    bytes;
  - the jobs of a replica have at most 64 MiB of received files in hand together, those under
    1 MiB not counted, and a larger one alone (`src/pipeline/room.ts`): the next waits for 5 s,
    then comes back 10 s later.
- **Ports.** `MessageStore`, `Archive`, `Translator` and `Flows` (`src/pipeline/ports.ts`) are
  what the pipeline needs of the rest of Libredi; `LocalTranslator` runs the same evaluator as
  the translator service, in the process.
- **The connectors deliver.** The worker never reaches a partner or an ERP: it hands each file to
  the connectors by reference, with the endpoint of the flow.

## The pipeline of an outbound message

The same jobs, for a flow whose `direction` is `outbound` (ERP files to the partner):

| Job | From → to | Does |
| --- | --- | --- |
| `message.parse` | `received` → `parsed` → `validated` | Reads the ERP file with the format of the flow (CSV, fixed width, or an XML or JSON format that describes its file) into documents, and archives them. A file the format cannot read fails at `received`, a file without a document at `parsed`, and so does one of more than 10,000 (`TOO_MANY_DOCUMENTS`) |
| `message.map` | `validated` → `mapped` | The mappings of the flow (the ERP mappings, then the partner's), through the translator |
| `message.render` | `mapped` | Builds one interchange ([`buildInterchange`](../../packages/edifact/README.md)) with the envelope of the flow, the next control reference and the time, checks it with the registries, archives it, and sends it to the connectors with `transport.deliver` as `<reference>.edi` ([names](#what-goes-to-a-partner)) |

- **Numbering without gaps.** The interchange is first built and checked with a provisional
  reference; only one that will leave takes the next control reference from the `References`
  port (`api.allocate_reference` of the data model, which locks the counter in the job's
  transaction), so a refused interchange, or a step that rolls back, spends no number.
- **Nothing invalid leaves.** An interchange that the registries refuse, or that the mapping
  cannot make, fails the message at `mapped` with the reason.

## What goes to a partner

- **Marked as a test in test only** (#604). The environment of the message gives the test indicator
  (UNB 0035) of its interchange or CONTRL: always in test, never in production, whatever the flow's
  settings say, since flows reach production with the settings they had in test. The CONTRL of an
  interchange marked as a test is one too, in production as well.
- **Named so that no two files meet** (#608). `<reference>.edi` and `<reference>.contrl.edi`, with
  `.test` after the reference in the test environment, whose endpoint may be the folder of
  production's. Where another partner's files go to the same endpoint, whose references are
  numbered apart, the id of the message follows the reference: `12-<message id>.edi`.
  `api.worker_flow` says it (`destination_shared`, `acknowledgements_shared`, migration 0036), and
  the setting `fileNames` asks for it
  ([contracts/flow](../../contracts/flow/README.md#the-names-of-what-goes-to-a-partner)). Without
  it, the connectors refuse the second file of a name (`CONFLICT`): the message of an interchange
  fails, and that of a CONTRL, the order it answers, stays as it is
  ([what to do](../../docs/operations.md#the-dead-letter-queue)).

## Results of deliveries

The connectors never change the state of a message (ADR 10): after each `transport.deliver`, they
send a `transport.result` job on the `worker_events` queue
([`contracts/jobs/transport-result.schema.json`](../../contracts/jobs/transport-result.schema.json)),
in the transaction that ends the delivery job. `createEventHandler` applies it:

- `delivered`: the file is marked delivered; once every output of the message is, `mapped` →
  `delivered`, at the time the connectors give;
- `failed`: `mapped` → `failed`, with the connectors' error;
- a result for the CONTRL sent back changes no state: it is kept with the record of that CONTRL
  ([below](#when-an-acknowledgement-goes-wrong)), and a failure alerts
  (`acknowledgement-not-delivered`);
- a result for a file the message does not have, a result given twice, or one for a message already
  past `mapped`, changes nothing;
- a result that does not follow the contract, or for a message the worker does not know, goes to
  the dead-letter queue.

## Acknowledgements (CONTRL)

What the render step sends is recorded on the message (`SentInterchange`: reference, parties,
messages). A CONTRL from a partner is a message of its own, with a `contrl.receive` job:

- it answers for its own partner: the partner of the message, as the intake gave it (that of the
  endpoint it came through). The sender (UNB) of each of its interchanges must be one of that
  partner's identifiers (with their qualifier, when they have one), or it fails with
  `CONTRL_SENDER_NOT_PARTNER`, and no other partner of the environment may own it too, or it fails
  with `CONTRL_SENDER_AMBIGUOUS`, as an inbound file fails with `SENDER_AMBIGUOUS`
  (`api.worker_sender_partners`, migration 0034). That is asked once for all the senders of a file,
  of which there are at most 50: a file of more, a CONTRL or any other, fails with
  `TOO_MANY_SENDERS`. A CONTRL with no partner fails with `CONTRL_NO_PARTNER`. In all these cases
  nothing else is touched. A partner that sends under an
  identifier it does not have yet gets it added, then its CONTRL replayed;
- it is matched only with the messages sent to that partner
  ([`correlate`](../../packages/edifact/README.md), by reference and parties). Only the
  interchanges it names are read, in one query on an index of their control references
  (`api.worker_sent_interchanges`, migration `0037`, #426): the cost of a CONTRL does not grow with
  the number of messages ever delivered;
- it is matched **whatever the state of the message** (#607). The partner that answers an
  interchange has it, though the result of its delivery waits in another queue, or says that the
  delivery failed. So a message still `mapped`, or `failed` by its delivery, moves to `delivered`
  first, its file marked, then on with the answer; the result that comes later changes nothing. The
  messages are locked for the transaction, in the order of their ids, so a result applied at the
  same moment goes before or after, never in between;
- accepted: the message moves `delivered` → `acknowledged`;
- rejected, wholly or in part: `delivered` → `failed`, with the partner's reasons in plain words
  (the syntax error codes 0085, the segment and element at fault); so it is when a group of the
  interchange is rejected, though its messages are not named;
- one that only says it was received stops at `delivered`;
- the same answer again changes nothing, and the CONTRL is `acknowledged`: a CONTRL can be replayed.
  The contrary of an answer already applied fails the CONTRL with `CONTRL_NOT_MATCHED`, and leaves
  the first;
- a file is read whole or not at all (#651). One that holds a CONTRL and other messages, in any
  order, fails with `CONTRL_MIXED`: no acknowledgement is applied, and the other interchanges are
  rejected to the partner when they ask for a CONTRL. One damaged or cut fails with the place of the
  damage, and applies nothing either: what is left of it may accept an interchange and no longer
  name the message of it that it rejects. That includes a control count or reference (UNT, UNZ) that
  does not match, as for any file. One whose action is not 4, 7 or 8 fails with
  `CONTRL_NOT_UNDERSTOOD`, and an interchange only received (8) with a message rejected is a
  rejection;
- the CONTRL itself is `acknowledged` once read (`validated → acknowledged`, ADR 12), and
  `failed` when a person must look at it: the cases are
  [below](#when-an-acknowledgement-goes-wrong).

What each CONTRL said is kept with the message it is about (`api.acknowledgements`, migration
`0038`): its outcome, its file, the message that carried it, and whether the answer was taken. The
file is kept as long as the message it acknowledges, even when retention has removed the CONTRL's
own message. The api gives them with the history of the message (`GET /messages/{id}/history`,
`acknowledgements`), and their files.

The other way: an inbound interchange that asks for an acknowledgement (UNB 0031 = 1, or 2 for a
receipt: action 8, unless it is rejected) gets its CONTRL in the `message.parse` step, whatever its
check found: written by [`acknowledge`](../../packages/edifact/README.md) with the registries of
the flow (accepted, or rejected with the syntax error codes), numbered by the `References` port
(only interchanges that will be answered take a number), archived, and sent as
`<reference>.contrl.edi` ([names](#what-goes-to-a-partner)) with `transport.deliver` to the flow's
`acknowledgements.endpoint`, in the transaction of the step. A flow without that endpoint sends
none.

**An interchange is answered once** (#606). A replay reads the file again for the ERP, and its
partner, which sent it once, had its CONTRL: a replay sends none, even when it now accepts what was
rejected (tell the partner, which may have sent a corrected copy since). It answers only when no
message of the file did: the original, and its other replays, all left `received` refused before
the answer, for their sender, their flow (`FLOW_NOT_CONFIGURED`), their size, or a job given up.
The worker reads that in their history (`api.worker_earlier_readings`, migration 0037), which locks
the first message of the file, so that two replays read at the same moment send one CONTRL. So a
flow that is given an acknowledgement endpoint answers new files only.

A file is processed whole or not at all: one message of the lifecycle for the file, mapped,
delivered and replayed whole. So the CONTRL says the same (#540): when the file fails at
`message.parse` (a message with a syntax error, a message the flow does not read), every
interchange of it is rejected, `UCI` action 4, and the `UCM`s name the messages at fault only. A
message without fault is not accepted, since it will not reach the ERP: the partner sends the
interchange again, corrected. Accepting the good messages of a file would need a message of the
lifecycle per EDIFACT message. A message of another type than the flow reads gets its own `UCM`,
rejected with 17 (no agreement); an interchange without a message is rejected with 32 (lower level
empty, `EMPTY_INTERCHANGE`, #573).

An accepting CONTRL means that the interchange passed the checks of `message.parse`: its syntax and
structure against the flow's registries, and the type of its messages. What comes after (the
mapping, the ERP format, the delivery) is not in it: a failure there is the operator's to fix and
replay, and the partner is not told again.

Each CONTRL sent is recorded in the same transaction, with the interchange it answers, its outcome
and its file (`api.acknowledgements`), then the result of its own delivery. The database refuses a
second one for the same interchange of a message, and a replay sends none when the partner had its
answer (#606).

A CONTRL that does not come: the worker records with each interchange it sends whether it asked for
one (UNB 0031, `api.interchanges.acknowledgement_requested`, #653), and since when it is awaited
(`acknowledgement_awaited_since`, while its message is `delivered`). One that did not ask waits for
none. The alert sweep (`api.worker_alert_messages`) gives the delivered outbound messages as
[`@libredi/alerts`](../../packages/alerts/README.md) reads them, and its rule
`missing-acknowledgement` alerts once the delay of the environment has passed. An inbound message
stays `delivered` once its file is written for the ERP: it waits for no acknowledgement (#499).

### When an acknowledgement goes wrong

Each case has its test in `src/runtime/acknowledgement-cases.test.ts` or
`src/runtime/acknowledgements.test.ts`, on PostgreSQL (the `duplicate` of the intake has its own in
the api's).

| What the partner sends | What Libredi does |
| --- | --- |
| A CONTRL for an interchange never sent, sent in the other environment or to another partner | The CONTRL fails (`CONTRL_NOT_MATCHED`), nothing else is touched |
| One that answers several interchanges, of which one is not known | The others are applied, and the CONTRL fails for that one |
| One read before the delivery result is applied, or for a file the connectors said had failed | The partner has the file, since it answers it: the message is `delivered`, then takes the answer |
| The same file again | A `duplicate` at the intake, never read |
| The same answer under another reference | Kept, and changes nothing |
| An accepted interchange with a message, a segment or an element rejected | The message fails (`CONTRL_REJECTED`) with the partner's reasons: an interchange is one message here, sent again whole |
| A rejection after an acceptance, or the other way round | The first answer stays, the second is kept as not applied, and the CONTRL fails (`CONTRL_NOT_MATCHED`): two files may arrive in another order than they were written, so a person asks the partner. Two read at the same moment by two replicas: one is taken, the other fails |
| "Received", without accepting or rejecting (action 8) | Kept; the message still waits for the answer |
| An action code that is not known | The CONTRL fails whole (`CONTRL_NOT_UNDERSTOOD`): nothing is taken for accepted |
| A file cut or damaged, or that holds other messages too | It fails whole, and applies nothing: what is lost may be a rejection |
| One weeks late, after retention removed the message | The CONTRL fails (`CONTRL_NOT_MATCHED`), and says that retention may be why |
| Nothing | `missing-acknowledgement` alerts once, and ends when the CONTRL comes |
| Nothing, or an APERAK, by agreement | The flow asks for no CONTRL (`acknowledgementRequest` left out): the message ends `delivered`, and waits for nothing. Libredi does not read APERAK: one that comes to an endpoint fails as a message its flow does not read (`UNEXPECTED_MESSAGE`) |
| One CONTRL for an interchange, one for its replay | Each is matched with its own: a replay is a message of its own, under a new reference |

| What Libredi sends | What it does |
| --- | --- |
| The CONTRL of a file it refuses | Rejected, with the code of the fault: the character set (21), the interchange or a message (28, 29, 32), a segment or an element (12, 13...), a type it does not take (17), an interchange received already (26) |
| The CONTRLs of a file whose interchanges ask for more than 500 | None: the file is refused (`TOO_MANY_INTERCHANGES`) before one is written |
| The same interchange twice, in two files, read at the same moment | One is accepted, the other rejected with 26 |
| The step stops after the CONTRL is written, before it commits | Nothing of it stays, nor its number: the next attempt writes the one CONTRL |
| The CONTRL cannot be delivered | The order goes on to the ERP. The failure is kept with the CONTRL and alerts (`acknowledgement-not-delivered`): a person sends the same file again through the api ([how](../../docs/runbook.md#in-app-acknowledgement-not-delivered)), never another one |

## When a job is given up

A job of the `messages` queue that the queue gives up (a `PermanentError`, the last attempt, a
poison job, a job that is not valid) fails its message. In the transaction that sends the letter to
`messages_dlq` and removes the job, the message moves to `failed` with the code
`PROCESSING_STOPPED` and a sentence: `Processing stopped while running the mappings after 16
attempt(s): TypeError: fetch failed. Once the cause is fixed, replay the message.` The letter keeps
the full error. An error-level log line, `message processing stopped`, names the message, the job
type, the attempts and the kind of the error (never its text, ADR 14). Jobs of `worker_events`
(transport results) are not concerned. A message is failed only from the states its job's step
starts from (`message.parse`: received or parsed; `message.map`: validated; `message.render`:
mapped; `contrl.receive`: received): a stray or duplicate job of a message already further on
leaves it as it is, with a `warn` line. A job that names no message gets an `error` line. Outcomes
are logged by level: a dead letter at `error`, a retry or a lost lease at `warn`.

The jobs of that queue are tried 16 times, 5 s apart and doubling up to 300 s: about 50 minutes.
A job that fails because the translator does not answer, or because the archive cannot be read or
written, spends no attempt: it waits for as long as the outage has lasted, 5 minutes at most, for
up to three days (`UnavailableError` of `@libredi/queue`), so that an outage needs no person. A file
that the archive has lost is given up at the third attempt: the message fails with
`ARCHIVE_FILE_MISSING` or `ARCHIVE_FILE_DAMAGED`. What the worker does for each thing that can fail
is in [failure modes](../../docs/failure-modes.md#the-worker).

The transport results are tried for three days, every 5 minutes at most: one given up would leave
its message `mapped`, though it was delivered.
A mapping the ERP format cannot write (a value it requires is missing from the partner's document)
fails the message at once with `ERP_FILE_NOT_WRITTEN` (`EINVOICE_NOT_WRITTEN` for an electronic
invoice): sending it again would fail the same way.
Also given up at once: a request the translator refuses (a 4xx but 404, 408 and 429), and a step
that finds its message moved on by another attempt.

To send such a message again, replay it: from the console, or with
`POST /environments/{environment}/messages/{id}/replay`, which runs with the versions of the
message's flow.

## Tests

`src/pipeline/pipeline.test.ts` runs the pipeline on pgmq in PGlite, with the in-memory stores:

- the reference flow [`orders-to-csv`](../../examples/README.md): its fictitious ORDERS
  goes from `received` to one `transport.deliver` job whose archived file is, byte for byte, the
  CSV the flow expects;
- every job delivered again: nothing is done twice (no transition, no translator call, no second
  delivery);
- a file with a wrong UNT count fails at `received`, one without a mandatory segment at `parsed`;
- a mapping that fails fails the message with the mapping in its error;
- a translator that does not answer: retried, then the message goes on;
- a job for a message that is not known: dead-lettered.

`src/pipeline/outbound.test.ts`:

- the reference flows [`csv-to-ordrsp`](../../examples/flows/csv-to-ordrsp/flow.yaml) and
  [`csv-to-desadv`](../../examples/flows/csv-to-desadv/flow.yaml): the ERP file of each fixture
  becomes one `transport.deliver` whose archived interchange is, byte for byte, the fixture's
  EDIFACT, with its reference and date;
- three interchanges numbered one after the other, a render job delivered again spending no
  number;
- an ERP file the format cannot read fails at `received`;
- an interchange the registries refuse fails at `mapped`, leaves nothing, and the next one takes
  the first number.

`src/pipeline/contrl.test.ts`, with CONTRLs written by the engine's own `acknowledge()`, as the
partner would: an accepted interchange is acknowledged; one sent with a wrong UNT count is
rejected and the message fails with "the control count does not match what was received (code
29)"; a CONTRL for an interchange never sent fails and touches nothing; a CONTRL is matched only
with the interchanges sent to its own partner; the sender of each of its interchanges must be an
identifier of that partner (with the qualifier, when the identifier has one), what is read of a
damaged one included; one with no partner fails; a file without CONTRL fails; a delivered message
without CONTRL raises the `missing-acknowledgement` alert after 4 hours, not before, and no more
once the CONTRL comes.

`src/pipeline/results.test.ts`: a delivered file moves its message to `delivered`, once; a failed
one to `failed` with the connectors' error; a result for another file or after the message moved
on changes nothing; a result off contract or for an unknown message is dead-lettered.

`src/pipeline/contrl-out.test.ts`: an interchange that asks gets an accepting CONTRL numbered
`CT000001` for its reference, to the flow's endpoint; one with a wrong UNT count fails at
`received` and gets a CONTRL that rejects it with code 29; an interchange of two orders, one with
a syntax error, fails and gets a CONTRL that rejects the interchange and names the order at fault
only; a valid interchange of a message the flow does not read fails and is rejected too; an
interchange that does not ask, or a flow without an acknowledgement endpoint, gets none.
