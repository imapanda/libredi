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
replica. The mapping runs in a worker thread of the replica's pool, with a time limit and a memory
limit, and cannot reach the network, the clock or the file system.

| Status | Problem type (`urn:libredi:problem:…`) | Meaning | Send it again? |
| --- | --- | --- | --- |
| 200 | | `output` is the reference of the result | |
| 400 | `invalid-request` | Not JSON, or not what the contract says (`errors` gives the paths) | No |
| 404 | `archive-object-not-found` | The archive has no file with that SHA-256 | No, unless the file is still being written |
| 405, 413, 415 | `method-not-allowed`, `payload-too-large`, `unsupported-media-type` | Not POST, more than 1 MiB, not `application/json` | No |
| 422 | `mapping-failed` | The mapping failed on this document: `code`, `field`, `position` say how (see `@libredi/mapping`) | No: same answer every time |
| 422 | `mapping-failed`, `code` `CANONICAL_INVALID` | The mapping ran, and what it gave is not the valid canonical document its `flow` names: `field` is the place, `detail` the rule and the schema ([canonical documents](../contracts/canonical/README.md#where-a-document-is-checked)) | No |
| 422 | `input-not-json`, `input-too-large` | The input is not a UTF-8 JSON document, or is larger than the replica reads | No |
| 500 | `archive-corrupted`, `internal-error` | A file of the archive does not match its name, or a bug | Another replica will not help |
| 503 | `overloaded`, `worker-failed`, `archive-unavailable`, `archive-not-configured` | Not now: `Retry-After` says when | Yes, on another replica if there is one |

Nothing partial is written when a mapping fails. A failure of the replica itself (status 500 or
503) is logged as one JSON line on the standard error, with the `traceparent` of the call when it
sent a valid one; the answer never says more than the table does.

## Who calls it

The `worker` runs the mappings of the messages through it, and the `api` runs the fixtures of a
promotion through it when `TRANSLATOR_URL` is set on the api (see the
[development guide](development.md)): the api puts the input of each fixture in the archive, calls
`POST /v1/mappings/run` with the mapping, and reads the output back from the same archive, so the two
must share `ARCHIVE_DIR`. A 503 of the translator is tried again, up to three times, and a
translator that stays unavailable makes the promotion answer 503 with the reason, never a pass.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on |
| `ARCHIVE_DIR` | none | Directory of the archive, opened at the first mapping. Without it, or while it cannot be opened, `/healthz` answers and mappings are 503 |
| `TRANSLATOR_POOL_SIZE` | cores of the container | Workers: documents mapped at the same time |
| `TRANSLATOR_ISOLATION` | `process` | `process`: each worker is a process of its own; `thread`: a worker thread, lighter, for mappings you trust |
| `TRANSLATOR_IDLE_MS` | `30000` | A worker that has had nothing to do for this long is stopped (0 keeps it); the next document starts another |
| `TRANSLATOR_TIMEOUT_MS` | `1000` | Most time for one document; a worker that does not end is stopped |
| `TRANSLATOR_MEMORY_MB` | `128` | Most heap of one worker |
| `TRANSLATOR_MAX_IN_FLIGHT` | 8 × pool size | Calls held at once, running or waiting for a worker; the next one is a 503 |
| `TRANSLATOR_MAX_INPUT_BYTES` | 8 MiB | Largest input read from the archive |

A wrong value stops the service at start. The request body is limited to 1 MiB.

## Workers in processes

Each worker is a child process of the replica, started when a document needs one, with its own
heap limit (`--max-old-space-size`, `TRANSLATOR_MEMORY_MB`) and the only environment it needs: no
secret. V8 aborts the process that holds a heap that has run out of memory, and a worker thread
shares its process with the replica: a document that needed more memory than the limit aborted a
whole replica in two runs out of six ([#233](https://github.com/imapanda/libredi/issues/233)), and
a hostile mapping could do it every time, with `$count($keys($merge([1..999999].{$string($): 1})))`
for example. In a process, the abort ends the worker, the document is answered with the code
`OUT_OF_MEMORY` (a 422), the next one starts a new worker, and the replica and its other documents
go on. `services/translator/src/bundle.process.test.ts` runs the bundle that
the image runs and shows it: the worker is `dist/worker-process.js` with the heap limit of the settings,
a document that exhausts it is answered and the next one works, a worker that nothing uses is stopped
after `TRANSLATOR_IDLE_MS`, and none of the processes it started is left when the replica stops.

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

(`pnpm --filter @libredi/mapping bench -- --seconds=3 --workers=4 --isolation=thread|process`. Two runs
on a shared machine move by several per cent either way: read the throughput as "0 to 13 % less", and
the memory as "about twice".) Size a replica at about 100 MiB for each worker plus 85 MiB for the
service: with 2 cores, as in `compose.yaml`, about 300 MiB of the 768 MiB it is given.

**Idle workers are stopped.** A process held for nothing is memory held for nothing, and an idle
replica is measured against the budget of 150 MiB (ADR 10). So a worker that has had nothing to do
for `TRANSLATOR_IDLE_MS` (30 s) is stopped, and an idle replica holds none. The first document after
a pause pays the start of a process, a few tens of milliseconds; a replica that works all the time
never pays it. `TRANSLATOR_IDLE_MS=0` keeps the workers, and `TRANSLATOR_ISOLATION=thread` is for a
replica that only runs mappings of its own.

## Scaling

A replica keeps nothing between calls: the mapping comes with the request, the files are in the
archive, and each replica compiles a mapping the first time it sees it and keeps it in the cache of
its workers. Any replica gives the same answer for the same call
(`services/translator/src/mappings.test.ts` checks it), so throughput grows with
`docker compose up --scale translator=N` and a caller that is refused (503) tries another one.
A replica holds a bounded number of calls, so that when it is saturated it says so quickly,
instead of queuing without end. The measurement of throughput against the number of replicas is
the work of the scaling and failure tests of milestone 3 and of the per-service budgets
([#183](https://github.com/imapanda/libredi/issues/183)).

## What this is not yet

- The archive is a directory, read and written with the `FilesystemArchive` of
  [`@libredi/archive`](../packages/archive/README.md) (`services/translator/src/archive.ts`
  opens it at the first call), so that one volume serves the translator, the api, the worker and the
  connectors. The S3 backend of the package cannot be chosen here yet, and Compose does not give
  the translator its volume yet.
- Only mappings run here. Parsing, validating and serializing EDIFACT are not exposed yet.
- The archive is not given a time limit: a volume that hangs holds the call until the replica is
  restarted. Calls beyond `TRANSLATOR_MAX_IN_FLIGHT` are refused meanwhile.
