# Failure modes

What each service of Libredi does when something it depends on fails: refuses, hangs, answers
slowly, cuts the connection, answers nonsense, or stays down for an hour or a weekend. For the
operator who sees one of these, and for whoever changes a call to a dependency: a new call needs its
row here, and its test.

The page covers the api, the worker and the translator. The connectors, the MCP server, the console
and the command line follow (their own pages say what they do today:
[connectors](connectors.md), [remote MCP server](mcp-remote.md)).

## The rules

1. **Nothing waits for ever.** Every call has a time limit, chosen on purpose and written below.
2. **An outage gives up no message.** A job that fails because what it needs is down waits for it,
   and is not counted as an attempt; it is given up only for its own failures, or after three days.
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
| Closing a service | 10 s | The process ends |

## The api

| What fails | How | What the api does | What you see | Test |
| --- | --- | --- | --- | --- |
| PostgreSQL | Refuses connections, restarts, has no free connection, has a full disk, resets | 503 with `Retry-After` (5 to 15 s), never a 500 or a 401. A change may have been recorded when only its answer was lost: the detail says so, and the same `Idempotency-Key` gives the first answer back. The pool drops the broken connection, and the next request opens another | `request refused: a dependency is unavailable`, with `dependency: "database"` and the `fault` (`unreachable`, `lost`, `timeout`, `exhausted`) | `services/api/src/unavailable.test.ts`, `packages/db/src/connection.test.ts` |
| PostgreSQL | Hangs, or the network drops what is sent | The same, at the limits above. `/healthz` and `/readyz` still answer: `/readyz` runs a statement and says `not_ready` within 2 s | The same, `fault: "timeout"` | The same |
| PostgreSQL | Is down when the api starts | It stops and is started again until the database answers | `cannot start`, `the database cannot be used (unreachable)` | `services/api/src/unavailable.test.ts` |
| The archive | Full disk, read only, a disk error | 503 with `Retry-After`, and nothing is recorded: the bytes are written before the message | `dependency: "archive"`, and the system's code in `fault` (`ENOSPC`, `EROFS`, `EIO`); `LibrediStorageAlmostFull` before that | `services/api/src/unavailable.test.ts` |
| The translator (the fixtures of a promotion) | Refuses, hangs, answers 503 or nonsense | Three tries of 10 s at most, then 503: nothing is promoted, and the answer says why | `request refused` | `services/api/src/configuration/translator.test.ts` |
| The connectors (a connection test) | Refuse, hang, answer something else | 503 after 12 s at most, with what to check | `request refused` | `services/api/src/connectors/endpoint-test.test.ts` |

## The worker

| What fails | How | What the worker does | What you see | Test |
| --- | --- | --- | --- | --- |
| PostgreSQL | Refuses, restarts, hangs, cuts the connection | The replica stops and is started again until the database answers. The jobs in hand roll back, and are read again when their lease ends (a minute at most) | `the database cannot be used: the worker stops, and is started again until it can`, with the `fault` | `services/worker/src/runtime/start-failure.test.ts`, `scripts/chaos-queue.sh` |
| PostgreSQL | Only the notifications are lost | The queues are polled every second until they are back; the flows are read again every minute | `notifications lost: polling until they are back` | `services/worker/src/runtime/wakeup.test.ts` |
| PostgreSQL | Takes longer than a statement's limit | The job is rolled back and tried again | The job's line, `"result":"retry"`, `errorCode: "57014"` | `packages/db/src/connection.test.ts` |
| The translator | Refuses, hangs, cuts its answer, answers 408, 429, 502, 503 or 504 | The files are still read, checked and acknowledged; the messages wait at `validated`, each for as long as it has waited already, 5 minutes at most. After five failures in a row the worker leaves the translator alone for 5 s, then twice as long each time, a minute at most, and asks it once to see whether it is back: a translator that hangs does not hold the worker | `the translator keeps failing`, then `the translator works again`; jobs `"result":"deferred"`; `LibrediMessagesWaiting`, `LibrediDependencyUnavailable` | `services/worker/src/pipeline/failures.test.ts`, `packages/service-kit/src/circuit.test.ts` |
| The translator | Answers 500, or something that is not an answer, for one document | That message is tried 16 times over about 50 minutes, then fails with `PROCESSING_STOPPED`; the others go on | `"result":"retry"`, then an alert on the failed message | The same |
| The translator | Does not see the archive of the worker | The messages wait until the two share one folder | `both must use the same archive folder` in the error of the job (`LOG_LEVEL=debug`) | The same |
| The archive | Full disk, read only, a disk error, a folder that is not mounted | The messages wait as above, however long it lasts, and go on by themselves once there is room | `"errorName":"ArchiveUnavailable"` with the system's code; `LibrediMessagesWaiting`, `LibrediStorageFilling` | The same |
| The archive | A file of a message is missing or damaged | Looked for three times in about 15 s, then the message fails with `ARCHIVE_FILE_MISSING` or `ARCHIVE_FILE_DAMAGED`; the others go on | The error of the message: restore the archive from a [backup](backup.md), then replay the message | The same |
| A job | Takes longer than 5 minutes | It is told to stop, rolled back, and tried again; the other jobs of the replica go on | `"errorName":"JobTooLongError"` | `packages/queue/src/unavailable.test.ts` |
| The worker itself | Is killed, or freezes | Its jobs are read by another replica once their lease ends; PostgreSQL ends a frozen session and its locks within 6 minutes | `LibrediServiceDown` when no replica is left | `packages/queue/src/leases.test.ts` |
| Its configuration files | `alerts.json` or `retention.json` cannot be used | It does not start, and says which line is wrong | One `error` line with the reason | `services/worker/src/runtime/start-failure.test.ts` |
| The clock of the machine | Jumps | Leases and delays follow the clock of PostgreSQL alone, and the circuit a clock that never jumps | Nothing | `packages/queue/src/leases.test.ts` |

## The translator

It holds nothing between two requests: a translator that is restarted loses the calls under way, and
the worker makes them again.

| What fails | How | What the translator does | Test |
| --- | --- | --- | --- |
| The archive | Does not give or take files | 503 `archive-unavailable`: the message waits | `services/translator/src/mappings.test.ts` |
| The archive | Has no such file, or holds it damaged | 404 `archive-object-not-found`, 500 `archive-corrupted`: the worker looks at the file itself, and the message fails if it is lost | `services/translator/src/mappings.test.ts` |
| A mapping | Runs for ever, or fills the memory | Its worker process is stopped and replaced: 422 `TIMEOUT` or `OUT_OF_MEMORY` for that document | `packages/mapping/src/pool.test.ts` |

## What is accepted

- **A disk that hangs** (a network share that stopped answering) holds the calls that wait for it
  where no program can interrupt them. The api still answers a 503 at the limit of the route, and a
  worker ends after the limit of its job. The archive belongs on a local disk.
- **The answer of a COMMIT that is lost** leaves the api not knowing whether the change was made. The
  503 says so; the intake and the replays are safe to send again with the same `Idempotency-Key`,
  and the same file sent without one is recorded as a duplicate.
