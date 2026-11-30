# translator

The translator converts files through a flow, as `libredi convert` does, behind the REST interface
of [`contracts/openapi/translator.yaml`](../../contracts/openapi/translator.yaml)
([ADR 10](../../docs/adr/0010-service-boundaries-and-communication.md)). The worker calls it; it has
no database access and sits on the `work` network only.

```http
POST /v1/conversions
{ "flow": { "name": "Orders" }, "mappings": [{ "name": "orders.mapping.yaml", "document": {...} }],
  "format": { "name": "orders.csv.yaml", "document": {...} },
  "input": [{ "name": "po-0100.edi", "sha256": "..." }] }

200 { "files": [{ "name": "orders.csv", "sha256": "...", "size": 280 }] }
```

- **Stateless.** The request carries the flow: its definition, its mapping documents in the order
  they run, and its ERP format ([`contracts/flow`](../../contracts/flow/README.md)). Any replica
  answers any request, so throughput grows with replicas.
- **Files by reference.** Inputs are read from the content-addressed archive by their SHA-256, and
  outputs written to it; the response gives their addresses ([`@libredi/archive`](../../packages/archive/README.md)).
  The same request gives the same files, so a retry is safe.
- **The engine** is [`@libredi/flows`](../../packages/flows/README.md): the EDIFACT side is validated
  against the registries in both directions, and the mappings run in the worker-thread sandbox of
  [`@libredi/mapping`](../../packages/mapping/README.md).
- **Errors** are Problem documents (RFC 9457). A conversion that a retry will not fix is a 422 with
  its `stage`: `flow` (the documents do not fit together), `input` (an input file is missing, damaged
  or not valid), `mapping` (a mapping fails), `output` (what is built is not valid). A request that
  does not follow the contract is a 400, one too large a 413 (4 MiB: a request holds a flow, not
  files), a storage that does not answer a 503, which the worker retries.

| Variable | Meaning |
| --- | --- |
| `LIBREDI_ARCHIVE_DIR` | The archive on a filesystem (a volume shared with the worker) |
| `LIBREDI_ARCHIVE_S3_ENDPOINT`, `_BUCKET`, `_REGION`, `_PREFIX`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Or the archive in an S3 bucket |
| `LIBREDI_REGISTRIES` | A folder of registries (`contracts/registry`), as `libredi registry build` writes them on the operator's machine ([ADR 7](../../docs/adr/0007-standards-licensing.md)) |
| `LIBREDI_MAPPING_WORKERS` | Worker threads of the mapping sandbox; default one per core |
| `PORT` | Default 8080 |

Without an archive the translator starts and answers `/healthz`, and refuses conversions with a
503; that is how `compose.yaml` runs it until the archive volume is added with the worker.

The image bundles the service and, as a second file, the worker of the mapping sandbox
(`dist/worker.js`), which the pool is pointed at.

`pnpm --filter @libredi/translator test` converts the reference flows through the service, with
their files in an archive on disk, compares the outputs with the fixtures byte for byte, and checks
every response (results and each kind of refusal) against the contract.
