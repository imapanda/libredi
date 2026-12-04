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
| `TRANSLATOR_POOL_SIZE` | cores of the container | Worker threads: documents mapped at the same time |
| `TRANSLATOR_TIMEOUT_MS` | `1000` | Most time for one document; a worker that does not end is stopped |
| `TRANSLATOR_MEMORY_MB` | `128` | Most heap of one worker |
| `TRANSLATOR_MAX_IN_FLIGHT` | 8 × pool size | Calls held at once, running or waiting for a worker; the next one is a 503 |
| `TRANSLATOR_MAX_INPUT_BYTES` | 8 MiB | Largest input read from the archive |

A wrong value stops the service at start. The request body is limited to 1 MiB.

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
- The mapping workers are threads. Running them in processes of their own, which a memory
  exhaustion cannot take down with the replica, waits for the isolation of the mapping pool to
  be merged; the translator does not use it yet.
- Only mappings run here. Parsing, validating and serializing EDIFACT are not exposed yet.
- A mapping that exhausts the memory of a worker can still abort the whole replica
  ([#233](https://github.com/imapanda/libredi/issues/233)); the caller then sees a connection
  error and tries another replica.
- The archive is not given a time limit: a volume that hangs holds the call until the replica is
  restarted. Calls beyond `TRANSLATOR_MAX_IN_FLIGHT` are refused meanwhile.
