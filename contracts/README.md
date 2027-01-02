# Contracts

The language-neutral interfaces between services, written before the code that implements
them. A service in any language reads these files; none of them is generated from code.

| Path | Describes | Used for |
| --- | --- | --- |
| [`openapi/api.yaml`](openapi/api.yaml) | The REST API of the `api` service (OpenAPI 3.1) | Synchronous calls between services, the web console and the MCP server |
| [`openapi/translator.yaml`](openapi/translator.yaml) | The REST interface of the `translator` service (OpenAPI 3.1): run a mapping on a document of the archive. See [its guide](../docs/translator.md) | Synchronous calls from the `worker` |
| [`jobs/job-envelope.schema.json`](jobs/job-envelope.schema.json) | The envelope of every job in the PostgreSQL queue (JSON Schema 2020-12) | Asynchronous steps, through pgmq |
| [`alerts/alert-event.schema.json`](alerts/alert-event.schema.json) | What Libredi sends when a message or an endpoint needs attention: the body of a webhook alert, which the connectors post with their signed webhook (JSON Schema 2020-12). See [`packages/alerts`](../packages/alerts/README.md) | Webhook receivers (chat, ticketing, monitoring) and the alert emails |
| [`canonical/`](canonical/README.md) | The neutral business documents: order, order change, order response, despatch advice, receiving advice, invoice (JSON Schema 2020-12, versioned) | The documents partner mappings produce and ERP exports read |
| [`mapping/`](mapping/README.md) | The YAML format of a mapping, with its JSON Schema and examples | Declarative conversion between a message and a canonical document |
| [`flow/`](flow/README.md) | The YAML format of a flow: its chain of mappings, its ERP format and its envelope, with its JSON Schema; the reference flows of `examples/flows` are its examples | `libredi convert`, and the flow records of the api service |
| [`erp-formats/`](erp-formats/README.md) | The CSV, fixed-width, JSON and XML formats of ERP files, as configurations with their JSON Schemas (versioned) and examples | Writing the files ERPs import and reading the ones they export |
| [`archive/`](archive/README.md) | How the files received and sent are stored, in a folder or a bucket: addresses, layout, the order of a write, what each error means, with test vectors | The TypeScript services (`@libredi/archive`) and the Go connectors, which write and read the same archive |
| [`retention/`](retention/README.md) | How long the archive keeps files, by environment and document type (JSON Schema 2020-12) | The retention job of the archive |
| [`registry/registry.schema.json`](registry/registry.schema.json) | The EDIFACT definition registry: segments, composites, data elements, code lists, message structures (JSON Schema 2020-12) | The registry generator writes it; the parser and the validator read it. See its [README](registry/README.md) |
| [`overrides/overrides.schema.json`](overrides/overrides.schema.json) | The rules a partner or a flow changes in a registry: element rules, mandatory positions, code-list changes, structure cardinalities, severities (JSON Schema 2020-12). See its [README](overrides/README.md) | The validator applies it on top of a registry; a service stores it per partner |
| [`x12-schema/`](x12-schema/README.md) | What the transaction sets of an ANSI X12 version hold and how they are acknowledged, written by the user: Libredi ships none ([ADR 7](../docs/adr/0007-standards-licensing.md)), only the format (JSON Schema 2020-12) and an invented example | `packages/x12` checks files against it |
| [`secrets/`](secrets/README.md) | How a secret is sealed before it is stored (sealed to an X25519 public key, AES-256-GCM; only the opener holds the private keys), with test vectors | Every service that stores or opens endpoint credentials and keys, in TypeScript or in Go |
| [`jobs/transport-deliver.schema.json`](jobs/transport-deliver.schema.json) | The payload of `transport.deliver` v1: send one archived file to one endpoint | The connectors service, queue `connectors_deliver` |
| [`jobs/transport-result.schema.json`](jobs/transport-result.schema.json) | The payload of `transport.result` v1: the outcome of one delivery | The worker, queue `worker_events` |
| [`jobs/dead-letter.schema.json`](jobs/dead-letter.schema.json) | The letter a dead-letter queue `<queue>_dlq` keeps of a job given up on: its id (a string), the job, the reason, the attempts | `@libredi/queue` and the connectors write it; `redrive` and operators read it |

## Rules

- **Contract first.** Change the file, then the code. A pull request that changes a route or a
  payload changes the matching file in `contracts/`.
- **Compatible within a version.** Add optional properties and new job types freely. Removing
  or renaming a property, or making one required, needs a new job `version` (queue) or
  a new path or version (REST). Readers ignore properties they do not know.
- **No raw EDI in the queue.** Payloads are small. Raw and rendered files stay in the archive
  and are referenced by their SHA-256.
- **Examples live next to the schema**, with fictitious data only.
- **Checked by the CI** whenever `contracts/`, a package or a service changes:
  [`packages/contracts`](../packages/contracts) checks that the files are valid, that the
  examples pass and that broken variants fail; each service tests its own responses against
  the contract (see `services/api/src/contract.test.ts`). A service never imports another
  service's code. The registry schema is checked the same way by
  [`packages/registry`](../packages/registry), which will also hold the code that reads registries.

Each job type will get its own payload schema next to the envelope, in `jobs/`, when the
worker implements it.

## Generated code

Code is generated from the contracts, never the other way round, and committed in `generated`
folders (marked as generated for GitHub, left alone by Biome):

| Contract | TypeScript, in `packages/contracts/src/generated/` | Go, in `services/connectors/internal/generated/` |
| --- | --- | --- |
| [`openapi/api.yaml`](openapi/api.yaml) | `api.ts`: the schemas, as `Components["schemas"]` | `api/api.gen.go`: types and an HTTP client |
| [`jobs/job-envelope.schema.json`](jobs/job-envelope.schema.json) | `jobs.ts`: `JobEnvelope` | `jobs/jobs.gen.go`: `JobEnvelope`, which checks required properties, the enumeration and patterns when decoding |
| [`canonical/`](canonical/README.md) | `canonical-v1.ts`: one type per document | not needed yet |

- **Regenerate** after changing a contract. TypeScript: `pnpm --filter @libredi/contracts generate`.
  Go: `scripts/generate-go.sh` (it runs in the `golang` image when Go is not installed).
  Generators are pinned: [`json-schema-to-typescript`](https://github.com/bcherny/json-schema-to-typescript)
  in the pnpm catalog, [`oapi-codegen`](https://github.com/oapi-codegen/oapi-codegen) and
  [`go-jsonschema`](https://github.com/atombender/go-jsonschema) in
  [`tools/codegen/go.mod`](../tools/codegen/go.mod), whose `go.sum` makes the Go build reproducible.
- **Drift fails the CI.** The tests of `packages/contracts` regenerate the TypeScript in memory
  and compare it with the committed files; the Go job of the CI runs `scripts/generate-go.sh`
  and fails if `git status` shows a difference.
- **A break is caught twice.** A change of shape that is regenerated no longer compiles where the
  generated types are used (`services/connectors/internal/server` for Go, the typed examples in
  `contract-types.test.ts` for TypeScript), and the `api` service tests still check real responses
  against the schemas. Tests also change the contracts in memory and check that the generated
  types change with them.
- **Types for services.** A TypeScript service that wants the types adds `@libredi/contracts` to
  its dependencies and the matching `COPY` line to its Dockerfile, as `services/api` does: it
  serves the contract from `@libredi/contracts/openapi` (`openapi.ts`, the document as data).
- **TypeScript client.** [`packages/api-client`](../packages/api-client/src/generate.ts) generates
  one typed method per operation from that document (`pnpm --filter @libredi/api-client generate`
  after the contracts). It does not use `openapi-typescript`, which needs the TypeScript compiler
  API that the native TypeScript 7 of this repository no longer ships; it supports the subset of
  OpenAPI the contract uses and stops on anything else. The CI regenerates both and fails on a
  difference.
