# Failure modes

What each service of Libredi does when something it depends on fails: refuses, hangs, answers
slowly, cuts the connection, answers nonsense, or stays down for an hour or a weekend. For the
operator who sees one of these, and for whoever changes a call to a dependency: a new call needs its
row here, and its test.

The page covers the api, the worker, the translator, the connectors, and what calls the api. The MCP
server, the console and the command line follow for the rest (their own pages say what they do today:
[remote MCP server](mcp-remote.md), [console](console.md)).

## The rules

1. **Nothing waits for ever.** Every call has a time limit, chosen on purpose and written below.
2. **An outage gives up no message.** A job that fails because what it needs is down waits for it,
   and is not counted as an attempt; it is given up only for what may be its own failures, or after
   three days.
3. **Only what is safe to repeat is repeated**: jobs, whose effects commit once with their removal
   from the queue ([ADR 12](adr/0012-message-flow-between-services.md)), and requests with an
   `Idempotency-Key`. Repeats are spaced, with some chance in the delay so that they do not all come
   back together.
4. **What fails is left alone for a while**, so that it does not hold the work that does not need it.
5. **A process that cannot go on stops**, says why on one line, and is started again by Docker. What
   it held half done is undone by PostgreSQL, and done again by the next one.

## The time limits

| Call | Limit | Then |
| --- | --- | --- |
| Opening a connection to PostgreSQL, or waiting for a free one of a pool | 10 s | The request gets a 503; the worker stops |
| A statement of the api | `LIBREDI_API_ROUTE_TIMEOUT_MS` (30 s) | PostgreSQL cancels it; the request gets a 503 |
| A statement of a worker's job | 60 s; 4 minutes for the alert and retention sweeps | PostgreSQL cancels it; the job is tried again |
| A heartbeat of a lease, the scheduler | 10 s | Tried again; three heartbeats missed end the job, which another worker takes |
| PostgreSQL itself says nothing | 5 s more than the statement's limit | The connection is closed, never used again |
| A connection that is silent (a LISTEN, a statement under way) | about 20 s without an answer to TCP keepalive | The connection is lost |
| A transaction left open with no statement | 4 minutes for the api, 6 for the worker | PostgreSQL ends the session and gives its locks back |
| A mapping asked of the translator | 30 s | The message waits for the translator |
| A job of the worker | 5 minutes, then 10 s to stop | The job alone is tried again; a job that does not stop ends the process |
| A statement of the connectors | 30 s, and 5 s more for PostgreSQL to say that it cancelled it | The poll or the job fails, and the connection is closed |
| A partner's server, a mail server or a webhook receiver that is silent | The endpoint's `timeout` (30 s) for the connection, the login (twice that for FTP), then each read and write | The poll or the delivery fails, and is tried again |
| A poll of an endpoint; a delivery | 10 minutes; 15 minutes, whatever the server sends meanwhile | The same |
| A mail sent | 5 minutes, and a second more for each 100 KiB; then 10 minutes for the last answer of its server | The same; without that last answer, it is not sent again (`UNCONFIRMED`) |
| The api, from the connectors | 60 s, the calls made again included | The file stays at its source until the next poll |
| Starting without PostgreSQL | 5 minutes, tried again every 10 s at most | The process ends, and is started again |
| Closing a service | 12 s for what it has in hand, 18 s in all ([stopping](operations.md#stopping-and-starting)) | Jobs go back to their queue, requests get a 503, the process ends |

## The api

| What fails | How | What the api does | What you see | Test |
| --- | --- | --- | --- | --- |
| PostgreSQL | Refuses connections, restarts, has no free connection, has a full disk, resets | 503 with `Retry-After` (5 to 15 s), never a 500 or a 401. A change may have been recorded when only its answer was lost: the detail says so, and the same `Idempotency-Key` gives the first answer back. The pool drops the broken connection, and the next request opens another | `request refused: a dependency is unavailable`, with `dependency: "database"` and the `fault` (`unreachable`, `lost`, `timeout`, `exhausted`) | `services/api/src/unavailable.test.ts`, `packages/db/src/connection.test.ts` |
| PostgreSQL | Hangs, or the network drops what is sent | The same, at the limits above. `/healthz` and `/readyz` still answer: `/readyz` runs a statement on the api's own connections, once a second at most, and says `not_ready` after 2 s without an answer, also when every connection is busy | The same, `fault: "timeout"` | The same |
| PostgreSQL | Is down when the api starts | It waits for it, 5 minutes at most, and its container is not healthy meanwhile. A refused password or a missing database is said at once: it does not pass by itself | `waiting for the database to start`, every 30 s; then `the database answers: the start goes on`, or `cannot start`, `the database cannot be used (unreachable)` | `services/api/src/shutdown.process.test.ts`, `packages/service-kit/src/startup.test.ts` |
| The archive | Full disk, read only, a disk error | 503 with `Retry-After`, and nothing is recorded: the bytes are written before the message | `dependency: "archive"`, and the system's code in `fault` (`ENOSPC`, `EROFS`, `EIO`); `LibrediStorageAlmostFull` before that | `services/api/src/unavailable.test.ts` |
| The translator (the fixtures of a promotion) | Refuses, hangs, answers 503 or nonsense | Three tries of 10 s at most, then 503: nothing is promoted, and the answer says why | `request refused` | `services/api/src/configuration/translator.test.ts` |
| The connectors (a connection test) | Refuse, hang, answer something else | 503 after 12 s at most, with what to check | `request refused` | `services/api/src/connectors/endpoint-test.test.ts` |

## The worker

| What fails | How | What the worker does | What you see | Test |
| --- | --- | --- | --- | --- |
| PostgreSQL | Refuses, restarts, hangs, cuts the connection | The replica stops and is started again until the database answers. The jobs in hand roll back, and are read again when their lease ends (a minute at most) | `the database cannot be used: the worker stops, and is started again until it can`, with the `fault` | `services/worker/src/runtime/start-failure.test.ts`, `scripts/chaos-queue.sh` |
| PostgreSQL | Is down when the worker starts | It waits for it, as the api does | `waiting for the database to start` | `packages/service-kit/src/startup.test.ts` |
| PostgreSQL | Only the notifications are lost | The queues are polled every second until they are back; the flows are read again every minute | `notifications lost: polling until they are back` | `services/worker/src/runtime/wakeup.test.ts` |
| PostgreSQL | Takes longer than a statement's limit, or a lock is held for as long | The job is rolled back and tried again, its attempt counted | The job's line, `"result":"retry"`, `"errorCode":"57014"` | `packages/queue/src/queue.test.ts` |
| The translator | Is stopped, hangs, or something answers 408, 429, 502, 503 or 504 in its place | The files are still read, checked and acknowledged; the messages wait at `validated`, and are tried again after as long as the outage has lasted, 5 minutes at most: seconds after a restart, whatever the age of the backlog. After five failures in a row the worker leaves the translator alone for 5 s, then twice as long each time, a minute at most, and asks it once to see whether it is back: a translator that hangs does not hold the worker | `the translator keeps failing`, then `the translator works again`; `jobs wait for something`, `"errorName":"TranslatorUnavailable"`; `LibrediMessagesWaiting`, `LibrediDependencyUnavailable` | `services/worker/src/pipeline/failures.test.ts`, `packages/service-kit/src/circuit.test.ts` |
| The translator | Has as many calls as it takes (503 `overloaded`) | It works, at its capacity: the calls of the worker wait together, for a tenth of a second at first, longer while nothing is mapped, then are made again. After a minute, the message comes back in seconds, without spending an attempt. The translator is never left alone for that | `jobs wait for something`, `"errorName":"TranslatorBusy"`: give it more replicas, or the worker a lower `LIBREDI_WORKER_CONCURRENCY` | `services/worker/src/pipeline/failures.test.ts` |
| The translator | Cuts the call, or does not answer it in 30 s although it answers its health check | The document may be the cause, so the attempt counts: that message is tried 16 times over about 50 minutes, then fails with `PROCESSING_STOPPED`. Five in a row also make the worker leave the translator alone, as above | `"errorName":"TranslatorInterrupted"` | `services/worker/src/pipeline/failures.test.ts` |
| The translator | Answers 500, or something that is not an answer, for a document | The same 16 attempts for that message; the calls for the others go on | `"result":"retry"`, then an alert on the failed message | The same |
| The translator | Is of an earlier release, and does not say that it checked the canonical document it gave | The messages wait until it is upgraded: no unchecked document goes on | `"errorName":"TranslatorUnavailable"`, which says so | `services/worker/src/runtime/translator.test.ts` |
| The translator | Does not see the files of the worker | The messages wait until the two share one folder | `"errorName":"ArchiveNotShared"`; `LibrediMessagesWaiting` | The same |
| The archive | Full disk, read only, a disk error, a folder it may not use | The messages wait in the same way, however long it lasts, and go on by themselves once it works | `"errorName":"ArchiveUnavailable"` with the system's code; `LibrediMessagesWaiting`, `LibrediStorageFilling` | The same |
| The archive | Its folder is not mounted: it holds nothing | The same: an archive without a single file has not lost one of them | `"errorCode":"ARCHIVE_EMPTY"` | `services/worker/src/runtime/archive.test.ts` |
| The archive | A file of a message is missing, damaged, or cannot be read while others can (a bad sector, a file restored with another owner) | The message fails at the third attempt, about 15 s later, with `ARCHIVE_FILE_MISSING` or `ARCHIVE_FILE_DAMAGED`; the others go on | The error of the message: restore the archive from a [backup](backup.md), then replay the message | `services/worker/src/pipeline/failures.test.ts` |
| A job | Takes longer than 5 minutes | It is told to stop, rolled back, and tried again; the other jobs of the replica go on | `"errorName":"JobTooLongError"` | `packages/queue/src/unavailable.test.ts` |
| The worker itself | Is told to stop with jobs in hand | They have 12 s to end. One that has not is told to stop, rolled back and handed back at once, with no attempt spent | `the jobs in hand take too long: handed back`, `"result":"released"` | `services/worker/src/runtime/runtime.test.ts`, `packages/queue/src/queue.test.ts` |
| The worker itself | Is killed, or freezes | Its jobs are read by another replica once their lease ends; PostgreSQL ends a frozen session and its locks within 6 minutes | `LibrediServiceDown` when no replica is left | `packages/queue/src/leases.test.ts` |
| Its configuration files | `alerts.json` or `retention.json` cannot be used | It does not start, and says which line is wrong | One `error` line with the reason | `services/worker/src/runtime/start-failure.test.ts` |
| The clock of the machine | Jumps | Leases and delays follow the clock of PostgreSQL alone, and the circuit a clock that never jumps | Nothing | `packages/queue/src/postgres.test.ts` |
| The clock of PostgreSQL | Goes back by an hour | The jobs sent before wait for an hour, then go on; nothing is lost or repeated | Messages that stay `received`, then `LibrediMessagesStuck` | `packages/queue/src/postgres.test.ts` |

## The translator

It holds nothing between two requests: a translator that is restarted loses the calls under way, and
the worker makes them again.

| What fails | How | What the translator does | Test |
| --- | --- | --- | --- |
| The archive | Does not give or take files | 503 `archive-unavailable`: the message waits | `services/translator/src/mappings.test.ts` |
| The archive | Has no such file, or holds it damaged | 404 `archive-object-not-found`, 500 `archive-corrupted`: the worker looks at the file itself, and the message fails if it is lost | `services/translator/src/mappings.test.ts` |
| A mapping | Runs for ever, or fills the memory | Its worker process is stopped and replaced: 422 `TIMEOUT` or `OUT_OF_MEMORY` for that document | `packages/mapping/src/pool.test.ts` |

## The connectors

A poll that fails leaves the files where they are, and the next one takes them; a delivery that fails
is a job of a queue, which is tried again. An endpoint has its own poller, and its own places among
the deliveries (`deliver.perEndpoint`), so that one that hangs holds none of the others. More in
[connectors](connectors.md#when-a-partners-server-misbehaves).

| What fails | How | What the connectors do | What you see | Test |
| --- | --- | --- | --- | --- |
| A partner's SFTP or FTP server, a mail server, a webhook receiver, the api | Refuses, resets, closes at once, accepts and says nothing, answers something else, or sends a byte now and then for ever | The call ends in the times above, whatever the server sends, and is never taken for a refusal of the file | `poll failed` or `job will be tried again`, with the kind of error; `libredi_connector_poll_errors_total` | `services/connectors/internal/outages/outages_test.go` |
| A partner's server | Cuts a file in the middle | Nothing is stored or delivered; an upload leaves no file under its final name | The same | `services/connectors/internal/remote/resilience_test.go` |
| A partner's server, a file | Leads to a bug of the connectors: an answer or a file that the code or a library did not expect | That poll, file, mail, delivery or request fails, and everything else goes on. A file that meets it at every poll is set aside after `maxFailures`, like any other that keeps failing; a mail stays unread, and is tried again after the others; a delivery fails after its five attempts with `WORKER_STOPPED` | `"errorCode":"PANIC"`, with the function and the line in `errorAt`: report it with the debug log, once you have read what it quotes | `services/connectors/internal/obs/caught_test.go`, `services/connectors/internal/remote/quarantine_test.go`, `services/connectors/internal/jobs/claim_test.go` |
| The AS2 gateway | Is down, or stops in the middle of a message | A delivery is handed over again under the same Message-ID, so that a partner who has it says so; what was received stays in the shared folder until it is recorded | `job will be tried again`, then `AS2_GATEWAY_STOPPED` after a day; `LibrediAs2FilesWaiting` | `services/connectors/internal/as2/outbound_test.go`, `services/connectors/internal/as2/inbound_test.go` |
| The api | Is down, busy or slow when a file is handed over | The call is made again when that can help ([below](#what-calls-the-api)); then the file stays at its source, and the poll stops there; the next one waits for as long as `Retry-After` asks. It does not count against the file | `poll failed` | `services/connectors/internal/remote/quarantine_test.go` |
| The archive | Full disk, read only | The same: no file is set aside for it | `poll failed`, with the system's code; `LibrediStorageFilling` | `services/connectors/internal/remote/quarantine_test.go`, `services/connectors/internal/dropfolder/quarantine_test.go` |
| PostgreSQL | Hangs, or the network drops what is sent | Each statement and each wait for a connection ends; a poll that cannot take its lease waits for the next one | `could not claim jobs`, `poll failed` | `services/connectors/internal/database/database_test.go`, `services/connectors/internal/jobs/claim_test.go` |
| PostgreSQL | Refuses, restarts | The queue is asked again less and less often, every 10 to 15 s in the end, and the deliveries go on once it answers. A file delivered while it was down is recorded as soon as it is back. It is sent again only if the service stops before that, or if another replica takes its job first, once the lease has run out | `could not claim jobs`, with the number of `failures` in a row | `services/connectors/internal/jobs/claim_test.go`, `services/connectors/internal/jobs/complete_test.go` |
| PostgreSQL | Is down when the service stops | The claim under way is waited for a second, then left. The jobs that are not finished after 10 s, or 4 s later when their file has left, are given back within a second, all at once; those that cannot be come back when their lease ends, one attempt spent | `jobs stopped`, with how many were `left` | `services/connectors/internal/jobs/stall_test.go` |
| PostgreSQL | Ends the session of the leases, which a replica has one of | Its polls under way stop before they remove a file, and another replica may take their endpoints | `lease: lost` | `services/connectors/internal/lease/postgres_test.go` |

## What calls the api

The console, the MCP server, the command line and the connectors make a call again when that can
help, and never when it could do something twice
([the rules](operations.md#when-a-call-to-the-api-fails)).

| What fails | How | What its callers do | What you see | Test |
| --- | --- | --- | --- | --- |
| The api | Restarts, cuts a connection, is full for a moment (503, 429) | The call is made again, twice at most, no sooner than the api asks: for a read, a call with its `Idempotency-Key`, or a refusal that says that nothing was done | Nothing | `packages/api-client/src/retrying.test.ts`, `services/connectors/internal/intake/calls_test.go` |
| The api | Does not answer in time | The call ends at its limit (10 s, 35 s for a tool of the MCP server, 60 s in the connectors) and is not made again: what it asked for may still be running | The error, where the call was made | The same |
| The api | Stays down, or its database does | The MCP server and the connectors leave it alone after 10 failures in a row, as the worker does with the translator. The files stay with their source, or in the gateway's folder; an assistant is told when to call again | `the api keeps failing`, then `the api answers again`; `libredi_circuit_open{dependency="api"}`, `LibrediDependencyUnavailable` | `services/mcp/src/api-down.test.ts`, `services/connectors/internal/circuit/circuit_test.go` |

## For a long time

A service that forgets a timer, a socket, a listener or a goroutine at each failure works for days,
then stops. Four tests run a loop again and again while what it uses fails at random, and compare
what the process holds at the end with what it held after a while: memory, open files and sockets,
timers, listeners, goroutines.

- `services/worker/src/pipeline/long-run.test.ts`: the worker's loop, while the archive, the
  translator and the statements of its jobs fail. Every message arrives, and each file is recorded
  once.
- `services/api/src/storage/long-run.test.ts`: the api, on a PostgreSQL whose network cuts, freezes
  and refuses, with clients that leave in the middle. No caller is told that it is wrong.
- `services/connectors/internal/outages/longrun_test.go`: the transports.
- `services/connectors/internal/jobs/longrun_test.go`: the deliveries.

They take a few seconds; before a release, or after a change to one of these loops, make them last
([development](development.md)).

## With a pooler in front of PostgreSQL

The limits are given to PostgreSQL when a connection opens (`statement_timeout`,
`idle_in_transaction_session_timeout`). PgBouncer refuses such a connection unless they are in its
`ignore_startup_parameters`; set them on the login roles instead (`ALTER ROLE ... SET`). The services
need sessions of their own in any case: their leases and their `LISTEN` do not work in transaction
mode.

## What is accepted

- **A disk that hangs** (a network share that stopped answering) holds the calls that wait for it
  where no program can interrupt them. The api still answers a 503 at the limit of the route, and a
  worker ends after the limit of its job. The archive belongs on a local disk.
- **A translator that answers 500 to every document** cannot be told from a few documents that it
  fails on, and one partner's documents must not stop those of the others: after 50 minutes, the
  messages fail. Replay them together from the console once it is repaired.
- **A replica that dies with a job in hand** spends an attempt of that job: 16 such deaths give it
  up, so that a document that kills its worker does not do so for ever. A database that fails again
  and again counts the same.
- **A bug outside a poll, a delivery or a request** still ends the connectors, which are started
  again: in the loops that read the queue, renew the leases and count, which see nothing of what a
  partner sends, or in a part of a library that runs by itself, such as the one that reads a mail
  server's answers. The deliveries in hand spend an attempt.
- **The answer of a COMMIT that is lost** leaves the api not knowing whether the change was made. The
  503 says so; the intake and the replays are safe to send again with the same `Idempotency-Key`,
  and the same file sent without one is recorded as a duplicate.
