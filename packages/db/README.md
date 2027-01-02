# @libredi/db

The PostgreSQL schema of Libredi, as plain SQL migrations, and the runner that applies them. It
is the data model of milestone 3: configuration (environments, partners, endpoints, mappings,
flows), messages and their history, gap-free numbering, and the audit log. The services that use
it (api, worker, connectors) come with their own issues; this package has no service code.

> **Draft for review.** The schema is foundational and is meant to be read and changed before
> anything depends on it. The questions still open are listed at the end.

## Migrations

```bash
LIBREDI_DATABASE_URL=postgres://libredi:...@localhost:5432/libredi pnpm --filter @libredi/db migrate
```

```ts
import { migrate } from "@libredi/db";

const { applied } = await migrate({ connection: process.env.LIBREDI_DATABASE_URL });
```

- **Plain SQL files** in [`migrations/`](migrations), named `NNNN_name.sql` and applied in the
  order of their number. Plain SQL is what a reviewer, a DBA and a service written in another
  language (connectors, in Go) all read, and it uses everything PostgreSQL has.
- **An upgrade is applied whole or not at all**: the migrations that are missing run in one
  transaction, with their records. If the last one fails, if the runner is killed or PostgreSQL
  restarts, the database is as it was, and the version that ran on it can start again. The error
  says the migration, its line when PostgreSQL gives one, and the number the database is still at.
  (So a statement that cannot run in a transaction, such as `CREATE INDEX CONCURRENTLY`, has no
  place in a migration, nor has a `COMMIT`: the runner stops on it and says that the backup is
  needed. And a table that one migration locks stays locked until the end of the upgrade.)
- **The services are stopped**: when migrations are missing, the runner refuses to start while the
  api, the worker or the connectors are connected (by their login roles). It is a guard, not a
  proof: an api with nothing to do holds no connection, so whoever upgrades stops all three.
  The code of one release is not made to run on the schema of another
  ([what breaks](../../docs/upgrades.md#why-the-services-stop)).
- **Another session in the way**, a lock or a service that is stopping: the upgrade is tried again
  from its start, five times at most, with a longer pause each time.
- **Large tables are not held for long by surprise**: from the times that the migrations give
  ([the linter](#the-linter)) and the rows of the database, the runner estimates how long it will
  hold the large tables. Over 60 seconds, it refuses to start and says how to accept it
  (`LIBREDI_MIGRATE_MAX_WAIT_SECONDS`, or `maxWaitSeconds`). `migrate --plan` says what would be
  applied and the estimate, and changes nothing.
- **The database is closed to the other roles of its server**: the runner checks it at each run
  ([`src/access.ts`](src/access.ts)), since a dump does not hold that and a restored database is open
  to every role. A role that the operator grants `CONNECT` by name keeps it.
- **No long wait for a lock**: a migration waits 5 seconds at most for each lock it takes, since
  every query of a table queues behind a migration that waits for it. The migration may set a limit
  of its own (`SET LOCAL lock_timeout`).
- **Several replicas at once**: the runner holds a PostgreSQL advisory lock while it works. The
  first replica applies what is missing; the others wait (at most 5 minutes by default), then find
  nothing left to do. Each migration is applied once, and the database never sees two runners.
- **A migration never changes once applied**: the runner records the SHA-256 of each file
  (`libredi_migrations.applied`) and refuses to go on when an applied file has changed, or when a
  new file is numbered before one already applied. Fix forward, with a new file.
- **Not on the database of a newer release**: the runner refuses versions in the database that this
  code does not have, so an older version is not started on a schema it was not made for.
- **Who runs them**: a role that may create schemas and roles, the owner of the database (the
  `POSTGRES_USER` of [`compose.yaml`](../../compose.yaml)). It needs not be a superuser: on a managed
  server, `CREATEROLE`, the ownership of the database, and pgmq installed by that role are enough.
  In Compose, the one-shot `migrate` service runs [`src/main.ts`](src/main.ts), bundled in the api's
  image as `dist/migrate.js`, before the services start.

### The linter

A migration that is instant on the empty database of a test can stop an installation of 2 million
messages for minutes. [`src/lint`](src/lint) reads the migrations with PostgreSQL's own parser
([libpg-query](https://github.com/constructive-io/libpg-query-node), a development dependency: the
grammar of PostgreSQL 18 in WebAssembly) and refuses:

| Rule | Refuses |
| --- | --- |
| `large-index` | An index built on a large table, whose writes wait meanwhile |
| `table-rewrite` | A large table written again: a default that differs by row, a stored generated or numbered column, another type |
| `one-step-constraint` | A constraint checked on every row of a large table under a strong lock, where `NOT VALID` then `VALIDATE` exists; a `NOT NULL` column without a value, on any table |
| `large-data-change` | The rows of a large table read or changed in the migration's transaction |
| `lock-timeout` | No limit to the wait for a lock, or one over 10 seconds |
| `outside-transaction` | What cannot run in the migration's transaction (`CONCURRENTLY`, `VACUUM`) or ends it (`COMMIT`) |
| `definer-search-path` | A `SECURITY DEFINER` function without a fixed `search_path` that ends with `pg_temp` |
| `excess-grant` | More than a service's own work takes (`0032`): a table outside its schema, a function that only functions call, one of the worker's for another service, `ALL`, a role, a table to own, anything to `PUBLIC`, a new `SECURITY DEFINER` function left open to everyone |
| `contract-step` | A table, column, function or schema dropped, renamed or emptied, or a right taken from a service, that the previous release may still use. It does not see what only narrows a table: a dropped index or constraint, a new check |
| `unchecked-sql` | What the linter cannot judge: SQL built at run time, a function or procedure called, another `search_path`, and any statement it has no rule for |

A large table is any table that was there before the migration, except those that
[`src/lint/tables.ts`](src/lint/tables.ts) lists with what bounds them. The migrations of the first
release (up to `0021`) only ever run on an empty database: the rules about size and about the
previous release start after them.

A statement that is safe all the same says why, in a comment above it that the reviewer reads with
it. The reason goes on in the comment lines that follow; an allowance that allows nothing is
refused too. About a large table, the reason gives the time it takes, measured on
[a database of a year](#a-database-of-a-year) (100,000 rows at least), in this form:
`<seconds> s on <rows> rows of <table>`.

```sql
-- lint: allow large-index: 6 s on 2,000,000 rows of api.messages, with the services stopped
CREATE INDEX messages_by_name ON api.messages (file_name);
```

The migrations merged before the linter cannot change: their reasons are in
[`src/lint/allowed.ts`](src/lint/allowed.ts). To check a migration before it has its number:

```bash
pnpm --filter @libredi/db lint:migrations path/to/add_index.sql
```

The linter reads the text; `src/lint/observe.test.ts` checks it against PostgreSQL. Every sample of
a rule about size runs there: what the linter refuses must read or rewrite the large table, and the
form it accepts must not. Each migration since the first release runs there too, and a large table
that it rewrites, or reads in a sequential scan, without a finding fails the test, SQL built at run
time included. (A table read whole through an index is not seen there.)

## Roles and schemas

[ADR 10](../../docs/adr/0010-service-boundaries-and-communication.md) gives each service that uses
the database its own schema and role, with least privilege, and no service reads the tables of
another. [`0001`](migrations/0001_roles_and_schemas.sql) creates:

| Role | Schema | May |
| --- | --- | --- |
| `libredi_owner` | owns `api`, `worker`, `connectors` | Everything: migrations run as it. Not a service |
| `libredi_api` | `api` | Read and write configuration, record messages, read the counters, add to the audit log ([the whole list](#the-rights-the-api-uses-0040)) |
| `libredi_worker` | `worker` | Its own tables; in `api`, only the `worker_*` functions, `try_transition` and `allocate_flow_reference`, which run as their owner (#558) |
| `libredi_connectors` | `connectors` | Its own tables: the failures in a row of the files of its sources, and those set aside (`file_failures`, #275), how the SFTP gateway takes each of its users (#646), and when each of its sources is due next (`turns`) |

Queues are created by migrations, as the owner. pgmq functions run with the rights of their caller,
so a service has only the queues it was given: the service that consumes a queue gets its tables
and its dead-letter queue (`api.grant_queue`), and a service that only sends to it can insert a job
(its message, when it is visible, its headers) and get its id, nothing more (`api.grant_send`,
[`0032`](migrations/0032_least_privilege.sql), #558): the api sends to `messages`, the connectors to
`worker_events`, the worker to `connectors_deliver`. A sender sees the ids of a queue (`RETURNING
msg_id` needs them), so its depth and their range, never a job; the dead letters of a queue it only
sends to are the consumer's, or the owner's to send again. The trigger that wakes a consumer runs
with the rights of its owner ([`0043`](migrations/0043_queue_claims.sql)): no service writes when a
queue was last notified, nor how often it may be.

- **Group roles without a login.** A deployment creates the login roles and makes each a member
  of its group, so that no password is in a migration and a password can be changed without one:

  ```sql
  CREATE ROLE libredi_api_login LOGIN PASSWORD '...' IN ROLE libredi_api;
  ```

  The runner does it after the migrations for each service whose password is set
  (`LIBREDI_API_DB_PASSWORD`, `LIBREDI_WORKER_DB_PASSWORD`, `LIBREDI_CONNECTORS_DB_PASSWORD`):
  [`ensureLogins`](src/logins.ts) creates `libredi_<service>_login`, or sets its password again,
  in one transaction, and sends the SCRAM-SHA-256 verifier rather than the password.

- **The runner creates the environments.** The migrations create the table `environments` only;
  [`ensureEnvironments`](src/environments.ts) adds `test` and `production` (the latter marked as
  production) when they are missing, at each run (#419). It keeps the name of a row that is there,
  marks `production` as production when an older setup left the flag off (the protections of
  promotion and replay read it), and never takes the flag off. The api writes every row of
  configuration and every message for an environment named by its key, and refuses with 503 a
  write for one the database does not have. It only reads the environments: its role cannot
  change one since [`0022`](migrations/0022_sealed_to_public_keys.sql), nor create one since
  [`0028`](migrations/0028_environments_read_only_for_the_api.sql) (#441).

- **The worker never reads the tables of the api.** It changes a message through
  `api.try_transition` (over `api.record_transition`) and numbers through
  `api.allocate_flow_reference` (over `api.allocate_reference`); since 0032 the inner functions
  are no service's (#558). These are `SECURITY DEFINER` functions owned by `libredi_owner` (not a
  superuser), with a fixed `search_path`. They
  are the narrow, versioned interface between the two services, in SQL so that the state change
  and the job it triggers (`pgmq.send`) commit in one transaction (ADR 10, section 3). One call
  per state change also saves round trips (load-test question 3). The reads the worker needs (a
  message, its flow) will be functions of the same kind, added with the worker.
- **No object in `public`**, which every role could otherwise create objects in.
- Even the api changes a message's state only through the function, so the lifecycle has one
  gate: it inserts a message only as `received` (or `duplicate` of an original, checked by a
  trigger) through column privileges, cannot update `state` or `error`, and cannot write
  `transitions`, which only the function writes. The audit log can only be added to. Counters
  are read only for it: the worker moves them through a function, and an operator sets their
  prefix, width or next number as the owner.

## Tables

### Configuration ([`0002`](migrations/0002_configuration.sql))

| Table | Is | Why this way |
| --- | --- | --- |
| `environments` | `test`, `production` | A key and a production flag; small ids (`smallint`) as every message row carries one |
| `partners` | a trading partner, in one environment | Per environment, as the rest of the configuration: the test and production partners of one company are two rows, and a partner goes to production by promotion, which finds it by its name (unique per environment). Endpoints, flows, counters and messages point to a partner of their own environment (composite foreign keys) |
| `partner_identifiers` | GLN, SIRET, EDIFACT id and qualifier | Unique per environment, scheme, qualifier and value, so that an incoming UNB finds one partner of its environment, never two |
| `endpoints` | how bytes travel (SFTP, AS2, webhook, mailbox, folder) | Per environment; `settings` is JSON per kind and holds **no secret**: a secret is named, and kept by the deployment |
| `mappings`, `mapping_versions` | a mapping and its revisions | A promoted revision is frozen by a trigger (only `retired` may follow), so a replay with the version used gives the same result; drafts stay editable. The document is kept twice: as written (`written_document`, json), which the api and the worker read since the order of its fields is the order of the output (#533, migration 0033), and as jsonb (`document`), which orders keys its own way, for queries |
| `flows` | partner + direction + message type and version | Unique per environment, partner, direction, type, version and association code: one flow decides for a given message |
| `flow_mappings` | the mapping chain of a flow, in order | As `mappings` in a flow file (`examples/README.md`): partner mapping first inbound, last outbound, ERP mappings around it |

What a flow file says beyond that (the ERP format, the envelope of outbound interchanges) is in
`flows.settings` for now. Issue #228 turns the flow into a contract; the columns can follow it.

### Messages ([`0003`](migrations/0003_messages.sql))

| Table | Is | Why this way |
| --- | --- | --- |
| `archive_objects` | a file of the content-addressed archive | Stored once by SHA-256, whatever refers to it (ADR 5); the bytes are in the archive, the row says they are there |
| `messages` | a file received or produced, the unit that goes through the states | Recorded before receipt is acknowledged (reliability rule 1); one row updated at each step, on its page (HOT). Its id is a UUID version 7, as `messageId` in the job envelope (`contracts/jobs`): ordered by time like a sequence, and safe to show |
| `interchanges` | the interchanges (UNB to UNZ) of a message | Sender, recipient and control reference: the second duplicate key, and what outbound numbering writes |
| `documents` | the documents of a message (UNH to UNT, or ERP documents) | What a mapping reads or writes, with its canonical document in the archive |
| `message_files` | rendered ERP files, CONTRL sent or received | Links to the archive, by role |
| `transitions` | every change of state | Insert-only: when, from, to, which component, which flow and mapping versions |
| `message_states`, `state_moves` | the lifecycle of `docs/architecture.md` | Data, so that the foreign key of `transitions` refuses a move the lifecycle does not have |

- **Duplicates are refused by the database** (#77, ADR 5): a partial unique index allows one
  original per environment, direction, partner and content hash (two partners may send the same
  bytes; a message whose partner is not known yet counts as one partner, `NULLS NOT DISTINCT`), and
  one original interchange per environment, direction, sender, recipient and control reference. A
  resend is still recorded, with `duplicate_of`, so that it can be seen and explained; a row that is
  a duplicate is outside the unique indexes. A message is a duplicate if and only if it has an
  original, never itself; an interchange's `duplicate_of` is set when it is recorded and cannot be
  changed afterwards. Outbound, the same index is the last guard against a reference used twice.
- **One environment per message**: composite foreign keys tie a message to the environment of its
  flow and endpoint, and an interchange to the environment and direction of its message, so that
  no row can claim another environment to escape a duplicate index or reach another flow.
- **The lifecycle is enforced by constraints**: a state is a row of `message_states`, a move a row
  of `state_moves`, and `record_transition` checks that the message is in the state the caller
  believes. Of two workers that got the same job (delivery is at least once), the second gets a
  `serialization_failure` and can treat the job as done. The diagram of the architecture has two
  additions: `delivered → failed` (the partner rejects the interchange in a CONTRL) and, from
  `0008`, `failed → delivered` (the late result of a delivery resent by hand from the dead-letter
  queue), which clears the error and writes an entry `message.late-delivery` in the audit log, by
  a trigger, whoever makes the move. A replay is not a move: it is a new message (`0008`).
- **Text with `CHECK`**, not enum types, for closed lists: adding a value is a migration either
  way, but a check can be changed without the restrictions of `ALTER TYPE`.
- **`bigint` identities** for the other rows that grow with traffic: compact, ordered, cheap to
  index. Messages have UUIDs because jobs and the API name them.
- **Foreign keys to configuration are not indexed** on the tables that grow (`messages.flow_id`,
  `endpoint_id`, `transitions.flow_id`...): an index there costs a write per message, and is only
  needed to delete the parent row, which the services cannot do (configuration is deactivated, not
  deleted). Foreign keys between growing tables are indexed.
- **`record_transition` records who**: the component the caller names and the login role it
  connected as (`session_user`), the flow of the message after the move, and the mapping versions.
  An error goes only with a move to `failed`, and is at most 16 KB, as is `detail`.

### Numbering ([`0004`](migrations/0004_numbering.sql))

Reliability rule 7: interchange and message control references are allocated per partner and
environment, in a transaction, with no gap on retries (#78).

- `reference_counters` has one row per environment, partner and kind (`interchange` for UNB 0020,
  `message` for UNH 0062 when a partner wants it unique across interchanges). It holds the next
  number, and how a number is written: a prefix and a width (`IC` and 6 give `IC000042`), at most
  14 characters in all (an..14).
- An administrator sets the prefix, the width and the next number of the interchanges to a partner,
  to go on from the numbers of another EDI provider (#784), with `api.set_interchange_numbering`
  (the api's role has no right to write the counters). `starts_at` remembers the number set: while
  it is the next one, none was given, and any other number may still be set; after, a number before
  the next one is refused (55000). It waits for the transaction that numbers, if there is one.
- `api.allocate_reference(environment, partner, kind)` creates the counter on first use and
  increments it, **in the caller's transaction**. The row stays locked until that transaction
  ends: transactions that number for one partner take turns, and one that rolls back gives its
  number back. Numbers are used in commit order with no gap and no repeat. A sequence would be
  faster but loses the numbers of rolled-back transactions, which partners see as gaps; the
  property test shows such a mutant failing at once.
- The lock is per partner and kind, and lasts as long as the transaction that numbers: keep that
  transaction short (number, record the interchange, send the job, commit), and build the file
  before. A number that does not fit is refused, and the counter rolled back, rather than cut.

### Outbox ([`0006`](migrations/0006_outbox.sql))

The transactional outbox (#88, reliability rule 4): a state change and the job it triggers are
written in one transaction, so that there is never a job without its state change, nor a state
change without its job.

- `api.enqueuing_moves` lists the moves that must send a job, and the queue it goes to. The
  migrations that create the queues of the worker fill it.
- `api.move_and_enqueue(message, from, to, component, job, ...)` makes such a move: it records the
  transition and sends the job (`pgmq.send`) in one call, in the caller's transaction. The queue
  is the one the table names, not one the caller chooses; the job must be an envelope about the
  message moved. One call per step also saves a round trip (load-test question 3).
- `api.record_transition` refuses a move listed there, and `move_and_enqueue` a move that is not:
  a move that triggers a job cannot be made without it. The function of `0003` is now internal
  (`api.apply_transition`), and no service may call it.
- The job is checked against its JSON Schema by the caller (`packages/queue`) before the call;
  the database checks what it can without the schemas.

### Schedules ([`0007`](migrations/0007_schedules.sql))

Recurring jobs without a leader (#89): retention cleanup, certificate checks, sweeps of the
acknowledgements that never came.

- `worker.schedules` has one row per schedule: the queue and the job it sends, and either `every`
  (an interval of a minute or more) or `daily_at` (a time of day, UTC), with the time it is next
  due.
- Every replica of the worker calls `worker.run_due_schedules()` now and then. The call takes the
  due rows no other replica holds (`FOR UPDATE SKIP LOCKED`), sends each job (with `enqueuedAt`
  and the `scheduledFor` time in its payload), and moves the row to its next time, in one
  transaction. A due time gives one job, whatever the number of replicas, and a replica that dies
  changes nothing: there is no leader.
- After a stop, a schedule sends one job, not one per missed period, and keeps its grid: a job
  every hour stays on the hour.
- The function runs with the rights of its caller: the worker sends only to the queues it was
  granted.
- A job due once (an acknowledgement expected by a given time) needs no schedule: it is sent with
  a delay (`pgmq.send(queue, job, seconds)`, `sendJob(..., { delaySeconds })` in
  `packages/queue`), and any replica takes it when it is due.

### Replay and delivery ([`0008`](migrations/0008_replay.sql))

Replay (#98, reliability rule 6) and idempotent delivery (rule 3).

- `api.outputs`: each run of the mappings of a message gives an output, version 1, then a new
  version linked to the one before (`replay_of`), with the mapping versions it used and its files
  (`api.output_files`). The worker records it with `api.worker_record_output`, which calls
  `api.record_output` as its owner: no service calls that one itself (#558).
- Each output has an **idempotency key**. `api.record_delivery(output, endpoint, delivered)` records
  an attempt and gives the key to send with it: the same at every attempt, so that a delivery
  retried after a timeout cannot be imported twice by an ERP or partner that checks it, and says
  when the output was delivered already. A replay is a new message, with new outputs and new
  keys, delivered on purpose.
- `api.replay_message(message, actor, versions, reason)` replays a message that is done with its
  processing (failed, delivered or acknowledged) with the mapping versions chosen: they must be
  versions of the mappings of its flow, in the same order, and promoted in a production environment
  (a draft may be tried in test). The replay is a **new message** (the founder's decision of
  2026-12-04), `received`, with the file, partner, flow and endpoint of the original, linked to it
  by `messages.replay_of` and carrying the versions in `replay_mapping_version_ids`; the original
  keeps its state, error and history. The function returns the new id, and the api sends its first
  job in the same transaction, as at intake. The audit log keeps who asked and why. Only the api
  may replay, and a message may be replayed again.
- A replay has the bytes of its original, so duplicate detection on content leaves replays out;
  the inbound interchanges of a replay carry the partner's references again, so a trigger marks
  them (`interchanges.replay`) and leaves them out of the reference key, when another message of
  the file holds them or the replay repeats a duplicate. Otherwise the replay claims them
  ([`0049`](migrations/0049_replays_claim.sql)).
  An outbound replay numbers its interchanges anew and stays under that key.

### Dates and statuses in order ([`0042`](migrations/0042_dates_and_statuses_in_order.sql))

Two rules that only the code of the api held (#804). Triggers refuse, whoever asks:

- to undo the revocation of a token, or to put it off (`api.tokens.revoked_at` only moves earlier);
- to take the status of a mapping version backwards, or from draft to retired at once, and to change
  the date of its promotion.

### Audit log ([`0005`](migrations/0005_audit_log.sql))

Who did what: changes of configuration, replays, manual resends. Each entry has an actor (a user,
a token, an MCP client, a service), an action such as `mapping.promote`, the entity, and the
change without secrets. The api may add to it and read it, never change or remove an entry.

### The stores of the services ([`0009`](migrations/0009_service_stores.sql), `src/stores`)

The implementations, on this schema, of the ports the services use until now in memory, so that
the schema is checked by code that uses it:

| Store | For | How |
| --- | --- | --- |
| `PgMessageStore` | the worker's `MessageStore` (services/worker, `src/pipeline/ports.ts`) | Only through functions of 0009, as `libredi_worker`, which reads and writes no table of `api`: `worker_message` (with, for a replay, the message it repeats and the mapping versions chosen), `worker_output_files`, `try_transition` (a move that answers false instead of failing, so the job's transaction goes on), `worker_record_output` (the output of a message, once; a replay is a message with outputs of its own), `worker_mark_delivered` (per file: unknown, already, some, all), `worker_record_sent` and `worker_awaiting_acknowledgement` (the interchange sent, for its CONTRL) |
| `PgReferences` | the worker's `References` | `allocate_flow_reference`: `api.allocate_reference` for the partner and environment of the flow, locked until the transaction ends and given back if it rolls back |
| `PgTokenRepository` | the api's `TokenRepository` (#264) | `api.tokens`: only the SHA-256 of a secret, the api may insert and revoke, nothing else; `revoke` keeps the date of the first revocation |

Every call takes the connection it is given: the one of the job's or the request's transaction.

### The decisions of 2026-12-04 ([`0010`](migrations/0010_decisions_of_2026_12_04.sql))

- `tokens.environments`: where an API token may act (#361), `test`, `production` or both, never
  none. A new token is for test only unless it is given more; the bootstrap token of `.env` and the
  tokens made before are for both. `PgTokenRepository` reads and writes it.
- `validated → acknowledged`: a partner's CONTRL, once read, is done with; it has nothing to map
  or deliver. `@libredi/lifecycle` has the same move.
- `api.replay_message(…, idempotency_key)`: a replay asked again with the same key (a double click,
  a retry of an MCP client) gives back the message it made, even at the same moment; a key used for
  another message is refused (`unique_violation`). The key is kept as the new message's
  `idempotency_key`, unique per environment as at intake. Without a key, each call is a replay.

- Since [`0045`](migrations/0045_replay_what_is_stuck.sql), it also replays two kinds of message that
  nothing could (#680): one that had no flow, with the flow given (`p_flow_id`, one of its partner,
  environment and direction), or none for an acknowledgement that could not be read; and a duplicate
  whose bytes are not those of its original, as when a partner's control references start again,
  once the caller says that its orders are new (`p_new_orders`).

### Documents of a message ([`0015`](migrations/0015_message_documents.sql))

The console shows each document of a message with its EDIFACT tree and its canonical document side
by side (#122), so the worker records both.

- `api.documents.edifact_sha256` is the EDIFACT message as a tree (the JSON of `readMessage`), in
  the archive; `canonical_sha256` (0003) is the canonical document next to it.
- `api.worker_record_documents(message, form, documents)` records one form, `edifact` or
  `canonical`, in order from position 1. Recording the same form again replaces it; a position
  keeps its other form. `PgMessageStore.setDocuments` calls it, in the transaction of the step.
- Inbound, the worker records the trees when it validates the file and the canonical documents
  when the mappings have run. Outbound, it records the canonical documents when it reads the ERP
  file and the trees when the mappings have run. A failed mapping records no output.
- The history keeps each error: `api.transitions.detail.error` holds its code and message, even
  after the message moves on. `api.messages.error` also carries up to 10 issues, with their offset
  in the file, tag, element and component, for the console to point at them.

### Retention ([`0021`](migrations/0021_retention.sql))

The worker applies the [retention policy](../../contracts/retention/README.md) every hour to each
environment (#456, [operations](../../docs/operations.md#retention)); these functions are its part.

- `api.messages.legal_hold`: a message on hold stays, with its files, whatever its age. Setting
  or lifting it writes an audit entry (a trigger on that column only).
- `api.worker_retention_report(environment, policy..., limit)` counts the messages past their
  retention now (a dry run); `api.worker_retention_sweep(...)` (0041, before it
  `worker_retention_apply`) removes up to `limit` of them (1,000
  at most), oldest first, with what cascades from them, and keeps an original while a duplicate of
  it stays (of the message, or of one of its interchanges). The policy comes as a default and
  message types, each with an ISO 8601 duration at least the floor of the environment (`0029`): the
  clock is the database's, so the worker cannot reach a younger message. A
  message's retention counts from `received_at`, in UTC, the longest of its types (its flow's and
  its documents'), the default otherwise, plus the grace of its state (`api.retention_grace`):
  none for `acknowledged` and `duplicate`, 30 days for `failed` and `delivered`, and a message in
  progress never goes. The messages are locked, and their hold and state read again, before they
  go.
- The rows of `api.archive_objects` that nothing refers to any more go in the same transaction,
  and their files to `worker.archive_removals`, which the worker can read and empty but not write.
  `api.worker_archive_removals_due` gives them to the worker an hour later, by batches, locked
  until it has removed the files (`FOR UPDATE SKIP LOCKED`), leaving out a file that something
  refers to again. A new row of `api.archive_objects` cancels the removal of its file in the
  writer's transaction, and is refused at once (`lock_not_available`) while the worker holds it.
  Indexes on every column that refers to an archived file make those checks cheap.
- The queue `worker_retention` carries the sweeps, apart from the alerts of `worker_schedules`.
- Each run that removes something writes one entry in the audit log (`retention.apply`).
- Retention deletes rows in batches, as a pilot needs. Partitioning (question 2 below) would make
  it a `DROP` at a larger scale.

### The sender of an inbound interchange ([`0019`](migrations/0019_sender_refused_audit.sql))

An inbound interchange comes from the partner of its endpoint: before anything reads the file, the
worker checks that its sender (UNB) is one of that partner's identifiers, read through
`api.worker_partner_identifiers` (0017), and fails the message with `SENDER_NOT_PARTNER` otherwise
([validation errors](../../docs/validation-errors.md#sender_not_partner)), as it fails a CONTRL
with `CONTRL_SENDER_NOT_PARTNER` (0017).

- A move to `failed` with either code adds an entry to the audit log (`message.sender-refused`,
  with the transition, the code, the partner and the endpoint), written by a trigger whoever makes
  the move, as for a late delivery (0008).

### What a partner sent ([`0027`](migrations/0027_partner_count.sql))

The api's intake counts the inbound files of a partner since midnight (UTC; until `0054`, below) and
in the last minute, for every file it records (#398). `api.messages.recorded_at` is when the
database recorded a message (`clock_timestamp()` by default, the time of the insert): the count
reads it, not `received_at`, which a connector gives for the files it archived, on the partial index
`messages_partner_recorded` (environment, partner, `recorded_at`; inbound, replays left out). The
messages recorded before the migration have no `recorded_at`: they are not in the index, and not
counted, on the day of the upgrade only. The index is built in the migration's transaction, under
its lock of the table: the api waits meanwhile.

Since [`0054`](migrations/0054_partner_days.sql) (#853), that index counts the last minute only.
What a partner sent since midnight is in its row of `api.partner_days` (the day, the files, the
bytes of the originals), which a trigger on `api.messages` keeps as they are recorded: the intake
reads one row where it read every message of the day, twice for each file. The row is that of the
last day (UTC, by the database's clock) the partner sent something, so the table has one for each
partner at most. It counts from the migration on: on the day of the upgrade, not what was sent
before. Loading many messages of one partner by hand updates its row for each: commit every thousand
or so.

### The floor of retention ([`0029`](migrations/0029_retention_floors.sql))

From the production review of `0021`:

- `api.retention_floors`: the shortest retention of an environment, which only the database
  owner sets, each change written in the audit log (`retention.floor-set`,
  `retention.floor-removed`, with the floor before and after). Without a row, 6 years where
  `is_production`, a day elsewhere.
  `api.worker_retention_sweep` refuses a policy under it, whatever the worker passes: each
  duration must have the form of `contracts/retention` (a whole number of years, months or days)
  and keep to the floor from any day of reception (a month from the 31st is shorter than from the
  1st), and a policy has 200 message types at most. `api.worker_retention_floor_check` gives the
  same answer, so that the worker says so before a sweep and removes no message; the files
  already planned for removal still go.
- `api.set_legal_hold(environment, message, hold, actor kind, actor)` sets or lifts a hold for the
  api, which may not update the column itself; the audit entry names that person, as the api
  says, and the role that called (`details.role`). An operator's `UPDATE` is still audited, under
  its database role.
- A policy without a default is compared on the types it names only.

### The lists of the api at volume ([`0039`](migrations/0039_lists_at_volume.sql))

What `GET /messages` and `GET /audit` need to read a few pages of tables of millions of rows, whatever
they look for ([the measures](../../docs/performance.md#the-database-at-a-year-of-production-2027-01-01)).

- `api.messages`: an index in the order of the list (`received_at`, then `id`) for an environment,
  for a partner, for the failed messages and for the duplicates; and one of the groups of three
  letters of the file names (`pg_trgm`, in the schema `extensions` unless the database had it
  already), for a search of any part of them.
- `api.messages_in_progress` has the messages between their reception and the end of their processing
  (`received`, `parsed`, `validated`, `mapped`): a few rows, for a list, a gauge or a sweep that looks
  for them without reading `api.messages`. Triggers of `api.messages` write it, whoever makes the move.
- A failed message has an error, and only a failed one (`messages_failed_error`): the index of the
  failed messages relies on it, since none may have `state` (below). A move to `failed` that gives no
  error gets the code `UNKNOWN`. That move writes to every index, as does one to `duplicate`: two
  messages in a hundred.
- `api.audit_log`: an index by action, token, environment and channel, each in the order of the ids.

### The messages that alert ([`0051`](migrations/0051_alerts_at_volume.sql))

`api.alert_messages` gives the messages of an environment that need a person: failed, in a step for
too long, or sent and not acknowledged. It is the one definition for the worker's sweep
(`api.worker_alert_messages`, which adds the reference) and for the console's list (#698), and it
starts from what waits, never from all the messages of the period: the index of the failed ones,
`api.messages_in_progress`, and `api.interchanges.acknowledgement_awaited_since`, which a trigger sets
when a message is delivered and clears when it moves on. With a limit, it gives the oldest of each kind.

### Retention at volume ([`0041`](migrations/0041_retention_at_volume.sql))

- `api.worker_retention_sweep` replaces `api.worker_retention_apply`, with the same rules: it
  reads the messages past their retention in the order of reception and stops at the limit, and
  with `p_continue` goes on from where the job before stopped (`worker.retention_progress`). The
  former stays for a worker of the version before.
- `api.messages.replay` says that a message is a replay, for good (#683): its original may go
  before it, and `replay_of` with it. The rule on equal contents and the one on the mapping
  versions of a replay read this column; they read `replay_of` before, and stopped retention at
  the first message that a younger one replays.
- `messages_held`, a partial index, has the messages on legal hold.

### Inbound interchanges received again ([`0031`](migrations/0031_inbound_interchanges.sql))

The second duplicate key of ADR 5, for inbound files (#556): the same interchange (environment,
sender, recipient and control reference of its UNB) is processed once, in whatever file it comes.
The intake checks the content only; the worker claims the interchanges of a file once it has
validated it, in the transaction of the step.

- `api.worker_claim_interchanges(message, interchanges)` inserts them into `api.interchanges`,
  whose unique index of 0008 makes one original of each key, and gives back those an original
  holds already, with the original's message. It claims all or none: a file that also repeats an
  interchange, or holds one twice, claims nothing, so that its new interchanges stay free. Two
  copies claimed at the same moment wait for each other on the index. A replay claims what no
  message of its file holds ([`0049`](migrations/0049_replays_claim.sql)): after an original refused
  before its claim, it claims as an original does, and is a duplicate of a copy that came first.
  Otherwise its interchanges are marked as a replay's (0008), outside the index: it processes again,
  on purpose, those its file holds, or those of a duplicate that somebody found to be new.
- `api.worker_mark_duplicate(message, component, original)` moves a received message to
  `duplicate` of its original, which `api.try_transition` cannot say. The move adds an entry to the
  audit log (`message.duplicate-interchange`, with the original, the partner and the endpoint).

### A sender one partner only may own ([`0034`](migrations/0034_sender_partners.sql))

An identifier recorded without a qualifier takes any, so two partners of an environment with the
same value, one qualifier or none, could each pass for the other. The api refuses to register such
a pair (#485), and takes the partners of an environment one registration at a time (an advisory
lock of the transaction). For identifiers recorded before, the worker counts, for each sender, the
partners that could own it with `api.worker_sender_partners(environment, value, qualifier)`: a
count, never who they are. More than one fails the file with `SENDER_AMBIGUOUS` (a CONTRL with
`CONTRL_SENDER_AMBIGUOUS`), audited as a refused sender: the trigger of 0019 takes both codes.

- The function is granted to `libredi_worker` only. A later migration that narrows the roles must
  keep it: `src/schema.test.ts` fails if any `api.worker_*` function is no longer the worker's, or
  is anyone's.
- `scripts/upgrade-checks/senders.sql` lists, before the upgrade, the identifiers that name two
  partners ([checks before an upgrade](../../docs/upgrades.md#checks-before-an-upgrade)).

### The turns of the connectors' sources ([`0035`](migrations/0035_connectors_turns.sql))

`connectors.turns` says when each source the connectors look at again and again (a partner's server
or mailbox, a folder, the sweep of the SFTP gateway) is due next, for every replica: an endpoint
polled every five minutes is, whatever the number of replicas
([scaling](../../docs/scaling.md#who-polls-an-endpoint)). One row for each source, updated at each
turn on half-empty pages (HOT). Who works now is not in the table: it is an advisory lock, which
PostgreSQL frees with the connection of a replica that dies.

### The rights the api uses ([`0040`](migrations/0040_rights_in_use.sql))

The api's role keeps what its code writes, and no other right. What it no longer may:

- change a message once recorded (its file, its flow, its partner), as the worker reads them at each
  step;
- add interchanges, documents or files of a message, which are the worker's;
- change the id, the environment or the creation date of a partner or of a mapping;
- create a counter of references, or change its prefix or its width: an operator does it as the
  owner ([disaster recovery](../../docs/disaster-recovery.md));
- change an identifier of a partner or a mapping of a flow in place: it replaces them whole;
- choose the id or the time of an entry of the audit log, or write one in the name of a service. A
  row-level policy refuses `actor_kind = 'service'` from the api's role, and a constraint refuses it
  for a replay, whose author `api.replay_message` takes from its caller. The triggers and functions
  that record the entries of the services run as the owner of the table, which the policy does not
  bind. Who the user or the token is stays the api's word.

`src/schema.test.ts` holds the whole list of what the api's role may write in the three schemas,
with the code that needs each right, and of the functions that run as their owner for it. A grant
that no code uses fails it, so a later migration adds its own line there.

### The queues at volume ([`0043`](migrations/0043_queue_claims.sql))

- **`api.prepare_queue(queue)`** makes a queue ready for the claims of its consumer
  (`packages/queue/src/claims.ts` and the connectors): two partial indexes on
  `(group, vt)`, one for the jobs never read (`last_read_at IS NULL`) and one for the jobs read
  before, in place of pgmq's index on `vt`, and autovacuum from 1,000 dead rows, whatever waits in
  the queue. **A migration that creates a queue calls it after `pgmq.create`**, except for a
  dead-letter queue; `src/queues.test.ts` fails otherwise. It is the migrations' alone.
- **`api.notify_queue_listeners()`** replaces pgmq's trigger function on the queues whose consumers
  are woken (0013). pgmq's locked the one row of the queue in `pgmq.notify_insert_throttle` from the
  first job sent to the end of the sender's transaction: with 8 senders whose transactions went on
  for 200 ms after the send, 4.9 transactions per second instead of 39. It now runs at the end of the
  transaction, and skips the row when another sender is committing with it. So a job whose
  transaction lasted is notified when it commits, not when it was sent. The table is `UNLOGGED`, and
  a crash empties it: the trigger puts back the row of its queue, without which pgmq's notified no
  one again (#699). A sender uses READ COMMITTED, the default: at a stricter level, a row updated
  since its snapshot fails its commit, as it failed the send before.

### The state of a queue ([`0046`](migrations/0046_queue_state.sql))

`api.queue_state(queue, cap, group)` says how many jobs of a queue are ready, and how long the one
ready the longest has waited, for the whole queue or one group of it (#811). The services read it
through `queueState` of `packages/queue`: the gauges of the worker and of the connectors, and a
producer that must slow down. It runs with the rights of its owner, so that a service that may only
send to a queue learns how long it is: numbers, never a job nor whose they are. It counts up to its
cap, and never reads the table whole, whatever the statistics say. The connectors, which have no
access to `api`, call `connectors.queue_state(queue, cap)`.

### Dead letters by the thousand ([`0052`](migrations/0052_dead_letters.sql))

Functions for the operator, which `scripts/dead-letters.sh` runs as the owner; no service may call
them. `api.letter_fate(queue, job, reason)` decides in one place what may be done with a letter, from
what became of its message. `api.dead_letters` counts them by fate, group and kind of error,
`api.redrive_letters` sends back those that wait, and `api.purge_letters` removes the old ones that
nobody needs. Each call is one transaction of 10,000 letters at most, and says where the next one
goes on, with an entry in the audit log. None sends back the job of a message delivered or replayed
since, nor, unless the letter is named, a mail that may have arrived or an alert; nor removes, unless
it is named, the letter of a job still to be done. A delivery is judged by its own file: one of no
output of the message is a CONTRL, which waits whatever became of the message it answers. Of a file
replayed more than once, only the delivery of the newest message waits.

### The certificates of the AS2 gateway ([`0053`](migrations/0053_as2.sql))

`api.as2_certificates` holds the certificates of each AS2 identifier of each environment, ours with
their private key, sealed ([contracts/secrets](../../contracts/secrets/README.md)). Two at most for
an identifier: the current one, and the one that comes or goes during a rotation. Two exclusion
constraints, checked at the end of each statement, say so whatever the code does.

- The api adds a certificate through `api.add_as2_certificate`, exchanges the two through
  `api.promote_as2_certificate`, and removes one through `api.delete_as2_certificate`, one at a
  time for an identifier; it cannot read a sealed key.
- The connectors read what the gateway needs through the functions of schema `connectors`.
  `as2_revision()`, a digest of what they are given, tells them whether anything changed, so that
  they read the rest only then.
- `as2_endpoints_one_pair`: two endpoints in use never have the same pair of identifiers, either way
  round, in one environment or in two, as a message names nothing else.
- `api.output_files.receipt` keeps what a partner answered to a file, written by the worker through
  `api.worker_record_receipt`. Its constraint is `NOT VALID`: the rows before it have no receipt,
  and the migration does not read the table.

### Files that nothing ever referred to ([`0055`](migrations/0055_archive_orphans.sql))

Retention removes a file of the archive once its row leaves `api.archive_objects` (0021); a file
that never had a row (refused by the intake after the connectors stored it, left by a job that rolled
back, the text of an alert) stayed for good (#826). At each sweep, the worker lists the next part of
the archive and gives `api.worker_archive_orphans(environment, files, stored, apply)` what it finds:
it answers the files last stored over 30 days ago that nothing knows and, with `apply`, plans their
removal in `worker.archive_removals`, with an entry in the audit log (`retention.orphans`). From
there they go as any other: an hour later, asked about once more.

- **A database that was restored has forgotten the files received since its backup**, which look the
  same and are the only trace of what was lost. `api.worker_archive_watch(parts)` notes each sweep in
  `worker.archive_watch`, and gives the part to look at (and where to go on in it, when
  `api.worker_archive_watch_stopped` noted that the sweep before had no time for the whole). When the
  last sweep is over 90 minutes old (the worker was stopped, or the database comes from a backup),
  or was noted on another server or timeline or in another table (a recovery, a dump restored), the
  time between the two goes to `worker.archive_blind_times`, and no file stored then is ever removed
  here. Nor is any stored before the first sweep.
- **The archive has to be this database's alone.** `api.worker_installation()` is a random id, drawn
  by the migration, that the worker leaves in the archive (the folder `databases`). While there are
  two, no worker removes a file from it: each would take those that only the other knows.
- **A delivery refers to its file too**: the text of an alert has no row. Files named by a job of
  `connectors_deliver` or by a letter of its dead-letter queue (`api.files_to_deliver()`) are not
  orphans, and `api.worker_archive_removals_due` keeps one that a delivery names again. It gives the
  time of each plan too: the worker drops the plan of a file that was stored again since, which a
  restored database may have from its backup without what came after.
- When a file was last stored is the worker's word, from the archive: the database does not know.

## What the load test of PR #201 changed

The exploratory load test (`docs/research/pgmq-load-test.md`, draft PR #201) measured a throwaway
schema with the same write pattern. Its findings shaped these choices:

| Finding | In this schema |
| --- | --- |
| `messages` updates were 98 % HOT, because no index is on `state` (finding 6, question 8) | No index has `state` or `updated_at`, even as a predicate (a partial index on `state = 'failed'` made every update non-HOT, as the review measured), and `fillfactor` is 80 so that each page has room. A test measures it: four steps, four HOT updates. Failed messages are found by their error, and those in progress in a table of their own (0039) |
| Commits, not CPU, are the cost: 7 write commits per message (finding 3, questions 1 to 3) | One `record_transition` call per step makes the update, the history row and the check one statement, sent with the job in the caller's transaction. How many steps are durable jobs is the worker's design |
| The content-hash unique index is probably the costliest of `messages` (question 5) | Kept: ADR 5 asks for it and #77 for constraints. It is partial (originals only) and the hash is stored once in `archive_objects` as `bytea` (32 bytes, not 64 characters of hex). Measuring it is listed below |
| Foreign keys cost a row lock per child insert, about 0.25 KB of WAL per message (question 6) | Kept: correctness first, at a measured small cost. `transitions` has one foreign key to `messages` and one to the moves table |
| `transitions` grows by five rows per message (question 4) | Insert-only, with a BRIN index on time for range scans and retention at a few pages per million rows. Not partitioned yet (below) |
| pgmq archives keep every payload forever (finding 4, question 4) | Not decided here: queues are created by later migrations, which choose `archive` or `delete` and retention |
| Autovacuum kept the queues bounded with defaults (finding 5, question 9) | No per-table settings yet: none is justified by a measurement on this schema |

Two writes are added compared with the fixture of the load test: an `interchanges` row and a
`documents` row per message (more for a file of several documents). They hold the duplicate key
and the numbered reference, which the fixture kept on `messages`; one more statement at parse time.

## Open questions for the founder

1. **What a message is.** Here a message is a file, its interchanges and documents are rows
   under it, and it goes through the states as one unit (which matches CONTRL at interchange
   level). The alternative is one message per document, with a file record above: finer replay
   and errors, more rows and transitions per file.
2. **Partitioning.** `messages`, `transitions` and `audit_log` grow without end. Partitioning by
   month makes retention a `DROP` instead of mass deletes, but a partitioned table cannot have a
   unique index without the partition key, which the duplicate indexes would need. Measured on a
   year of 2 million messages, **retention does not call for it**: a job removes 1,000 messages in
   about a second, while the lists read the same pages, and autovacuum follows
   ([performance](../../docs/performance.md#the-database-at-a-year-of-production-2027-01-01)).
   What is left to decide is `audit_log`: an entry for each file received, 2.5 million in the
   year, 1.8 GB with its indexes, kept for ever by design. It has no unique index but its key, so
   it can be partitioned by month on its own, if a retention of the entries of files received and
   of MCP calls is wanted.
3. **Multi-tenancy.** There is no tenant column: an instance is one customer, as the hosted offer
   (M10) was planned with row-level security later. Adding a tenant to every table later is a
   large migration; adding it now costs a column on each row.
4. **Who runs the migrations**: the api at startup (simple, one less container) or a one-shot
   `migrate` service in Compose that the others wait for (clearer rights: the services' login
   roles would then not need to create roles).
5. **Measure before tuning**: re-run the load test on this schema (with `record_transition` and the
   duplicate indexes) on the target PostgreSQL, then decide fillfactor and whether the content-hash
   index stays unique. Autovacuum per table is measured: its defaults keep up with a sweep, and old
   statistics change no plan (same page).
6. **Managed PostgreSQL**: creating roles needs `CREATEROLE`, which some managed offers restrict,
   and pgmq must be installable there (the load test verified it on the image only).

## A database of a year

`pnpm --filter @libredi/db seed` fills a scratch database with a year of invented traffic, through
the real schema, to read the plans and times of queries on large tables
([performance](../../docs/performance.md)) or to try a migration at that size:

```bash
LIBREDI_DATABASE_URL=postgres://libredi:...@localhost:5432/scratch \
  pnpm --filter @libredi/db seed --messages 2200000
```

- It applies the migrations, then writes 200 partners in each environment with their endpoints,
  flows and mappings, and the messages received over 365 days up to now (`--days`, `--partners`,
  `--until`), with their moves, interchanges, documents, outputs and when each was delivered, the
  rows of the archive (no file is written), the alerts sent and acknowledged, dead letters, and
  the audit log. Left empty: `api.deliveries`, `api.message_files` with the acknowledgements
  (`api.acknowledgements`), and the interchange of a document.
- The proportions are those of a busy installation: office days, with a batch at night; the first
  partner has a fifth of the traffic and the first ten half of it; 1 message in 20 in `test`; half
  of the messages inbound, a third outbound, a sixth the CONTRL of half of those; 2 % fail and a
  third of these are replayed; 1 % or less repeat a file or an interchange; 1 message in 10 holds
  several documents. Retention has run: of the oldest twelfth of the year (the oldest three
  quarters in `test`), only what its grace period keeps is left, so that 2.2 million messages
  received leave about 2.1 million.
- The same options, `--until` included, give the same rows (`--seed` gives others): what is drawn
  comes from a hash of the message's number, never from `random()`.
- Each day is a transaction. A run that stops, or is told to (`--stop-after`, in minutes), goes on
  from there when it is run again with the same options; a day cut in the middle is filled again,
  and only the numbers of the sequences then differ.
- It needs the owner of the image of `infra/postgres` (a superuser): the triggers and foreign keys
  are off while it writes, and every foreign key is checked at the end. It refuses a database in
  use (one that has a partner, an endpoint, a message, a token or an audit entry it did not write)
  before it changes anything there. What it keeps for itself is in a schema `seed`, which no
  installation has.

## Tests

`pnpm --filter @libredi/db test` reads the migrations; the tests that need PostgreSQL run when
`LIBREDI_TEST_DATABASE_URL` names a database whose role may create databases and roles, and are
skipped otherwise. `scripts/test-database.sh` starts one from the image of `infra/postgres` (with
pgmq), runs them, and removes it; the CI runs it when the database or the image changes. Each test
works in a database of its own, copied from a template.

- **An upgrade that is stopped** (`src/migrate-failures.test.ts`): a runner killed at its first
  migration, in the middle and just before the end leaves a database of the first release as it
  was, and the next run goes through, without waiting for the work of the one that is gone; the
  same when PostgreSQL closes the connection, or when the last migration fails; a migration that
  commits is not recorded; an upgrade that meets a lock is tried again; one that would hold a large
  table for long is refused, and planned without a change.
- **Migrations**: an empty database gets all of them, then a second run applies nothing; 8 runners
  started at once apply each migration once; a failing migration leaves nothing and can be fixed;
  a changed or misnumbered migration is refused, and so is the database of a newer release; a
  migration that waits for a lock gives up and leaves nothing.
- **The linter**: each rule refuses a sample and accepts its other form, the migrations of the
  package have nothing unexplained, and PostgreSQL agrees on what reads or rewrites a large table
  (above); no `SECURITY DEFINER` function is open to everyone or without its `search_path`, and
  each queue has one service that reads it.
- **Constraints and privileges**: one original per content and per interchange reference, with
  duplicates recorded, the same bytes from two partners, a message without a partner, an interchange
  that claims another environment; a partner, its name and identifiers per environment, and an
  identifier, endpoint, flow, counter or message that points to the partner of another environment;
  a message that would enter beyond `received`; the HOT updates of four steps, measured; the whole
  lifecycle through `record_transition` (as its owner), a move the lifecycle does not have, a message
  no longer in the expected state, the error kept and cleared by a late delivery; the worker cannot
  read the tables of the api, the api cannot change a state directly, write a transition, move a
  counter back or change an audit entry, no service writes in `public` or another service's schema;
  a queue created by a migration used by the services it was granted to, and refused to the others;
  a promoted mapping version frozen.
- **Outbox**: a move and its job in one call; a move that sends a job refused without it, and the
  reverse; a job about another message refused, with nothing sent; and a fast-check property with
  several workers at once, faults (stale state, wrong message, rollback): the jobs of the queue
  are exactly the moves that committed, and a message moves once.
- **Schedules**: due and not due, one job after a long stop and the grid kept, a daily schedule
  in UTC, schedules refused (both or neither of `every` and `daily_at`, too frequent), and a
  fast-check property: 2 to 6 replicas calling at the same moments send exactly the jobs one
  replica alone would.
- **Replay**: outputs numbered and linked, a delivery retried with its key, a replay as a new
  message linked to its original with the versions chosen and its audit entry, the original
  unchanged, versions refused (wrong order, too few, unknown, a draft in production), a message
  still in progress refused, the worker refused, a second replay, and the interchanges of the
  replay of an original that holds them outside the reference key, while those of an outbound one
  stay under it (the worker's tests have the replays that claim); the late
  delivery of a failed message, with its entry in the audit log; a replay asked twice with its
  key, also at the same moment, and the key refused for another message; a CONTRL acknowledged.
- **Numbering**: a [fast-check](https://fast-check.dev) property runs up to 40 transactions at once
  on 8 connections, for two partners and both kinds of counter, each allocating as the worker,
  holding the counter a few milliseconds, then committing or rolling back: the committed references
  are 1 to n with no gap and no repeat, and the counter says n + 1. Also the prefix and width, and a
  number that does not fit.

### The flows of the worker ([`0020`](migrations/0020_worker_flows.sql))

- `api.worker_flow(flow, versions)` gives the worker, and only it, a flow as stored: its columns,
  its settings, the names of its endpoints, and its mapping versions in order, or those given
  (a replay's), in the order given (#452).
- It also says whether another partner's files go where the flow's go
  ([`0036`](migrations/0036_delivery_names.sql), #608): `destination_shared` for the interchanges of
  an outbound flow, `acknowledgements_shared` for the CONTRLs of an inbound one. References are
  numbered per partner, so the worker then adds the message id to the file names. Two counters whose
  prefixes differ, neither starting with the other, never give the same reference, and share
  nothing. A disabled flow counts: the files it sent may still be in the folder. A change of a
  counter's prefix notifies the workers too; a number taken does not.
- A statement trigger on `environments`, `endpoints`, `mappings`, `mapping_versions`, `flows` and
  `flow_mappings` notifies `libredi_configuration` when a change commits: each worker forgets the
  flows it keeps.

### Acknowledgements in any order ([`0037`](migrations/0037_acknowledgement_order.sql))

- `api.worker_sent_interchanges(environment, partner, references)` gives the messages whose
  interchange a CONTRL names, whatever their state, with the error code of a failed one (#607), and
  locks them in the order of their ids. `api.worker_awaiting_acknowledgement_of` (0017), delivered
  messages only, stays for the workers of the version before.
- `api.worker_earlier_readings(message)` gives how the other messages of a replay's file left
  `received` (#606), and locks the first of them until the transaction ends.

### What became of each acknowledgement ([`0038`](migrations/0038_acknowledgements.sql))

- **Asked or not** (#653): `interchanges.acknowledgement_requested` says whether an interchange sent
  asked for a CONTRL (null: sent before the migration, or by an older worker during an upgrade).
  `acknowledgement_awaited_since` is set while its message is `delivered`, by a trigger on
  `transitions`, and its partial index holds only what is outstanding: counting it does not read
  the history.
- **`acknowledgements`**: one row for each CONTRL sent (`acknowledgement-sent`, on the message
  received) or read (`acknowledgement-received`, on the message sent), with its outcome, its file (a
  row of `message_files`, so that retention keeps it as long as that message and removes it then)
  and, for one sent, what became of its delivery. An interchange received has one CONTRL at most: a
  unique index refuses a second.
- The worker writes through `api.worker_record_acknowledgements_sent`,
  `api.worker_acknowledgement_result` and `api.worker_record_acknowledgements_received`, which takes
  the messages sent to the partner of the CONTRL only. The api reads the table.

### Sending an acknowledgement again ([`0048`](migrations/0048_resend_acknowledgement.sql))

`api.resend_acknowledgement(environment, message, sha256)`, for the api only, puts the job of a CONTRL
whose delivery was given up back from `connectors_deliver_dlq` into `connectors_deliver`, as it was:
the partner gets the same file, under the same name and reference. The CONTRL is then on its way
again. In one transaction, with its row locked: of two calls at the same moment, one sends it.

### The flow that reads a file ([`0050`](migrations/0050_flow_of_the_message.sql))

- `api.worker_route_message(message, type, version, association code)` gives a received inbound
  message the flow that reads what its file holds, and returns it (#679): an enabled flow of its
  partner, for the files of its endpoint or of any, of that type and version, and of several the one
  of the association assigned code. The intake, which does not read the files, gave it the first flow
  of its endpoint. When no flow reads it, the message keeps the one it has. The worker calls it once
  it has read the UNH of the first message, in the transaction of the step.

### The parties of a message ([`0025`](migrations/0025_party_check_audit.sql))

- A move to `failed` with `MISSING_PARTY` or `UNEXPECTED_PARTY` (the flow's expected parties,
  `settings.parties`) writes `message.parties-refused` in `api.audit_log`, whoever records it: a
  trigger on `api.transitions`, as for a refused sender (0019). Ids and the code only.
