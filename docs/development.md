# Development

How to build, test and run Libredi on your machine. For how a change reaches `main`, see
[CONTRIBUTING.md](../CONTRIBUTING.md); for what the CI checks, see [CI/CD](ci-cd.md).

## Prerequisites

| Tool | Version | Notes |
| --- | --- | --- |
| Docker | Engine 28 or later, with Compose v2 | Runs the whole stack and builds the images. Older engines can expose a port published on `127.0.0.1` to other hosts of the same network. |
| Node.js | 26.15.1 | Pinned in [`.nvmrc`](../.nvmrc); `engine-strict` refuses other majors. |
| pnpm | 12.15.0 | Pinned in `package.json` (`packageManager`). Node.js no longer ships Corepack: `npm install --global pnpm@12.15.0`. |
| Go | 1.27.5 | For `services/connectors` and `tools/codegen`; pinned in their `go.mod`. |

No local install is needed in a Codespace or the VS Code dev container
([`.devcontainer`](../.devcontainer/devcontainer.json)): it provides all of the above and runs
`pnpm install` and `scripts/init-env.sh` for you. The container runs Docker-in-Docker, which is
privileged: open branches you trust, not an unreviewed fork.

## Quick start

```bash
pnpm install                              # all TypeScript packages and services
pnpm verify                               # Biome, typecheck, tests

scripts/init-env.sh                       # once: creates .env with a random database password
docker compose up --build --wait          # PostgreSQL + pgmq, six services, reverse proxy
curl http://127.0.0.1:8080/api/healthz    # {"status":"ok","service":"api"}

docker compose up --wait --scale worker=5 # five workers; --scale translator=2 works too
docker compose down                       # add --volumes to also delete the database
```

With a stack that is up, stop the services (`docker compose stop api worker connectors`) before you
start a branch that adds a migration: `migrate` refuses to change the database under them. It also
refuses the database of a branch that had more migrations: go back to that branch, or start from an
empty one (`docker compose down --volumes`).

The proxy is the only container with a host port (`LIBREDI_PORT`, default `8080`, bound to
`127.0.0.1`). Services have none, so any number of replicas can run. The proxy routes
`/api/*` to `api` and `/mcp/*` to `mcp`, strips the prefix, and spreads requests over every
replica. `worker`, `translator` and `connectors` are internal. It answers only to the host names
in `LIBREDI_HOSTS` (default `localhost 127.0.0.1`) and replies 421 to any other `Host` header,
so a web page cannot reach it through DNS rebinding.

Compose networks enforce the architecture: the `translator` shares a network with the `worker`
only, so it cannot reach PostgreSQL; only `connectors` can open connections to the Internet, and
`proxy-tls` for its certificates ([networks](operations.md#networks)).
`packages/contracts/src/compose-networks.test.ts` has the table of who is on what, and
`scripts/smoke-compose.sh` tries the connections.

The proxy listens on plain HTTP on `127.0.0.1`. The Compose profile `tls` (`COMPOSE_PROFILES=tls`) adds
a second proxy with HTTPS and a certificate from Let's Encrypt; it is off by default and publishes
nothing outside the machine until `LIBREDI_TLS_BIND` says so ([install guide](install.md#https-with-the-tls-profile)).

Every container has a limit on memory (swap included), on CPU and on processes, so that one service
cannot take the whole machine: 512 MiB and one CPU for `api`, `worker`, `mcp`, `web` and
`sftp-gateway` (the budget at rest of the first three is 150 MiB,
[ADR 10](adr/0010-service-boundaries-and-communication.md)), 768 MiB and two CPUs for the
`translator` (a worker process of the mapping pool takes about 77 MiB, and the pool has one per
CPU), 256 MiB for `connectors` (50 MiB at rest), 1 GiB and two CPUs for PostgreSQL, 128 MiB for
the proxy. A service over its memory limit is stopped and restarted. A host that needs other figures
puts them in a `compose.override.yaml` (`services: { api: { mem_limit: 1g, memswap_limit: 1g } }`:
set the two together). `packages/contracts/src/compose.test.ts` checks that every service has all
the limits and none is under three times its budget; `scripts/smoke-compose.sh` checks that the
containers have them.

## Repository layout

| Path | Content |
| --- | --- |
| `services/api`, `worker`, `translator`, `mcp` | TypeScript services. Each has its `Dockerfile`, a `src/main.ts` entry point and tests. |
| `services/web` | The console: a React single-page app (Vite, TanStack Router and Query, the generated API client, English and French), built into static files that a small Node.js server on the service kit serves (`server/`: `/healthz`, the files, the page for every other path, security headers). `e2e/` holds its browser specs (Playwright, `E2E_CONSOLE=1`). The proxy sends it every path but `/api` and `/mcp`. |
| `services/connectors` | Go service, with its own `go.mod` and `Dockerfile`. |
| `packages/service-kit` | Shared runtime of the TypeScript services: `/healthz`, port handling, graceful shutdown. |
| `packages/contracts` | Tests that check that the files in `contracts/` are valid, and the TypeScript types generated from them (`@libredi/contracts/canonical/v1`, `/api`, `/jobs`). Each service tests its own responses against the contracts. |
| `packages/duplicates` | Duplicate detection at intake by content hash and by interchange reference: the rules as keys, claimed all or nothing in a store. See its [README](../packages/duplicates/README.md). |
| `packages/contracts` | Tests that check that the files in `contracts/` are valid, and the TypeScript types generated from them (`@libredi/contracts/canonical/v1`, `/api`, `/jobs`), plus the OpenAPI document as data (`/openapi`) and the check of a canonical document that every message goes through (`/canonical-check`). Each service tests its own responses against the contracts. |
| `packages/api-client` | The TypeScript client of the REST API, generated from the OpenAPI contract: one typed method per operation, bearer token, request id, `traceparent`, timeouts, and an `ApiError` that carries the problem document. For the web console and the MCP server. |
| `packages/edifact` | The UN/EDIFACT engine. Today: the tokenizer (bytes in, flat tokens out), the character sets UNOA to UNOL (ASCII and ISO 8859) and UNOW (UTF-8), the splitter that finds the messages of a file in constant memory, the tree of messages with positions and a memory budget, and the serializer (a parsed tree byte for byte, or built data with the service characters and character set it is given), with syntax version 4 (the repetition separator), the CONTRL acknowledgement (written from a validation, read and matched with what was sent), messages read as and built from the JSON documents of mappings (envelopes, counts and references from the settings of a flow), and the validator (the file, its envelopes and, against a registry, the structure and data of its messages, with plain-language errors, see [Validation errors](validation-errors.md)); tested against `samples/edifact`, with a benchmark. See its [README](../packages/edifact/README.md). |
| `packages/x12` | The ANSI X12 engine, of which today there is the envelope: interchanges, groups and transaction sets read one at a time with any delimiters, checked (layout of ISA, counts, control numbers, see [X12 validation errors](x12-validation-errors.md)) and written. It holds no dictionary, code list or transaction set of the X12 standard ([ADR 7](adr/0007-standards-licensing.md)): what a transaction set holds will come from schemas the user supplies. No service uses it yet. See its [README](../packages/x12/README.md). |
| `packages/archive` | The content-addressed archive: SHA-256 addresses, atomic write-once storage, a check on every read; filesystem and S3 backends, an in-memory one for tests, and the conformance suite every backend passes. See its [README](../packages/archive/README.md). |
| `packages/cli` | The `libredi` program: `libredi inspect <file>` shows an EDIFACT file and what is wrong with it, as text or JSON, with documented exit codes; `libredi test <mapping>` runs the fixtures of a mapping in the sandbox; `libredi recheck` runs those of every promoted version of an instance on the engine of the release; `libredi convert` converts a file through a flow; `libredi registry build` runs the registry generator. See its [README](../packages/cli/README.md). |
| `packages/erp-formats` | The files ERPs import and export: CSV, fixed width, JSON and XML, written and read from a format configuration (see [`contracts/erp-formats`](../contracts/erp-formats/README.md)), with positioned errors. See its [README](../packages/erp-formats/README.md). |
| `packages/einvoice` | A format writer: canonical invoices, completed with the data of their format and checked for what is missing, to electronic invoices in the two syntaxes of EN 16931, UBL 2.1 and UN/CEFACT CII. The CI checks its sample invoices against the official EN 16931 validation artefacts; a running installation does not. Libredi is not a French *plateforme agréée* (PA) and this package does not transmit invoices to any network. See its [README](../packages/einvoice/README.md). |
| `packages/db` | The PostgreSQL schema as plain SQL migrations (roles and schemas per service, configuration, messages, numbering, audit log) and the runner that applies them, safe with several replicas. See its [README](../packages/db/README.md). |
| `packages/lifecycle` | The lifecycle of a message: its states and moves as types and data, refused at compile time and at run time. See its [README](../packages/lifecycle/README.md). |
| `examples/flows` | The reference flows, such as ORDERS to CSV and CSV to DESADV: mappings, ERP formats and fixtures that the CI runs end to end. See its [README](../examples/README.md). |
| `packages/db` | The PostgreSQL schema as plain SQL migrations (roles and schemas per service, configuration, messages, numbering, audit log) and the runner that applies them, safe with several replicas. See its [README](../packages/db/README.md). |
| `packages/mapping` | The mapping runner: a pure evaluator of the mappings of `contracts/mapping` (also for the browser preview), and a pool of worker threads or processes that sandboxes it with limits on time, memory and the size of what it builds. See its [README](../packages/mapping/README.md). |
| `packages/mcp-local` | The local MCP server over stdio: read-only tools to inspect and validate EDIFACT files, test mappings and explain errors, over the `libredi` commands. See [Local MCP server](mcp-local.md). |
| `packages/mcp-text` | What both MCP servers say to an assistant: sentences made of their own words only, and the one envelope around text that comes from partners, users and files. See its [README](../packages/mcp-text/README.md). |
| `packages/queue` | Jobs on pgmq queues through their SQL API: sends checked against `contracts/jobs`, handlers in one transaction with the removal of their job, retries with backoff, a dead-letter queue and redrive. See its [README](../packages/queue/README.md). |
| `packages/support-bundle` | What `scripts/support-bundle.sh` runs on everything it puts in a bundle: known secrets and names replaced, log lines and configuration reduced to the fields of a list, and a last look that refuses a bundle where something is left. Node.js runs its sources as they are: no dependency. See its [README](../packages/support-bundle/README.md). |
| `packages/registry` | The registry generator ([docs](registry-generator.md)): downloads the UN/ECE directories, parses them into the EDIFACT definition registry of `contracts/registry/`, and checks the result. Tests use fictitious files only. |
| `packages/simulation` | Deterministic simulation testing of the message pipeline: the real code of the worker and of the intake, in one process, under a seeded scheduler that decides every interleaving and every fault, with what Libredi promises checked on each run. A failure gives its seed. See its [README](../packages/simulation/README.md). |
| `samples/edifact` | Fictitious EDIFACT interchanges with expected results, for the tokenizer, parser and validator. See its [README](../samples/edifact/README.md). |
| `samples/x12` | Fictitious X12 interchanges with expected results, whose segments and codes are invented. See its [README](../samples/x12/README.md). |
| `contracts/` | OpenAPI (`openapi/`), job JSON Schemas (`jobs/`), canonical documents (`canonical/`), the mapping format (`mapping/`), the ERP file formats (`erp-formats/`), the EDIFACT registry schema (`registry/`) and the partner overrides schema (`overrides/`), written before the code. See its [README](../contracts/README.md). |
| `infra/postgres`, `infra/caddy` | Image of PostgreSQL with pgmq; image (Caddy built from its sources) and configuration of the reverse proxy. |
| `compose.yaml`, `.env.example` | The stack on one machine. |
| `tools/codegen` | Go module that pins the generators of the Go code (`oapi-codegen`, `go-jsonschema`). |
| `scripts/` | `init-env.sh`, `new-admin-token.sh`, `check-pins.sh`, `check-derived-data.sh`, `generate-go.sh`, `smoke-image.sh`, `scan-image.sh`, `check-proxy.sh`, `smoke-compose.sh`, `e2e-compose.sh`, `backup.sh`, `restore.sh`, `install.sh`, `test-install.sh`, `smoke-postgres-image.sh`, `smoke-proxy-image.sh`, `staedi-oracle.sh`, `bench-gate.sh`, `chaos-queue.sh`, `check-observability.sh`, `check-stack.sh`, `dead-letters.sh`, `check-go-live.sh`, `check-shadow.sh`, `build-registries.sh`, `test-archive-s3.sh`, `en16931-validate.sh`, `test-database.sh`, `test-restore.sh`, `verify-backup.sh`, `check-archive.sh`, `check-storage.sh`, `check-postgres.sh`, `check-upgrade.sh`, `upgrade-checks/`, `test-sftp-isolation.sh`, `test-as2.sh`, `test-connectors-resilience.sh`, `probe.sh`, `restart-drill.sh`, `overload-drill.sh`, `upgrade-drill.sh`, `sftp-gateway.sh`, `test-sftp-intake.sh`, `diagnose.sh`, `support-bundle.sh`, `rotate.sh`, `test-rotations.sh`, `prune-backups.sh`. |
| `e2e/` | The end-to-end stack of `e2e-compose.sh` (`compose.e2e.yaml`, `connectors.json`), its mail and webhook part (`mail.sh`, `connectors.mail.json`, `webhook-sink.mjs`: a test mail server and a webhook receiver), the first production setup, scenario by scenario (`pilot.sh`, `connectors.pilot.json`: two partners with an SFTP and an FTP server of their own; `edi.mjs` and `orders.mjs` make their files), its measurements (`measure.sh`), its chaos test (`chaos.sh`), its restore drill (`restore-drill.sh`), its disaster drill (`disaster-drill.sh`, by hand), the promotion of a flow to production (`promotion.sh`, run every time) and the console in a browser (`console.sh`). `restart-drill.mts` and `overload-drill.mts` are the drills of `scripts/`, without Compose, on `drill.mts`. |

The `api` service runs Fastify with Zod schemas: it answers `GET /healthz` (liveness),
`GET /readyz` (readiness, 503 while the database is unreachable) and `GET /openapi.json` (its
contract), with request ids, W3C trace context, request limits and problem details (RFC 9457) for
every error; a test fails when its routes or schemas and `contracts/openapi/api.yaml` disagree.
Every other route needs an API token
(`Authorization: Bearer libredi_<id>_<secret>`) with the role the contract names in
`x-libredi-role` (viewer < operator < admin); a route declared without an access rule makes the
service fail at start-up. `scripts/init-env.sh` writes a bootstrap admin token to `.env`
(`LIBREDI_ADMIN_TOKEN`). It works for 24 hours, and only until an admin token is created with
it: create your own admin token first, then the others.

```bash
curl -H "Authorization: Bearer $LIBREDI_ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"alice","role":"admin"}' http://127.0.0.1:8080/api/tokens
```

Tokens expire after 90 days unless `expiresInDays` asks otherwise (up to 3650), and the last
active admin token cannot be revoked. A token also has environments, `test` only unless
`environments` asks for `production` or both: a route of another environment (in its path, query
or body) answers 403, a message of another environment is not found, and a promotion needs an
admin token with production. A token cannot give an environment it does not have, the bootstrap
token has both, and it is revoked only once an admin token with both exists. The last admin token
of an environment cannot be revoked. A token with `"assistant": true` is made for an AI assistant:
it does what the tools of the [remote MCP server](mcp-remote.md) do, and nothing that is left to a
person (`x-libredi-assistant` in the contract), whatever its role; it counts as no admin here. An
admin sees and revokes only the tokens whose every
environment it has, and the audit log shows a token the entries of its environments (and those
without one). An environment a token does not list, known or not, is refused: the rule fails
closed. To bootstrap again (the token expired, or every admin token
was lost), run `scripts/new-admin-token.sh` and restart the api.
The secret is in that response only: the service stores a SHA-256 hash of it. Tokens live in
memory until the PostgreSQL repository lands with the M3 schema, so tokens created through the API
are lost when the api restarts, and the bootstrap token of `.env` is registered again, for a new
24 hours: only the PostgreSQL repository will remember that it was used up. Each replica also has
its own tokens: run one api replica until then. The schema already has the column:
`api.tokens.environments` (migration 0010, #411), never empty, `test` by default, both for the
bootstrap token and the tokens created before it.
`POST /api/messages?environment=test&partnerId=<id>` (operator role) receives a file of that
partner: the body is the file as is, whatever its content type, up to 50 MiB, 60 files a minute
per token and 4 at once per replica (429 and 503 with `Retry-After` beyond). The api archives
the bytes, records the message, then answers 201; a retry with the same `Idempotency-Key` answers
200 with the same message, and
a file received again is recorded as a `duplicate` of the original. A file is read back
(`GET /api/messages/{id}/content` and `/files/{sha256}`) as the client takes it, never held whole:
16 at once per replica, 8 of them for one token (503 with `Retry-After` beyond), 3 minutes at most
for each, after which the connection is cut. A connector that has written
the file to the archive itself posts a reference instead (`POST /api/messages/archived`, JSON with
`archiveSha256`, `size`, `receivedAt`, `idempotencyKey`): the api checks the archive holds it, then
records it the same way. Its `endpointId` gives the direction: a file from an endpoint of a partner
is inbound, from an endpoint of the ERP (no partner) outbound, such as a shipping CSV that becomes a
DESADV; without an endpoint, inbound, of the partner it names. Archive, duplicate keys and
records are in memory until `@libredi/archive`, `@libredi/duplicates` and the M3 schema plug in.
A change of the configuration, of a token or of the alert settings and its entry in the audit log
are written in one transaction (`audited` in `services/api/src/audit/log.ts`): a change that cannot
be recorded is not made, and the caller is told that it failed. A PATCH of a partner, an endpoint or
a flow may say what was read (`expectedUpdatedAt`, its `updatedAt`), and the PUT of the alert
settings too (`expectedSavedAt`): when someone changed it since, the answer is 409 with the code
`CHANGED_SINCE_READ`, and nothing changes.
Configuration (`/environments/{environment}/partners`, `/environments/{environment}/endpoints`,
`/mappings` and their versions, `/environments/{environment}/flows`) is read by any token and
changed by an admin, each in the environments of the token. Partners belong to one environment, so
an admin of test never sees nor changes the identifiers that attribute production's files. A
mapping version is checked against `contracts/mapping` and compiled when it is added, and never
changes. Flows are edited in `test` only: `POST /environments/test/flows/{id}/promotion` runs the
fixtures of every mapping of the flow and copies it to `production` (its endpoints and partner found
there by name, the partner copied there when production has none of that name), or answers 422 with
the report when a fixture fails or a field has low confidence. The request names the report that was
read, by the `digest` of `.../promotion/check` (`{"reviewed": "<digest>"}`): when the flow, its
partner or production changed since, the answer is 409 and nothing changes. Fixtures run in the
translator, over its REST interface, when `TRANSLATOR_URL` is set (such as
`http://translator:8080`), and the api then runs no mapping itself: it puts the input of each
fixture in the archive of `ARCHIVE_DIR`, which it must share with the translator, calls
`POST /v1/mappings/run` with the mapping and the reference of the input, reads the output back from
the archive and compares it with the expected document. A mapping that fails there (a runaway
expression is stopped by the translator) fails its fixture, as before. A translator that does not
answer (after three tries, `TRANSLATOR_TIMEOUT_MS`, 10 s, each), is busy, or does not see the same
archive makes the promotion, and its check, answer **503 with the reason** and promote nothing: it
is never a pass and never a silent fall back. Without `TRANSLATOR_URL`, fixtures run in a worker
process of `@libredi/mapping/pool` (one worker, 1 s per fixture, 128 MiB, started when a mapping
needs it), so a mapping that loops or fills its heap fails its fixture and the api keeps answering.
Either way, the fixtures of a mapping have a minute together: those left after it fail.
`compose.yaml` does not set `TRANSLATOR_URL` yet: the api would have to join the `translate`
network and share an archive volume with the translator. All of it is in memory until the M3 schema
lands.
`POST /environments/test/samples/validate` (operator role) checks a sample EDIFACT file (base64,
1 MiB at most) with `@libredi/edifact`: its envelopes, and its messages against the registries of
the folder `LIBREDI_REGISTRY_DIR` with the partner overrides named from `LIBREDI_OVERRIDES_DIR`
(both optional, checked at start-up), in a worker thread limited to 5 seconds and 384 MiB per
sample, 10 samples a minute per token. `POST /environments/test/mappings/{id}/versions/{version}/run`
runs a mapping version on an input in the workers of the mapping pool (with `TRANSLATOR_URL` set, the
translator does not run single inputs yet, and this route answers 503), 10 runs a minute per token,
and leaves one place of the pool to the fixtures of a promotion (503 beyond). Both refuse production
(409), store nothing, and leave the outcome, not the content, in the audit log.
`POST /environments/{environment}/endpoints/{id}/test` (operator role) tests the connection to an
endpoint: the api asks the connectors (`contracts/openapi/connectors.yaml`) and answers their
diagnosis as is, step by step, within 12 seconds, and records the test in the audit log. The api
reaches them at `LIBREDI_CONNECTORS_URL` (`http://connectors:8080` by default) with the shared
service secret of the deployment, from `CONNECTORS_API_SECRET` or the file named by
`CONNECTORS_API_SECRET_FILE`, the same as the connectors'. Without it, tests answer 503.
`GET /usage?from=YYYY-MM-DD&to=YYYY-MM-DD` (admin) gives usage counters per UTC day, environment
and direction (files received and duplicates, bytes archived, messages of that day delivered and
failed so far, and later translation time), with their totals, for the cost of 1,000 messages of
ADR 10: counters only. They are read from the messages of the database, so they survive a restart
and are the same on every replica; a message that retention removed is no longer counted. Without a
database, they are in memory.

Whatever its route, a request is refused (400, with where) when a text of its path, its query or its
JSON body holds U+0000 or half of a surrogate pair, which PostgreSQL does not keep, or when its JSON
nests deeper than 200 levels (`services/api/src/input.ts`). A field that is kept nowhere, or as
bytes, is marked with `freeText` in `schemas.ts`.

The `mcp` service is the remote MCP server: tools over the api that read everywhere and act in test,
behind an API token ([Remote MCP server](mcp-remote.md)). Every operation of the api has a tool, or
the reason it has none, in `services/mcp/src/permissions.ts`: a new route comes with one or the
other. The other services are stubs that answer `GET /healthz` only. Business logic comes with the
milestones of the [roadmap](roadmap.md).

### Who may send a file as a partner

A partner's files come through its endpoints, which name it. A token that names the partner itself
(`partnerId` of `POST /messages`, or of `POST /messages/archived` without `endpointId`) sends a file
as that partner: it counts against what the partner may send, and the worker checks its sender
against the partner's identifiers. So (#480):

- the partner must be one of the environment (422), and a file names one: `POST /messages` without
  `partnerId` is 400, and `POST /messages/archived` without an endpoint or a partner is 422;
- in a test environment, an operator may, to try flows; in production, only an administrator
  (403 otherwise, before the file is read), as the contract says with
  `x-libredi-production-role`;
- every file is in the audit log, action `message.receive` (#460), with the token, the partner it
  counts for, its hash and size. The entry is written once the file is recorded; one that cannot
  be written is in the api's log;
- `POST /messages/archived`, where an endpoint names the partner, is the route of the services of
  the deployment (the connectors, the SFTP gateway's hook): they call the api on the private
  network. The api refuses it through the reverse proxy, which always says the client's address
  (`X-Forwarded-For`), and from outside the private networks (403). There an operator token may
  name any endpoint of its environments, production's too: the route trusts the services that hold
  one. A `receivedAt` still to come is recorded as the time the api received the file.

## Commands

| Command | Does |
| --- | --- |
| `pnpm check` / `pnpm fix` | Lint and format check / apply the safe fixes (Biome, whole repository). |
| `pnpm typecheck` | `tsc --noEmit` in every package. |
| `pnpm test` | Vitest (with fast-check for property tests) in every package. |
| `pnpm build` | Bundle every service into `dist/main.js` with esbuild, and the console into `services/web/dist` with Vite. |
| `pnpm --filter @libredi/edifact bench` | Benchmark the EDIFACT tokenizer, parser and serializer on a generated 10 MB interchange: throughput and memory. Never part of `verify`. |
| `pnpm --filter @libredi/edifact fuzz` | Fuzz the EDIFACT engine (`LIBREDI_FUZZ_RUNS`, `LIBREDI_FUZZ_SEED`); the tests run 300 seeded runs of each property, the CI 20,000. See [Performance](performance.md). |
| `pnpm --filter @libredi/x12 fuzz` / `bench` | The same for the X12 engine. |
| `scripts/bench-gate.sh <base> <checkout> <folder>` | The performance gate of the CI, by hand: the engine of two checkouts, measured alternately and compared ([Performance](performance.md#the-gate)). |
| `scripts/staedi-oracle.sh` | Compare the EDIFACT engine with StAEDI on the corpus, the flow fixtures and the interchanges the engine builds (needs Docker; [details](../packages/edifact/README.md#staedi-as-an-oracle)). |
| `scripts/en16931-validate.sh` | Check the UBL and CII invoices of `packages/einvoice` against the official EN 16931 validation artefacts (needs Docker; [details](../packages/einvoice/README.md#check-the-invoices-against-the-official-en-16931-rules)). |
| `pnpm verify` | `check`, `typecheck` and `test`. Run it before every push. |
| `pnpm --filter @libredi/contracts generate` | Regenerate the TypeScript types after changing a contract in `contracts/`. The tests fail when they are out of date. |
| `scripts/generate-go.sh` | Regenerate the Go code of `services/connectors/internal/generated` from the contracts. The Go job of the CI fails when it is out of date. |
| `pnpm --filter @libredi/api dev` | Run a service from source with `node --watch`. |
| `LIBREDI_DATABASE_URL=... pnpm --filter @libredi/db migrate` | Apply the migrations to a database: see the [README](../packages/db/README.md#migrations). |
| `pnpm --filter @libredi/db lint:migrations [file.sql]` | Check the migrations, and a new one before it has its number, for what would hurt an installation with data ([the rules](../packages/db/README.md#the-linter)). |
| `LIBREDI_DATABASE_URL=... pnpm --filter @libredi/db seed` | Fill a scratch database with a year of invented traffic, 2 million messages by default, to measure queries on large tables: see the [README](../packages/db/README.md#a-database-of-a-year). |
| `scripts/test-database.sh` | The tests of `packages/db` against the PostgreSQL image of `infra/postgres`, in a container removed afterwards. |
| `scripts/test-restore.sh` | Restore and verify backups that are cut, forged, incomplete or encrypted for someone else, with the real PostgreSQL, age and ssh-keygen: each is refused with nothing changed, then a good one restores (needs `docker`, `ssh-keygen`): see [Backup and restore](backup.md#restore). |
| `pnpm --filter @libredi/web dev` | Run the console with Vite; it forwards `/api` to `API_URL` (default `http://127.0.0.1:8080`, the api run as above with `PORT=8080`). Sign in with an API token. |
| `pnpm --filter @libredi/api-client generate` | Regenerate the API client after `pnpm --filter @libredi/contracts generate`. |
| `scripts/check-pins.sh` | Check that the Node.js, pnpm, Go and Biome versions agree across files. |
| `scripts/check-derived-data.sh` | Check that Git tracks no UN/EDIFACT directory file and no registry built from one ([ADR 7](adr/0007-standards-licensing.md)). |
| `scripts/check-real-data.mjs` | Check that Git tracks no file of a shadow pilot and no interchange whose parties are not fictitious; `--staged`, or as the pre-commit hook, for the files of the next commit ([pilot runbook](pilot-runbook.md#real-data-stays-off-github)). |
| `pnpm --filter @libredi/cli libredi inspect <file>` | Show an EDIFACT file, validate it (`--json`, `--registry <path>`, exit status 0, 1, 2 or 3): see the [README](../packages/cli/README.md). |
| `pnpm --filter @libredi/cli libredi convert <input> --flow <flow> --registry <path>` | Convert an EDIFACT file into the files of the ERP, or back, through a flow (exit status 0 to 4): see the [README](../packages/cli/README.md#libredi-convert) and the reference flows in [`examples`](../examples/README.md). |
| `pnpm --filter @libredi/cli libredi test <mapping>` | Run the fixtures of a mapping in the sandbox and show the differences (exit status 0, 1, 2 or 3): see the [README](../packages/cli/README.md#libredi-test). |
| `pnpm --filter @libredi/cli libredi recheck --api <url>` | Run the fixtures of the promoted mapping versions of an instance on this release's engine, before upgrading it (`LIBREDI_API_TOKEN`; exit status 0 to 4): see the [README](../packages/cli/README.md#libredi-recheck). |
| `pnpm --filter @libredi/mapping bench` | Throughput of the mapping runner, on the main thread and in the worker pool: see the [README](../packages/mapping/README.md#throughput). |
| `pnpm --filter @libredi/cli libredi registry build` | Build the EDIFACT definition registry from the UN/ECE directories ([docs](registry-generator.md)). |
| `scripts/init-env.sh` | Create `.env` from `.env.example` with a random PostgreSQL password, a first admin API token and a secret shared by the api and the connectors; an existing `.env` is never overwritten. |
| `scripts/new-admin-token.sh` | Write a new bootstrap admin token to `.env`, when the previous one expired or was used up; restart the api afterwards. |
| `scripts/install.sh` | Install a release of Libredi on a Linux server with Docker Compose and its published images, HTTPS for `--domain`, the first admin token; idempotent, `--dry-run`, `--upgrade`, `--check`; `--source . --build` installs a checkout: see the [install guide](install.md). |
| `scripts/test-install.sh` | Run `install.sh` on a fresh Docker-in-Docker machine, twice, and check the stack, the admin token, the dry run and that no secret is printed (needs a privileged container; CI: `install.yml`); `--version vX.Y.Z` installs a release, `--images <tag>` this checkout with published images, `--upgrade-from <tag>` tests an upgrade from those images. |
| `scripts/smoke-image.sh api` | Build one image, run it locked down, check health, user and shutdown (`LIBREDI_SMOKE_PREBUILT=1` tests the image already built). |
| `scripts/scan-image.sh api [<image>]` | Scan that image for vulnerabilities with Grype, or pull and scan a published one such as `ghcr.io/imapanda/libredi-api:edge` (needs `docker`, `jq`, `curl`). |
| `scripts/check-proxy.sh` | The limits of the reverse proxy on its image, with stubs behind it: requests per address, bodies, slow clients, security headers, HSTS (needs `docker`, `curl`, `jq`, `bash`; `PROXY_IMAGE` to skip the build). |
| `scripts/smoke-compose.sh` | The acceptance test: whole stack, three workers, routes, network isolation, pgmq, an encrypted backup checked and restored. |
| `scripts/e2e-compose.sh` | End to end with fictitious data (#114 over SFTP, #115 with its CONTRL; an ORDERS by mail over IMAP, its CSV as a signed webhook and its CONTRL back by mail; then partners' own SFTP and FTP servers, refusals, duplicates, limits, replay and production); `E2E_MEASURE=300` then measures the chain, `E2E_REPLICAS=60` has three connectors replicas take a burst of files, each once (#109), `E2E_CHAOS=500` kills replicas under load (#101), `E2E_DRILL=1` backs up, destroys every volume and restores ([restore drill](backup.md#the-restore-drill)), `E2E_CONSOLE=1` runs the console in a real browser (Playwright in its official image, `services/web/e2e/`, with axe and contrast). It removes its stack, volumes and images at the end, failed or not (`E2E_KEEP=1` keeps them). Needs Docker Compose, Node, pnpm, `curl` (with SMTP and IMAP), `openssl`, `sftp` and `ssh-keygen`. |
| `scripts/test-rotations.sh` | Change every secret of an installation of its own with `rotate.sh`, one of the changes killed in the middle, while an order goes through every second: none may be lost or delivered twice, and no secret printed or logged ([rotations drill](ci-cd.md#rotations-drill)). `KEEP=1` leaves the stack running. |
| `scripts/prune-backups.sh` | Remove the old backups of a folder, once the newest is recent and whole, and keep those that would be needed ([Backup and restore](backup.md#schedule)). |
| `scripts/backup.sh`, `scripts/restore.sh` | Back up, encrypted with age, and restore the database of the stack, its roles and a filesystem archive ([Backup and restore](backup.md)). |
| `scripts/check-upgrade.sh` | Before an upgrade, with the stack of the current version running and the new code checked out: run the read-only queries of `scripts/upgrade-checks/` on its database and list what the new version would refuse ([upgrades](upgrades.md#checks-before-an-upgrade)). |
| `scripts/verify-backup.sh` | Restore a backup into a throwaway PostgreSQL with no network, and check the database and every archive object ([Backup and restore](backup.md#verify)). |
| `scripts/check-stack.sh` | Say whether an installation is healthy, in one command: services, PostgreSQL, queues, messages that need a person, the scheduler, the alerts that fire, the last backup; `--quiet` for cron ([operations](operations.md#is-my-install-healthy)). |
| `scripts/dead-letters.sh list <queue>` | With `send` or `purge` in place of `list` too. The dead letters of a queue, by the thousand: what they are, sending again those whose job is still to be done, removing those nobody needs ([the dead-letter queue](operations.md#the-dead-letter-queue)). Shows what it would do without `--yes`. |
| `scripts/diagnose.sh` | The whole diagnosis of an installation: `check-stack.sh`, `check-postgres.sh` and `check-storage.sh`, then images, settings, networks, migrations, each service's database role, clocks, HTTPS, SFTP host keys, every endpoint (no transfer) and the alert channels; `--json` for a program ([operations](operations.md#diagnose-an-installation)). |
| `scripts/support-bundle.sh` | An archive to send to someone who helps: the diagnosis, the versions, the recent logs, the configuration and counts of the database, without secrets, names or documents ([operations](operations.md#a-support-bundle)). |
| `scripts/rotate.sh` | Change a secret of an installation (the database's passwords, the service secret, the connectors' token, the sealing keys, the backup key, the SFTP gateway's host keys), in an order that can be stopped anywhere and run again ([security operations](security-operations.md#rotations)). |
| `scripts/check-go-live.sh` | Before real partner traffic: `check-stack.sh`, then HTTPS, the keys kept apart, backups and their check, alerts, partner identifiers, flows of production, the SFTP gateway's users, retention; what only a person can confirm is listed ([go-live checklist](go-live-checklist.md)). |
| `scripts/check-shadow.sh` | During the shadow pilot: whether [shadow mode](pilot.md#shadow-mode) holds, in what `docker compose up` would start and in the connectors that run; exit status 1 when it is not certain. |
| `scripts/build-registries.sh` | Build the registries of the UN/EDIFACT directories into `config/registries` on the machine of an installation, with `libredi registry build` in the Node.js image of the services; `--offline` for archives downloaded elsewhere ([install](install.md#first-partner-over-sftp)). |
| `scripts/check-archive.sh` | Check the archive against the database: every file it refers to is there (and intact, with `--read`), and how many files nothing refers to; changes nothing ([operations](operations.md#the-check-of-the-archive)). |
| `scripts/check-storage.sh` | Say when the database, the archive or the backups fill up, in space or in files, for cron and node_exporter ([Backup and restore](backup.md#alerts)). |
| `scripts/upgrade-drill.sh` | Install the previous release with fictitious data and a job waiting in a queue, upgrade it to the checkout, and check that nothing was lost (`UPGRADE_FROM` another tag or commit, `UPGRADE_KEEP=1` leaves it running): see [upgrades](upgrades.md#the-upgrade-drill). |
| `scripts/check-postgres.sh` | Say what of PostgreSQL needs a person (connections, long transactions, wraparound, replication slots, dead letters, queues not drained), for cron and node_exporter ([operations](operations.md#postgresql)). |
| `scripts/smoke-postgres-image.sh` | Build the PostgreSQL image, start it, check that a message goes through a pgmq queue. |
| `scripts/smoke-proxy-image.sh` | Build the reverse proxy image, start it read-only, check its health check and its shutdown. |
| `.github/scripts/check-workflows.sh` | Check that no workflow uses `pull_request_target` or `workflow_run`, that each starts with `permissions: {}` and never asks for `read-all` or `write-all`, and that no checkout keeps the token ([CI/CD](ci-cd.md#conventions-enforced-by-the-workflows)); `test-check-workflows.sh` tests it. |
| `.github/scripts/build-image.sh`, `publish-image.sh`, `image-tags.sh` | How `images.yml` builds, tags and publishes the images to GitHub Container Registry ([CI/CD](ci-cd.md#publishing)); `test-image-tags.sh` tests the tags, `test-publish-image.sh` the publication against a registry that answers late. |
| `.github/scripts/bundle.sh vX.Y.Z <folder>` | The files of a release that `install.sh` downloads, and their `SHA256SUMS`, which `bundle.yml` signs ([CI/CD](ci-cd.md#the-files-of-a-release)). |
| `scripts/probe.sh` | The synthetic probe: a fictitious order through the intake, the worker, the translator and the connectors of an installation, in the test environment, followed until it is delivered; for cron and node_exporter ([monitoring](monitoring.md#the-synthetic-probe)). |
| `scripts/check-observability.sh` | Check the alert rules, their unit tests and the scrape configuration of `infra/observability` with `promtool`, and the example configuration of Alertmanager with `amtool`, which it downloads at pinned versions; nothing is started ([Health dashboards](health-dashboards.md), [monitoring](monitoring.md)). |
| `scripts/restart-drill.sh` | The restart drill: two replicas of the api and two of the worker, on a real PostgreSQL (needs `docker`), restarted one after the other while files come in; fails if a file is lost, recorded or mapped twice, or its delivery asked twice, or if a service does not stop by itself ([stopping and starting](operations.md#stopping-and-starting)). |
| `scripts/overload-drill.sh` | The overload drill: one replica of the api on a real PostgreSQL (needs `docker`), given the files of ten times as many senders as it has places for, with an operator and a probe beside them, then twenty files of 40 MiB at once. Fails if a file is lost, if one that was refused was recorded, if the console or the probe is refused, or if the api goes past the memory of its container ([when more comes than a replica can handle](operations.md#when-more-comes-than-a-replica-can-handle)). |
| `scripts/chaos-queue.sh` | The chaos test of the queue: worker replicas on a real PostgreSQL with pgmq (needs `docker`), killed, stopped and restarted at random; fails if a job is lost, applied twice or dead-lettered ([queue README](../packages/queue/README.md)). |
| `scripts/test-archive-s3.sh` | Run the archive conformance suite against a real S3-compatible server, Versity S3 Gateway in a container (needs `docker`): see the [archive README](../packages/archive/README.md). |
| `scripts/test-connectors-resilience.sh` | Cut and slow the network in front of a real SFTP server (OpenSSH behind Toxiproxy, in containers), and check that the connectors end their polls and pushes in time, stop on a changed host key and take a folder of 10,000 files in bounded polls (needs `docker`): see [When a partner's server misbehaves](connectors.md#when-a-partners-server-misbehaves). |
| `scripts/sftp-gateway.sh` | Set up the SFTP gateway through SFTPGo's REST API, or bring it up to date: its event rules, the account of the connectors' sweeper and its key, and the users of the partners and the ERP (`rules`, `sweeper`, `user <name>`; needs `curl`, `jq`, and `docker` for `user`): see [Install](install.md#first-partner-over-sftp). |
| `scripts/test-sftp-intake.sh` | Check what a partner's upload becomes on SFTPGo itself, in one container, with the limits of `compose.yaml` and the rules, the sweeper's account and the users that `scripts/sftp-gateway.sh` makes: recorded once, kept under a name of its own while the connectors are down, never replaced, and sent again by the sweeper whatever the partner's own limits (needs `docker`, `go`, `node`, `curl`, `jq`, `ssh-keygen`): see the [SFTP gateway](sftp-gateway.md#files-left-in-in). |
| `scripts/test-sftp-isolation.sh` | Prove that a partner's SFTP account cannot reach another partner's folder: PostgreSQL and SFTPGo of `compose.yaml`, three partners, and every way in two of them try into the third one's folder (needs `docker`, `ssh`, `sftp`, `scp`, `node`): see the [SFTP gateway](sftp-gateway.md#partners-kept-apart). |
| `scripts/test-as2.sh` | Exchange with a partner over AS2, end to end, on the Compose stack with `compose.as2.yaml`: set up through the api, an ORDERS in and a despatch out with each kind of receipt, the gateway killed in between, and no way out for it (needs `docker`, `go`, `node`, `curl`, `jq`, `openssl`): see [AS2](as2-gateway.md). `E2E_KEEP=1` leaves it running. |
| `e2e/assistant.sh` | A partner put in place through the tools of the MCP server alone, from its specification to two orders in the folder of the ERP, by a sequence of calls without any model ([remote MCP server](mcp-remote.md#from-a-specification-to-a-flow)); builds and removes a stack of its own. |

The long runs (`long-run.test.ts`) use the loops of the worker and of the api again and again while
everything fails at random, and fail when a message is lost or something is left behind. They take a
few seconds; `LIBREDI_LONG_RUN` makes them as many times longer, and `LIBREDI_SEED`, which a run that
fails prints, starts from the same draws. The one of the api needs a PostgreSQL
(`scripts/test-database.sh` runs it):

```bash
LIBREDI_LONG_RUN=50 pnpm --filter @libredi/worker exec vitest run --silent=false src/pipeline/long-run.test.ts
```

Go, from `services/connectors`:

```bash
go vet ./... && go test -race ./...
```

Without a local Go installation, from the repository root:

```bash
docker run --rm -v "$PWD/services/connectors":/src -w /src golang:1.27.5 go test -race ./...
```

The long runs (`TestLongRun…`) use the transports and the deliveries again and again while everything
fails at random, and fail when something is left behind. They take a few seconds; `LIBREDI_LONG_RUN`
makes them as many times longer:

```bash
LIBREDI_LONG_RUN=50 go test -race -run TestLongRun ./internal/outages ./internal/jobs
```

Some tests need servers, and are skipped without them: PostgreSQL with pgmq
(`LIBREDI_TEST_DATABASE_URL`, the image of `infra/postgres`) for the leases and the jobs, and an
SFTP and FTP server for the replicas that poll them under leases (#109):
`LIBREDI_TEST_SFTP_ADDR`, `LIBREDI_TEST_FTP_ADDR` (plain FTP), `LIBREDI_TEST_SERVER_USER` and
`LIBREDI_TEST_SERVER_PASSWORD`, a user of both. The Go job of the CI starts SFTPGo, the image
of `compose.yaml` (in memory, with one fictitious user), for them. The test of a replica that
dies ends its PostgreSQL session with `pg_terminate_backend`, which needs a superuser or
`pg_signal_backend`: point it at a test database, never a production one.

## TypeScript conventions

- **No build step for packages.** A workspace package exports its `src/*.ts` files. Node.js
  (type stripping), Vitest and esbuild read them directly, so imports carry the `.ts`
  extension and only erasable syntax is allowed (no `enum`, no parameter properties).
  Each service is bundled into one file for its image.
- **Strict compiler**: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  `noPropertyAccessFromIndexSignature`, `verbatimModuleSyntax`
  ([`tsconfig.base.json`](../tsconfig.base.json)).
- **Shared versions** live once, in the `catalog:` of
  [`pnpm-workspace.yaml`](../pnpm-workspace.yaml); packages refer to them with `"catalog:"`.
- **Supply chain**: pnpm ignores versions published less than 7 days ago
  (`minimumReleaseAge`, the same cooldown as Dependabot) and runs no dependency install
  script unless it is listed in `allowBuilds`.

### Lint and format: Biome

[Biome](https://biomejs.dev/) lints and formats the whole repository with one command
(`pnpm check`). It was preferred to ESLint with typescript-eslint and Prettier because it is a
single dependency instead of about a hundred packages to pin and review, which matters for a
gateway that handles partner data, and because it runs in milliseconds. It ships the rules we
need most: `noFloatingPromises` and `noMisusedPromises` (async code that silently drops
errors). Revisit if we need a rule only typescript-eslint has.

Rules beyond Biome's recommended set ([`biome.json`](../biome.json)):

- floating and misused promises are errors;
- `import type` for type-only imports, no non-null assertions (`!`);
- `console` only through `console.info` and `console.error` (services log JSON lines);
- `useLiteralKeys` is off: it conflicts with `noPropertyAccessFromIndexSignature`, which makes
  `process.env["PORT"]` the correct spelling.

Formatting: 2 spaces, double quotes, semicolons, 100 columns, LF
([`.editorconfig`](../.editorconfig) covers every other file type).

## One image per service

Each service has its own `Dockerfile` and its own CI job. The TypeScript images build from the
repository root (the shared packages are in the context); `connectors` builds from its own
directory.

- Multi-stage builds; the TypeScript images ship one bundled `dist/main.js` on
  `node:26.15.1-alpine`, the Go image one static binary on distroless.
- Non-root user, no write access needed (Compose runs them read-only, without capabilities).
- Base images are pinned by tag **and digest**; Dependabot proposes updates. No `# syntax=` line: the
  frontend is that of BuildKit, itself pinned in the published builds
  ([CI/CD](ci-cd.md#publishing)). The runtime stage
  upgrades the Alpine packages (`apk upgrade`) and the Node.js images drop npm.
- Every image is scanned for vulnerabilities in CI and every week (`scripts/scan-image.sh`,
  see [CI and release](ci-cd.md)); a new service adds its image to that script.
- `HEALTHCHECK` runs `main.js healthcheck` (or `connectors healthcheck`), which probes the
  local `/readyz`: healthy means that it can do its work. Distroless has no `curl` or shell, so the
  binary checks itself.
- `org.opencontainers.image.source` points to the repository, so that GitHub Container
  Registry links an image to it. `images.yml` publishes every image on `main` and on release
  tags, signed and attested ([CI/CD](ci-cd.md#publishing)).
- Services stop cleanly on `SIGTERM`, within the `stop_grace_period`, and wait for what they need as
  they start ([stopping and starting](operations.md#stopping-and-starting)): `runService` of the
  service kit does both for a TypeScript service, given `start`, `onShutdown`, `onClose` and
  `readiness`; `cmd/connectors/main.go` does for the connectors.

One image and one CI job per service, and no service importing another service's code, are
decision 1 of [ADR 10](adr/0010-service-boundaries-and-communication.md): code shared between
services lives in `packages/*` and language-neutral interfaces in `contracts/`. One package reads
the code of two services, and nothing of it ships: `packages/simulation`, which tests the worker and
the intake together and would prove nothing on a copy of them.

To add a service, copy `services/api` (or `services/connectors`), then:

1. add its filter to the `changes` job of [`ci.yml`](../.github/workflows/ci.yml), and its
   name to the `IN(...)` list of the `plan` step (TypeScript services only);
   Also add it to the list `CHANGES='[...]'` of the same step, which a manual run uses;
2. add its directory to the `docker` entry of
   [`dependabot.yml`](../.github/dependabot.yml);
3. add it to `compose.yaml` with its networks, to the
   [Caddyfile](../infra/caddy/Caddyfile) if it must be reachable from outside, to the `case` of
   `scripts/smoke-image.sh`, `scripts/scan-image.sh` and `.github/scripts/build-image.sh`, to the
   matrices of [`images.yml`](../.github/workflows/images.yml) and
   [`image-scan.yml`](../.github/workflows/image-scan.yml), and to the Dockerfile list of
   `scripts/check-pins.sh`;
4. run `pnpm install` and commit the lockfile: the CI and the Docker builds use
   `--frozen-lockfile`.

A new TypeScript service is picked up by the pnpm workspace on its own (`services/*`).

## PostgreSQL and the job queue

The `postgres` image adds [pgmq](https://github.com/pgmq/pgmq) to PostgreSQL 18 by running its
SQL file at first start (the "SQL-only" installation): no extension to compile, so the same
queue works on any managed PostgreSQL. The file is downloaded at build time from a tagged
release and verified against a SHA-256 checksum. To upgrade, change the tag and the checksum
in [`infra/postgres/Dockerfile`](../infra/postgres/Dockerfile) and follow pgmq's
`UPDATING.md`: the unversioned SQL install only supports a fresh database.

## The reverse proxy image

The `proxy` is Caddy built from its sources, not the image of Docker Hub: that one holds the binary
of a release, whose compiled-in libraries (`golang.org/x/net`, ...) and Alpine packages are often
fixed later, and the proxy is the one container that faces the network.
[`infra/caddy/Dockerfile`](../infra/caddy/Dockerfile) builds the `main.go` and `go.mod` next to it
(Caddy with the modules of its standard distribution, a limit of requests and, in `connlimit`, our
limit of connections, at the versions of `go.mod`), then copies the binary onto an Alpine that runs
`apk upgrade`; `caddy version` runs during the build, and the
binary keeps the one capability it needs, `cap_net_bind_service`, as a permitted capability. In
`compose.yaml` it starts with `cap_drop: [ALL]`, no capability added, `no-new-privileges`, and the
sysctl `net.ipv4.ip_unprivileged_port_start=0`; a container that adds `NET_BIND_SERVICE` instead
(as `scripts/smoke-proxy-image.sh` does) still starts, thanks to the file capability. To update
Caddy, change its version in `go.mod` and run `go mod tidy` in `infra/caddy`; to take the fix of a
library before Caddy does, `go get <module>@<version>` there. Dependabot proposes both, and the base
images of the Dockerfile. `scripts/scan-image.sh proxy` fails on a high or critical vulnerability
that has a fix, in the Compose job of the CI and every week.

One exception is written down: `github.com/go-jose/go-jose/v3` is compiled in through Caddy's
internal certificate authority (`smallstep/certificates`), and three advisories name it
(GHSA-mgcc-cww5-fp2q, GHSA-4w3g-jfj2-cw2q, GHSA-vvm8-gf78-28g4: a denial of service or a panic on
a crafted JWK, JWS or JWE) with no fixed version of v3: the fix is in v4, which smallstep does not
use yet (`go.step.sm/crypto` 0.92 moves to it, but needs a `smallstep/certificates` newer than the
0.30.2 that Caddy 2.11.9 requires, and the proxy no longer builds with it). The proxy never parses
JOSE data from outside: it has no `acme_server`, its admin endpoint is off and its Caddyfile is
ours; the internal authority of the `tls` profile only signs. So `allow-ghsas` of the dependency
review in `ci.yml` lists these three advisories, and nothing else. Look at it again at each Caddy
update, and remove the line when Caddy's go-jose is v4 only.

## Versions to bump together

| Pin | Where |
| --- | --- |
| Node.js | `.nvmrc`, `engines.node` in `package.json`, the two `FROM` lines of each TypeScript `Dockerfile`, `--target=node26` in each service's `build` script, the major of `@types/node` in `pnpm-workspace.yaml`, `.devcontainer/devcontainer.json`, this page |
| pnpm | `packageManager` and `engines.pnpm` in `package.json`, the `npm install` line of each TypeScript `Dockerfile`, `.devcontainer/devcontainer.json`, this page |
| Go | `go.mod` of `services/connectors`, `tools/codegen`, `infra/caddy` and `tools/as2-partner`, the build `FROM` line of `services/connectors/Dockerfile`, `infra/caddy/Dockerfile` and `infra/postgres/Dockerfile` (which builds age), `.devcontainer/devcontainer.json`, this page |
| Biome | the `catalog:` of `pnpm-workspace.yaml` and the `$schema` URL of `biome.json` |

Dependabot proposes the Docker and npm updates and leaves the other places alone, so
`scripts/check-pins.sh` runs in CI and fails when two of them disagree: change them in the
same pull request. Dependabot's `ignore` rules keep `node`, `postgres` and `@types/node` on
their current major: moving to a new Node.js LTS is a deliberate pull request.
