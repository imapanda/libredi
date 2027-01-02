# Translator service

The `translator` runs the [mappings](../contracts/mapping/README.md) on documents, behind a
stateless REST interface ([ADR 10](adr/0010-service-boundaries-and-communication.md)). The
`worker` calls it; nothing routes it from outside. The contract is
[`contracts/openapi/translator.yaml`](../contracts/openapi/translator.yaml), written first and
checked against the service by `services/translator/src/contract.test.ts`.

## One call

`POST /v1/mappings/run` takes a mapping and the reference of a JSON document, and answers with the
reference of the JSON document that the mapping produced. **Files travel by reference**: neither
the input nor the output is in the request or in the answer, both are in the
content-addressed archive, named by their SHA-256. A mapping is configuration, a few kilobytes,
and goes in the request.

```bash
curl -s -X POST http://translator:8080/v1/mappings/run \
  -H 'content-type: application/json' \
  -H 'traceparent: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' \
  -d '{
    "mapping": { "fields": { "number": { "expression": "$uppercase(order.number)" } } },
    "input": { "sha256": "5c94303f2593d689e178b666fc3c57ee06b9b5b9ac53d6e0acaee8fdcac9eab6" }
  }'
# {"output":{"sha256":"184cbf75a2f1abb0caa61a4826725e4e7a4a267e0399aed59fbdd0226e953870","size":18}}
```

For a mapping whose `flow` says it gives a canonical document, the answer also names the schema the
output was checked against (`"canonical": {"documentType": "invoice", "schemaVersion": 1}`). The
worker takes no canonical document without it.

The call is **idempotent**: the output is named by its content, so repeating a call stores nothing
new and answers the same reference. A caller that gets no answer, or a 503, sends it again, to any
replica. The mapping runs in a worker process of the replica's pool, with a time limit and a memory
limit, and cannot reach the network, the clock or the file system.

| Status | Problem type (`urn:libredi:problem:…`) | Meaning | Send it again? |
| --- | --- | --- | --- |
| 200 | | `output` is the reference of the result | |
| 400 | `invalid-request` | Not JSON, more than 512 lists and objects one inside the other, or not what the contract says (`errors` gives the paths) | No |
| 404 | `archive-object-not-found` | The archive has no file with that SHA-256 | No, unless the file is still being written |
| 405, 413, 415 | `method-not-allowed`, `payload-too-large`, `unsupported-media-type` | Not POST, more than 1 MiB, not `application/json` | No |
| 422 | `mapping-failed` | The mapping failed on this document: `code`, `field`, `position` say how (see `@libredi/mapping`), and `limit` which limit it reached, if it did | No: same answer every time |
| 422 | `mapping-failed`, `code` `CANONICAL_INVALID` | The mapping ran, and what it gave is not the valid canonical document its `flow` names: `field` is the place, `detail` the rule and the schema ([canonical documents](../contracts/canonical/README.md#where-a-document-is-checked)) | No |
| 422 | `input-not-json`, `input-too-large` | The input is not a UTF-8 JSON document, or is larger than the replica reads | No |
| 500 | `archive-corrupted`, `internal-error` | A file of the archive does not match its name, or a bug | Another replica will not help |
| 503 | `overloaded`, `worker-failed`, `archive-unavailable`, `archive-not-configured` | Not now: `Retry-After` says when | Yes, on another replica if there is one |

Nothing partial is written when a mapping fails. A failure of the replica itself (status 500 or
503) is logged as one JSON line on the standard error, with the `traceparent` of the call when it
sent a valid one; the answer never says more than the table does.

## Who calls it

The `worker` runs the mappings of the messages through it, and the `api` runs the fixtures of a
promotion through it when `TRANSLATOR_URL` is set on the api (see the [development
guide](development.md)): the api puts the input of each fixture in the archive, calls `POST
/v1/mappings/run` with the mapping, and reads the output back from the same archive, so the two must
share `ARCHIVE_DIR`. A 503 of the translator is tried again, up to three times, and a translator
that stays unavailable makes the promotion answer 503 with the reason, never a pass.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on |
| `ARCHIVE_DIR` | none | Directory of the archive, opened at the first mapping. Without it, or while it cannot be opened, `/healthz` answers, `/readyz` and mappings are 503 |
| `TRANSLATOR_POOL_SIZE` | cores of the container, as far as its memory goes | Workers: documents mapped at the same time, 1 to 64 |
| `TRANSLATOR_ISOLATION` | `process` | `process`: each worker is a process of its own; `thread`: a worker thread, lighter, for mappings you trust |
| `TRANSLATOR_IDLE_MS` | `30000` | A worker that has had nothing to do for this long is stopped (0 keeps it); the next document starts another |
| `TRANSLATOR_TIMEOUT_MS` | `1000` | Most time of a processor for a document of 1 MiB or less, 10 to 25000; a larger one has it in proportion to its size (2,500 ms for 2.5 MiB), 24 s at most. A worker that does not end is stopped |
| `TRANSLATOR_MEMORY_MB` | `128` | Most heap of one worker, 16 to 2048; the worker as a whole may take 160 MiB more |
| `TRANSLATOR_ARCHIVE_TIMEOUT_MS` | `10000` | Most time for one read or one write of the archive, 10 to 25000 |
| `TRANSLATOR_MAX_IN_FLIGHT` | 32 × pool size | Calls held at once, running or waiting for their turn, 1 to 1024; the next one is a 503 |
| `TRANSLATOR_MAX_WAIT_MS` | `5000` | Longest a call waits for its turn, up to 25000; then it is a 503 |
| `TRANSLATOR_MAX_INPUT_BYTES` | 8 MiB | Largest input read from the archive, at most 64 MiB |

A wrong value, or one out of its bounds, stops the service at start. The times stay under the 30 s
after which the worker gives a call up and sends it again, and so does a whole call: its turn, its
mapping and its calls to the archive share 25 s, after which the document is given back. The request
body is limited to 1 MiB.

## What a document cannot do

A mapping is written by a user or an assistant, and a file comes from a partner. Whatever they hold,
a document that goes past a limit **fails alone**: the other calls of the replica are answered, the
service holds the bytes of its file and nothing of what they say, its place in the pool is free
again, and its caller is told which limit it was, in a 422 that says not to send it again. This is
what workers in processes give, on Linux as in the image; with `TRANSLATOR_ISOLATION=thread`, a
worker shares the memory of the service, whose own is then the only limit on what lives outside the
heap.

| The document | What stops it | Answer |
| --- | --- | --- |
| takes too long, between two steps or in a single one that nothing can interrupt | The service stops the worker 100 ms after its time (`TRANSLATOR_TIMEOUT_MS`, for each MiB of the document), with a signal that cannot be caught. What counts is the time of a processor, so that a busy machine does not fail the documents it is slow on | `TIMEOUT`, `timeoutMs` |
| has not had that time after ten times as long by the clock (25 s at most) | The service gives it back: the machine is the cause | 503 `worker-failed`, to be sent again |
| fills the heap | V8, at `TRANSLATOR_MEMORY_MB`; the process that ends is the worker | `OUT_OF_MEMORY`, `memoryMb` |
| takes memory outside the heap, which V8 does not limit: nesting, a regular expression, a text encoded | The service, which looks at the resident memory of a worker every 25 ms and stops it past `TRANSLATOR_MEMORY_MB` + 160 MiB. Behind it, the container: the kernel stops a worker first, never the service | `OUT_OF_MEMORY`, `residentMb` |
| recurses, or builds lists, texts or an output without end | The limits of [`@libredi/mapping`](../packages/mapping/README.md#what-a-mapping-cannot-do) | `TOO_DEEP`, `TOO_LONG` and the name of the limit |
| is a small file that is huge once read, such as megabytes of brackets | The same limits: the worker reads the file and writes the output. The service only carries their bytes | as above, or `input-not-json` |
| is larger than `TRANSLATOR_MAX_INPUT_BYTES` | The service, which stops reading there | `input-too-large` |

Two rules keep that answer true. When it is not sure that the document is the cause, it runs again,
once, in a new worker that has done nothing else: a worker that reaches a memory limit after other
documents may be holding what they left, and one that ends by itself may have been killed from
outside. And a worker that is stopped keeps its place until it has exited, so that a replica never
runs more workers than its pool has places, whatever it has to stop.

`services/translator/src/hostile.process.test.ts` gives the service, as the image runs it, one of
each, with ordinary documents going through at the same time.

## Workers in processes

Each worker is a child process of the replica, started when a document needs one, with its own heap
limit (`--max-old-space-size`, `TRANSLATOR_MEMORY_MB`) and the only environment it needs: no secret.
V8 aborts the process that holds a heap that has run out of memory, and a worker thread shares its
process with the replica: a document that needed more memory than the limit aborted a whole replica
in two runs out of six ([#233](https://github.com/imapanda/libredi/issues/233)), and a hostile
mapping could do it every time, with `$count($keys($merge([1..999999].{$string($): 1})))` for
example. In a process, the abort ends the worker, the document is answered with the code
`OUT_OF_MEMORY` (a 422), the next one starts a new worker, and the replica and its other documents
go on. `services/translator/src/bundle.process.test.ts` runs the bundle that the image runs and
shows it: the worker is `dist/worker-process.js` with the heap limit of the settings, a document
that exhausts it is answered and the next one works, a worker that nothing uses is stopped after
`TRANSLATOR_IDLE_MS`, and none of the processes it started is left when the replica stops.

What it costs, measured on 2026-12-01 (Node.js 26.13.1, AMD EPYC 9R45, 4 workers, a shared machine):

| | Thread | Process |
| --- | --- | --- |
| Resident memory per worker, after 400 orders of 80 lines | about 55 MiB (52 to 60) | about 105 MiB (100 to 117) |
| Resident memory per worker, after the documents of the benchmark ([#294](https://github.com/imapanda/libredi/pull/294), Node.js 26.12) | 21 MiB | 77 MiB |
| Order to CSV rows, 3 lines, documents per second | 37,849 | 35,967 (−5 %) |
| Order to CSV rows, 20 lines | 6,968 | 6,411 (−8 %) |
| Order to CSV rows, 80 lines | 1,791 | 1,728 (−4 %) |
| CSV rows to order response, 20 lines | 6,668 | 6,178 (−7 %) |
| CSV rows to order response, 80 lines | 1,756 | 1,531 (−13 %) |

(`pnpm --filter @libredi/mapping bench -- --seconds=3 --workers=4 --isolation=thread|process`. Two
runs on a shared machine move by several per cent either way: read the throughput as "0 to 13 %
less", and the memory as "about twice".) In ordinary use a replica takes about 100 MiB for each
worker plus 85 MiB for the service: with 2 cores, as in `compose.yaml`, about 300 MiB.
[Capacity](#capacity-and-overload) says what it takes at its worst.

**Idle workers are stopped.** A process held for nothing is memory held for nothing, and an idle
replica is measured against the budget of 150 MiB (ADR 10). So a worker that has had nothing to do
for `TRANSLATOR_IDLE_MS` (30 s) is stopped, and an idle replica holds none. The first document after
a pause pays the start of a process, a few tens of milliseconds; a replica that works all the time
never pays it. `TRANSLATOR_IDLE_MS=0` keeps the workers, and `TRANSLATOR_ISOLATION=thread` is for a
replica that only runs mappings of its own.

## Capacity and overload

**How many documents at once.** One for each core: a mapping does nothing but compute, so more would
only share the same cores and hold more memory. And no more than fit in the memory of the container
with every worker at its limit, or the kernel would stop workers and fail documents that did nothing
wrong:

```text
memory = 192 MiB for the service + workers × (TRANSLATOR_MEMORY_MB + 160 MiB)
```

With the defaults that is 768 MiB for 2 workers, the figures of `compose.yaml`, and 288 MiB more for
each other worker. `TRANSLATOR_POOL_SIZE` follows from the two limits of the container unless it is
set; the service writes its capacity at start (`"msg":"capacity"`), as a warning when the setting
needs more memory than there is. The service's own 192 MiB are 85 at rest and the bytes of the
documents that have a place (twice the workers: one in each worker, and one being read or written),
each held two or three times on its way to a worker.

**What happens beyond.** A call waits for its turn with its mapping only: its file is not read
before. It is refused with a 503 and `Retry-After` when the replica already holds
`TRANSLATOR_MAX_IN_FLIGHT` calls, or once it has waited `TRANSLATOR_MAX_WAIT_MS`, so that its caller
tries another replica, or later, rather than wait for an answer that would come too late. A call
whose caller has left is dropped, and its file is not read.

**Whose turn it is.** The flows share the time of the workers, a flow being told by its mapping (two
versions of one count as two): the next place goes to the one that has used the least. A flow that
sends ten thousand documents, or documents that each run to the time limit, makes its own wait; a
document of another flow goes before them, after the documents that already have a place. And while
small documents come, large files (more than 512 KiB) never have every worker: with two workers or
more, one is always there for the small ones, of the same flow too. Ten seconds after the last small
one, a batch of large files has them all; the next small document then waits, once, for a large one
to end. A replica with one worker has none to keep: a file of 8 MiB may hold it for 8 s, and the
calls that wait meanwhile are given back after `TRANSLATOR_MAX_WAIT_MS`. Give a translator two
workers, or a second replica, where large files come in.

A large batch takes what it takes: 2 workers map about 2 files of 20,000 lines a second between
them, and a call that has waited 5 s goes back to the queue of the worker service, which sends it
again later. Where that is every morning, more workers or more replicas shorten it.

| A small document waits at most for | With 2 workers and the default limits |
| --- | --- |
| the documents that had their place before it: one in each worker, one behind it | about 3 s if all of them run to the time limit, a few milliseconds otherwise |
| the first large one to end, when it is the first small one for 10 s | its time, which follows its size: 2.6 s for 20,000 lines, 8 s for 8 MiB |

**What is kept between calls.** Each worker keeps the mappings it used last, two million characters
of them: several hundred partners. What takes time and memory in a mapping is its expressions, each
parsed in 0.15 ms of a processor and kept in 18 to 90 KB by its length, and mappings of several
partners are mostly the same expressions: a worker keeps 50 MB of them, about 2,500, by their text,
for all its mappings. A single mapping that weighs more than that, near the limit of 2,000 fields,
is parsed again for each of its documents: about half a second of a processor. Mappings are named by
the SHA-256 of their content, not by their name or version: a new version of a mapping is another
mapping, and an old one can never answer for it.

`services/translator/src/places.test.ts` checks the turns, and
`services/translator/src/mappings.test.ts` the same through the service, with a flood, large files,
callers that leave and a wait that is too long.

## Starting, stopping and failing

**Ready** is not the same as running. `GET /healthz` answers as long as the process runs; `GET
/readyz` is a 200 when the replica can map a document, and a 503 otherwise, with what is missing:

```json
{ "status": "not_ready", "service": "translator", "checks": { "archive": "failed", "workers": "ok" } }
```

- `archive`: it is set, and answers within 2 s.
- `workers`: a worker has started and answered. It is checked with a small document at start, and
  again when three workers in a row end by themselves. Otherwise no worker is woken up for it.

A change is in the log: `not ready`, with the check and why, then `ready again`.

Whoever chooses between replicas reads `/readyz`: on Kubernetes it is the readiness probe, and
`/healthz` the liveness probe. The health check of the container asks `/readyz`, as for the other
services ([stopping and starting](operations.md#stopping-and-starting)): `docker compose ps` then
says that a replica has lost its volume. Nothing restarts it for that, and nothing should.

**Stopping** (`SIGTERM`): `/readyz` turns to 503; the calls that wait for their turn, and the new
ones, get a 503 at once, for another replica; the documents that have a place are mapped and
answered, each answer closing its connection; then the workers are stopped and the service exits
with 0. It takes as long as those documents, a few milliseconds most often. What is not over after 12
s is answered 503 and cut, well before the 20 s of `stop_grace_period`.

**Dying** in the middle of a document leaves nothing to repair. The output is written under the name
of its content, whole or not at all; the worker service sees its connection end and sends the
document again, to another replica or to the same one once restarted, and gets the same file. The
worker processes end with the service. `services/worker/src/runtime/translator.process.test.ts`
stops and kills a translator that has documents, with the client of the worker service at the other
end.

**Several replicas.** The worker service calls `http://translator:8080`, and the DNS of Compose
gives the address of every running replica, in a changing order, each time a connection is opened. A
replica that dies is no longer among them, and the calls it had are sent again. A replica that is
full or stopping says so with a 503, and the call goes back to the queue of the worker service.
Nothing is shared between replicas but the archive.

**What it says of itself**, with `METRICS_PORT` set ([observability](observability.md#metrics)):

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `libredi_translator_workers` | gauge | `state` | Workers: `busy`, `idle`, `stopping` |
| `libredi_translator_workers_max` | gauge | | Workers it may run at once |
| `libredi_translator_documents_waiting` | gauge | | Documents that wait for their turn. Above 0 for long: add replicas |
| `libredi_translator_wait_seconds` | histogram | | How long documents waited for their turn, those that did not get it included |
| `libredi_translator_run_seconds` | histogram | | How long documents were in a worker |
| `libredi_translator_limits_reached_total` | counter | `limit` | Documents stopped by a limit, by its name. Any: look at the mapping of the message that failed |
| `libredi_translator_workers_ended_total` | counter | `reason` | `idle`, `time` and `memory` (stopped for a document), `failed` (ended by itself, or could not start: `a worker failed` in the log says how), `closed` |

The calls refused are the `503` of `libredi_http_requests_total{route="/v1/mappings/run"}`.

## Scaling

A replica keeps nothing between calls: the mapping comes with the request, the files are in the
archive, and each replica compiles a mapping the first time it sees it and keeps it in the cache of
its workers. Any replica gives the same answer for the same call
(`services/translator/src/mappings.test.ts` checks it), so throughput grows with `docker compose up
--scale translator=N` and a caller that is refused (503) tries another one. The measurement of
throughput against the number of replicas is the work of the scaling and failure tests of milestone
3 and of the per-service budgets ([#183](https://github.com/imapanda/libredi/issues/183)).

## What this is not yet

- The archive is a directory, read and written with the `FilesystemArchive` of
  [`@libredi/archive`](../packages/archive/README.md) (`services/translator/src/archive.ts`
  opens it at the first call), so that one volume serves the translator, the api, the worker and the
  connectors. The S3 backend of the package cannot be chosen here yet, and Compose does not give
  the translator its volume yet.
- Only mappings run here. Parsing, validating and serializing EDIFACT are not exposed yet.
- A volume that hangs is answered with a 503 after `TRANSLATOR_ARCHIVE_TIMEOUT_MS`, but Node.js
  cannot give up a call to a disk: it counts in `TRANSLATOR_MAX_IN_FLIGHT` until it ends, calls
  beyond that are refused meanwhile, and `/readyz` is a 503.
