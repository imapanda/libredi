# simulation

Deterministic simulation testing of the message pipeline. It runs the real code of the worker and
of the api's intake, in one process, under a seeded scheduler that decides every interleaving and
every fault, and checks that what Libredi promises still holds ([pilot exit
criteria](../../docs/pilot-exit-criteria.md), [ADR
12](../../docs/adr/0012-message-flow-between-services.md)): no message lost, none processed twice,
nothing sent twice to a partner, whatever crashes and whenever.

The other tests check the crashes someone thought of. This one looks for those nobody thought of. A
run that breaks a promise gives its seed, and the same seed gives the same run on any machine.

```bash
node packages/simulation/src/main.ts --from 1 --runs 10000   # many seeds
node packages/simulation/src/main.ts --seed 1234             # one seed, with its trace
node packages/simulation/src/main.ts --plan '{...}'          # a failure made smaller, as printed
pnpm --filter @libredi/simulation test                       # what the CI runs
```

`--seconds 600` bounds the time, `--failures 5` goes on after a failure. A few thousand runs take
minutes: one is some tens of milliseconds for hours of simulated time.

## How it works

- **One thread of events** (`src/core/simulation.ts`). What the code awaits from outside (a
  statement, a file, a request, a timer) is an event in virtual time. One event happens at a time,
  and the code it wakes runs to its next wait before the following one. The order of the events is
  the interleaving.
- **Processes that die.** A replica's events are dropped when it is killed: its code stops where it
  waits and never goes on, as after a `kill -9`. Its connections close, and it is started again.
- **Decisions by address** (`src/core/dice.ts`). How long a call takes and whether it fails is
  drawn from the seed and the name of the call (`worker-1 database COMMIT #14`), not from one
  stream of numbers. So a failing run can lose a fault or a file and stay close to what it was,
  which is how `src/shrink.ts` makes it small enough to read.
- **The globals** `Date`, `setTimeout`, `performance.now`, `AbortSignal.timeout`, `Math.random`,
  `node:crypto`'s random bytes, and the sleeps and compressions of Node.js are the run's
  (`src/core/globals.ts`), so the code under test needs no change. Code that waits for something
  else of the machine (a file, a thread) makes two runs of one seed differ, and the test that
  compares them fails: wrap it there. That module is loaded before the code under test, which takes
  some functions of Node.js as it loads.

### What is real, and what is a model

| Part | In a run |
| --- | --- |
| The worker | Its code: the pipeline and its handlers, the results of deliveries, the handler of dead letters, the stored flows and the news of a promotion, the wake-ups; `consume` of `@libredi/queue` with its leases, heartbeats and retries; the stores of `@libredi/db`; the EDIFACT engine, the mappings and the ERP formats, on the reference flows `orders-to-csv` and `csv-to-ordrsp` |
| The api | Its intake (`IntakeService`) and its PostgreSQL adapters for the messages and their jobs, for `POST /messages/archived` and `POST /messages/{id}/replay` |
| PostgreSQL and pgmq | A model (`src/postgres`): READ COMMITTED, row locks and who waits for them, unique indexes, savepoints, deadlocks, aborted transactions, and the functions of the migrations that the pipeline calls. `conformance.test.ts` compares it with PostgreSQL, statement by statement |
| The connectors | A model written from their Go code (`src/world/connectors.ts`): the consumer of deliveries, which puts off those of an endpoint that has all it may take, the push of a file to a server or into a folder, the leases that replicas share, the watcher of a drop folder, and the SFTP gateway: its rule on uploads (`infra/sftpgo/upload-rule.json`), the hook and the sweeper. A bug of the Go code is not found here; a bug of the protocol between the services is |
| The archive, the translator | In memory, behind calls that can fail. The translator runs the real evaluator |
| The partners and the ERP | Two partners and one ERP, which send files, some damaged, some that the translator fails on each time or that end the worker each time, some under the name of another partner, some again (the same file, its bytes under another name, its interchange in other bytes), some partners all of them under one name; they take what they receive, and acknowledge it, as soon as they have it or later: once or twice, sometimes to say the contrary, or in a file that holds orders too |
| The people | One who replays messages, sometimes too early or with two clicks, with the versions of today or the first ones, and who sends a delivery that was given up again (`redrive` of `@libredi/queue`); one who promotes a second version of a mapping |

### The faults

Each call that leaves a process can be struck by one fault: the process dies before it or right
after it; the connection fails before it arrives or after it was done; it is refused, once or for
minutes; it takes longer than a lease; the whole process is paused, asked to stop (SIGTERM), or has
its clock moved; the clock of the database jumps; the database restarts, or its disk is full for
minutes (it refuses what adds rows, and nothing else). `src/core/faults.ts` lists them. A run has a
few kinds of fault and eight faults at most, all in its first 20 minutes: every message must then
come to its end. The run goes on for a minute after the last fault has ended, for what a paused
process still does.

### The promises

| Name | What it says | When |
| --- | --- | --- |
| `no-orphan` | A message in progress always has a job that moves it on | each commit |
| `lifecycle` | A message makes only the moves of `@libredi/lifecycle` | each commit |
| `history-explains` | The state of a message changes by the moves recorded with the change; at the end they lead from its receipt to its state, a failure has its reason, and each document of a message that went to its end can be read, in both forms | each commit, end |
| `delivered-means-arrived` | A message is `delivered` only once all its files are at their destination | each commit |
| `no-unexpected-error` | Every error a service meets comes from a fault of the run, or from two transactions that met: no other is hidden by a retry or a restart | each error |
| `settles` | Everything comes to an end: no file left, no job left | end |
| `recovers` | A message goes on by itself: it ends within two minutes of its receipt; or, after a fault, within two minutes and as long again as it had waited by then, as each retry waits twice as long as the one before | each commit |
| `one-message-per-file` | Each file given to Libredi is one message, whatever its sender was answered, and none replaces another; one more, a duplicate, only when a sweep could not learn that the hook had recorded it | end |
| `processed-once` | Of the copies of a file, and of an interchange, one is processed and the others are its duplicates; each ends as it must, and a damaged file fails for its damage | end |
| `erp-gets-each-order` | The ERP gets each order of a valid file under one name, and nothing of the others | end |
| `partner-gets-each-interchange` | The partner gets one interchange for each file of the ERP | end |
| `numbering` | The references a partner receives follow each other, with no gap and no repeat | end |
| `acknowledgements` | An interchange that asks for a CONTRL gets one, accepted if and only if its orders reach the ERP; its repeats are rejected, and a replay of it sends no second one (#606) | end |
| `processed-once`, for a CONTRL | The CONTRL of a partner is taken whenever it comes, before the delivery is known too (#607), and once; one that says the contrary of the first fails, and so does a file that holds a CONTRL and orders, whole (#651). What is recorded of each says the same | end |
| `right-version` | What a message gave was made by the mapping version that its history and its output name; a replay runs the versions chosen for it; seconds after a promotion when nothing happened to the workers nor the database, else a minute after it and the time the faults of the run took, no message runs the version before it | end |
| `no-dead-letter` | No job is given up but for a server that is down, and a person sends that one again; or for a document that stops its step each time: its message fails after 16 attempts and says so, has one letter, and takes no other with it. Once mended, a replay of it goes to its end | end |
| `no-unexplained-repeat` | The worker hands each file to the connectors once. A file is written a second time at its destination only once its receiver has taken the first, after a fault of the connectors or of the database, with the same name and bytes, so that the receiver can tell | each commit, end |

The last one is the limit of "nothing sent twice": over SFTP, a delivery whose answer is lost is
made again, and only the receiver can tell, by the name, that it has the file already
(`services/connectors/internal/remote/push.go`). The other checks count such a file once, and the
report of an exploration says how many there were (`files that arrived twice`).

`src/planted.test.ts` plants a bug for each of them, and checks that the simulation finds it under
that name.

## What a green run does not say

- **PostgreSQL and the connectors are models.** The simulation is right about them as far as the
  models are. `scripts/chaos-queue.sh` and `e2e/chaos.sh` kill the real services on a real
  database.
- **Not in the model yet:** a change of configuration other than the promotion of a mapping;
  retention; alerts and scheduled jobs; production and its rules; the limits of a partner; a CONTRL
  that is replayed, that answers several interchanges, or one that was never sent.
- **One case passes that leaves no message for a file.** A partner uploads the same file twice under
  one name, the hook does not take the first, and SFTPGo stops before it calls the hook for the
  second: a sweep takes the message of the first for that of the second. Nothing is lost but the
  trace of a duplicate.
- **Of the connectors,** neither e-mail, webhooks, AS2, FTP servers that replace a file on a rename
  and polled servers, nor the time limit of a delivery, the marker files of a drop folder, or a file
  read while it is being written; of the gateway, neither the rule on renames nor the temporary
  names it leaves out.
- **Each replica paces its own sweeps and scans**, which are then more frequent than in the service,
  where all of them share the turns.
- **Connectors that give up sooner than the real ones.** In a run a delivery is given up within half
  a minute, as it was before [#897](https://github.com/imapanda/libredi/pull/897), and a person sends
  it again; the service now tries for 24 hours, and lets one delivery at a time try an endpoint that
  is down. So the archive is never out for longer than half a second in a run, and no fault strikes
  its reading for a partner's server, which gave the delivery up at once
  ([#808](https://github.com/imapanda/libredi/issues/808)).
- **Messages are few and small**: seven files at most in a run. It says nothing of speed, memory or
  volume.
- **A clock of the database that goes back hides the jobs** sent before it did, for as long as it
  went back: pgmq compares times of that clock. `recovers` allows for it.
- **A document that ends the worker each time** is only met by a worker of one consumer: with
  several, it takes the jobs of the others with it
  ([#903](https://github.com/imapanda/libredi/issues/903)).
- **The faults are those of the list.** A disk that loses what it said it wrote, a network that
  hides a dead peer for hours or a restored backup are not among them.

## Teach the model

The model of PostgreSQL knows the statements the services send. One it does not know stops the run,
and the tests of this package with it: "the simulated database has no function api.X", or "does not
know this statement". It is a few lines to write, in the pull request that adds the statement:

1. **Where.** A function of the schema `api` goes to `src/postgres/functions.ts`, under its name; a
   statement of the api's intake to `src/postgres/intake.ts`, known by a few words of it, so that a
   change of layout changes nothing; one of the queue to `src/postgres/pgmq.ts`. A new table or
   column goes to `src/postgres/schema.ts`.
2. **What.** The same rows locked in the same order (`tx.lock`, with the strength PostgreSQL takes:
   an `UPDATE` is `no key update`, a foreign key is `key share`), the same unique indexes (`tx.unique`),
   the same errors with their codes, and `tx.between()` between two statements of a function, where
   another transaction can commit. What nothing in a run reads can be left out, with a word on it.
3. **Compared with PostgreSQL.** Add a step for it to `src/postgres/conformance.test.ts`, then run
   `scripts/test-database.sh`: the stories are told to both, and the first difference is shown.
   PostgreSQL has a few tries for each, as two sessions that wake together have no order.
4. **What it promises.** When the statement changes what a partner or the ERP gets, say so in
   `src/workload.ts` (what happens outside) and `src/invariants.ts` (what must be true after it).

Do not skip the tests to get past the message: what they no longer run is the whole pipeline.
