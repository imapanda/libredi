# Threat model

> Status: **first version, 1 December 2026, to be reviewed by a human maintainer.** It was drafted
> by an AI assistant from the repository, the ADRs and the pull requests open at the time, so that
> the review starts from something concrete. The acceptance criterion of
> [#148](https://github.com/imapanda/libredi/issues/148) is that it is published; the goal of
> [#146](https://github.com/imapanda/libredi/issues/146) is that it is **reviewed**: see
> [Review](#review).

Libredi moves business documents between companies, for partners who are not trusted and for an
ERP that is. It is meant to be exposed to partners and to the Internet, self-hosted or as a hosted
offer for several customers. This page says what is protected, from whom, what stands in the way
today, and what does not yet. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## How to read it

- **In place** means it is in the repository and tested, with a link. **In review** means a pull
  request that is open at the time of writing. **Designed** means an ADR or a guide says what to do
  and the code is not there. **Gap** means nothing yet, and says which issue, or that one is to
  open.
- Most services are skeletons today (`api`, `worker`, `web`), so a large part of this page is a
  list of what the **design** must hold to. The mapping sandbox, the EDIFACT engine, the container
  and network layout, the pipeline and the supply chain exist and are described as they are.
- Risk is written for the intended deployment: one instance on the Internet, partners of unequal
  quality, a hosted offer later.

## What is protected

| Asset | Why it matters |
| --- | --- |
| **Partner documents** (orders, despatch advices, invoices, their raw bytes and outputs) | Commercial data of two companies; the archive keeps them for years |
| **Partner configuration and specifications** (identifiers, endpoints, mappings, the specification a partner sends) | Confidential, and the source of what Libredi sends in the customer's name |
| **Credentials and keys** (SFTP passwords and keys, AS2 private keys and certificates, API tokens, the database password, the key that encrypts the others) | Whoever holds them can send and read as the customer |
| **Integrity of what is sent** (the mapping that ran, the numbering of interchanges, the archive) | A wrong order or a repeated interchange is a business incident, and the archive is the proof |
| **Availability of the flow** | EDI is business-critical: a stopped flow stops shipments |
| **Accounts and audit log** (console users, MCP users, roles) | Who did what, and the answer to "who promoted this mapping" |
| **The pipeline and the images** (source, dependencies, release) | A compromise here reaches every installation |

## Who the attackers are

| Attacker | Can |
| --- | --- |
| **A partner**, malicious or compromised | Send documents, files and connections through the transports it is given; read what is sent to it |
| **Someone on the Internet** | Reach the proxy, the SFTP and AS2 ports, the public parts of any partner endpoint |
| **A user with a narrow role**, or a stolen API token | Call the API and the console with that role |
| **An author of a mapping or a specification**: a person, or an AI assistant drafting from a partner's text | Write expressions that run in the translator; write text that an assistant reads |
| **The ERP side**, compromised | Drop files in the folders Libredi reads |
| **An insider with access to the host or the registry** | Read the database, the archive, the environment |
| **A supply-chain attacker** | Publish a bad dependency, image or action |
| **Another customer** (hosted offer, later) | Everything above, from inside the platform |

## Trust boundaries

```mermaid
flowchart LR
    subgraph Untrusted["Untrusted: Internet, partners"]
      P[Partners]
      U[Users and AI assistants]
    end
    subgraph Edge["edge network"]
      PX[reverse proxy]
      API[api]
      MCP[mcp]
      WEB[web]
    end
    subgraph Internal["Internal: db, work, egress networks"]
      WK[worker]
      TR[translator]
      CN[connectors]
      GW[sftp and as2 gateways]
      DB[(PostgreSQL)]
      AR[(archive)]
    end
    ERP[ERP folders and API]
    P -->|SFTP, AS2, HTTP, mail| GW
    P <-->|egress| CN
    U --> PX --> API
    PX --> MCP --> API
    PX --> WEB
    GW --> API
    API --- DB
    WK --- DB
    WK -->|HTTP| TR
    API --- AR
    WK --- AR
    TR -.->|reads and writes by hash| AR
    CN --- DB
    WK --- ERP
```

Four boundaries carry the model: **partner to platform** (the transports), **user to platform**
(console, API, MCP), **service to service** (internal HTTP, queues, database, archive), and
**platform to supply chain** (code and images going in).

## Partners and transports

| Threat | Controls | Status |
| --- | --- | --- |
| A partner **spoofs another** (a sender identifier it does not own) | The flow is chosen by the endpoint the file arrived on, plus the interchange identifiers and qualifiers, which must match the partner of that endpoint; a mismatch is an error, not a guess | Designed ([architecture](architecture.md)); **gap** until the intake exists (#83) |
| A partner sends a **hostile or malformed EDIFACT file** (a parser that loops, a huge file, a bad charset) | The tokenizer and parser are written for untrusted input and fuzzed with damaged and random files, and a gate fails a pull request that slows the engine ([#226](https://github.com/imapanda/libredi/pull/226), `packages/edifact/src/fuzz.test.ts`) | In place; the bound on the size of a file at the transports is a gap to settle with the intake |
| A file or a message is **sent twice**, or replayed by an attacker | Duplicate detection on the content hash and on partner plus interchange reference; every job is idempotent; at-least-once delivery with leases that fence a slow replica ([#282](https://github.com/imapanda/libredi/pull/282)) | Designed ([#97](https://github.com/imapanda/libredi/issues/97)); jobs in review |
| **SFTP credentials guessed or stolen**, or a partner server **impersonated** | One SFTPGo user per partner endpoint, confined to its folders, with the host keys fixed and mounted from a secret ([SFTP gateway](sftp-gateway.md)); when Libredi connects to a partner's SFTP the host key is **always** verified (a fingerprint or a known-hosts file is required, no option to skip it: `services/connectors/internal/remote/sftp.go`) | Gateway designed; remote client in place |
| **AS2**: stolen private key, forged MDN, wrong certificate | Keys and certificates in the database encrypted at rest, expiry alerts, signature and encryption checks, an interoperability gate before the service is accepted | Designed ([#168](https://github.com/imapanda/libredi/issues/168), [#169](https://github.com/imapanda/libredi/issues/169)); gap until built |
| **Forged webhook**, or a request to an address on the internal network (**SSRF**) | Inbound webhooks are signed; outbound calls leave through the `egress` network of the `connectors` service only, which cannot reach the database or the other services (`compose.yaml`); an allow-list of destinations per endpoint is still to decide | Network in place; signatures in review in the connectors work; **gap**: destination allow-list and blocking of private ranges |
| **Path traversal** or an oversize name in a file name or a folder configuration | Files are archived by hash, so a name from outside is not needed to store one; wherever a name from outside becomes a path (a drop folder, a remote directory), it must be cleaned and kept inside the folder of the endpoint | Designed; **to verify in the connectors review** |
| A **poison file** that fails on every poll and blocks the others | Quarantine after repeated failures, with an alert | Gap ([#275](https://github.com/imapanda/libredi/issues/275)) |
| **XML or CSV sent to the ERP** carries an injection (a formula in a CSV cell, markup in an XML value) | The XML writer escapes every text and attribute and refuses characters XML 1.0 does not allow (`packages/erp-formats/src/xml.ts`); there is **no XML reader** and so no external entities. A CSV cell that starts with `=`, `+`, `-` or `@` is written as it is: the ERP is an importer, not a spreadsheet, but a person who opens the file would see a formula | XML in place; **gap**: decide whether CSV writers neutralise formulas (a setting per format, off for importers) |

## The console, the API and the MCP server

| Threat | Controls | Status |
| --- | --- | --- |
| **Stolen or guessed credentials**, session theft | API tokens that can be revoked and are never returned or logged after they are created; login, roles and sessions with expiry for the console | API tokens in review ([#264](https://github.com/imapanda/libredi/pull/264)); login and sessions designed ([#81](https://github.com/imapanda/libredi/issues/81), [#118](https://github.com/imapanda/libredi/issues/118)) |
| A user does **more than their role** (privilege escalation, a missing check on a route) | One permission per route, checked in one place, tested for each role; the console shows what the API allows and enforces nothing itself | In review; the review of every permission is [#149](https://github.com/imapanda/libredi/issues/149) |
| **Cross-environment access**: a test token reaching production | Roles and tokens scoped to an environment | Gap ([#274](https://github.com/imapanda/libredi/issues/274)) |
| **Promotion to production** by a script, a token or an assistant | Promotion is a human action in the console or API, behind a fixture gate; configuration is promoted, never edited live in production; every promotion is audited ([ADR 8](adr/0008-mcp-scope.md)) | Designed ([#82](https://github.com/imapanda/libredi/issues/82), [#133](https://github.com/imapanda/libredi/issues/133)) |
| **Injection**: SQL, header, a log line written by a caller | Queries are parameterised; identifiers that go into logs, spans and metrics are checked (a UUID or a short token) and never become a metric label (`packages/service-kit`, [#277](https://github.com/imapanda/libredi/pull/277)) | Logs in review; SQL designed |
| **XSS and CSRF in the console**; secrets in a response | A React console that does not render markup from data; sessions that browsers do not send across sites; secrets are write-only: a screen shows that one is set, never its value | Designed; **review with the console** |
| **Brute force and flooding** of the API, the console or a transport | Request size limits and bounded in-flight work exist in the translator ([#254](https://github.com/imapanda/libredi/pull/254)); rate limiting at the proxy and per token does not | **Gap**: to open |
| **Audit log altered or incomplete** | Append-only table, written in the transaction of the action; every MCP action recorded | Designed ([#134](https://github.com/imapanda/libredi/issues/134), [#138](https://github.com/imapanda/libredi/issues/138)) |
| **Prompt injection through a partner's document or specification**: text that an assistant reads and that tells it to act | The MCP server calls only the `api`, with the rights of the user; **write tools act on the test environment only**; promotion is never a tool; low-confidence fields of a drafted mapping block promotion until a person accepts them; read tools return data, not instructions, and say where each piece came from; every action is audited ([ADR 8](adr/0008-mcp-scope.md)) | Local read-only server in place ([`docs/mcp-local.md`](mcp-local.md)); remote server and action tools designed ([#136](https://github.com/imapanda/libredi/issues/136), [#139](https://github.com/imapanda/libredi/issues/139)) |
| **A specification or a sample is sent to a model the customer did not choose** | Partner specifications are tenant data, sent only to the model the user configured (bring your own key), never committed (ADR 8); the repository refuses UN/EDIFACT directory data ([ADR 7](adr/0007-standards-licensing.md), `scripts/check-derived-data.sh`) and its contribution rules forbid real partner data ([CONTRIBUTING](../CONTRIBUTING.md)) | In place for the repository; designed for the product |

## Mappings: untrusted code in the translator

A mapping is a JSONata expression per field, written by a person or drafted by an assistant from a
partner's text. It must be treated as hostile code.

| Threat | Controls | Status |
| --- | --- | --- |
| **Running code or reading the machine**: `$eval`, the clock, randomness | Refused by the compiler, which reads the syntax tree, and replaced by functions that throw; the output depends on the input alone (`packages/mapping/README.md`) | In place; the case of a name bound elsewhere in the expression is in review ([#257](https://github.com/imapanda/libredi/pull/257)); `$toMillis` no longer reads the machine's time zone ([#287](https://github.com/imapanda/libredi/pull/287)) |
| **Taking all the time or the memory**: an infinite recursion, a backtracking regular expression, a huge range, a string that doubles | Limits on time, recursion depth, sequence length, padding, string length and output size; a worker that does not answer is terminated; a heap limit per worker | In place |
| **A document that aborts the translator** by exhausting memory in one allocation | Each worker in a process of its own, so that V8 aborts the worker and not the service ([#294](https://github.com/imapanda/libredi/pull/294)) | In review; **threads, the previous default, could be aborted two times in six** |
| **A hostile input** (a circular object, a `Map`, a bomb of shared branches) | The input must be JSON, checked before it is sent and before it runs ([#299](https://github.com/imapanda/libredi/pull/299)) | In review |
| **Prototype pollution** through an output with a `__proto__` key | Outputs are built so that such a key is data; the README tells callers not to merge outputs with `target[key] = value` | In place; documented ([#299](https://github.com/imapanda/libredi/pull/299)) |
| **The translator reaches the database, the Internet or another tenant** | It is on an internal network with nothing else but the worker, no database access, no state: a bytes-in, result-out service ([`compose.yaml`](../compose.yaml), [ADR 10](adr/0010-service-boundaries-and-communication.md)) | In place |
| **The translator reads any file of the archive** by naming its hash | The archive is addressed by SHA-256 and the translator trusts the worker that calls it. A hash is a capability, but it is not scoped to an environment or a tenant | **Gap**: scope archive references to an environment before the hosted offer ([#93](https://github.com/imapanda/libredi/issues/93)) |
| A mapping that **looks right and is wrong** (silently drops a field) | Fixtures with expected outputs are the gate to promotion; a mapping version is promoted, never edited; a drafted mapping carries a confidence and a specification reference per field | Designed ([#145](https://github.com/imapanda/libredi/issues/145)) |

## Data stores and secrets

| Threat | Controls | Status |
| --- | --- | --- |
| **One service reads another's data** (a bug or a compromise) | One PostgreSQL schema and role per service with least privilege; `translator`, `web` and `mcp` have no database access ([ADR 10](adr/0010-service-boundaries-and-communication.md)) | Designed; roles with the schema (milestone 3) |
| **Archive tampered with or damaged** | Content-addressed, written once, checked against its hash when read: a file that does not match is an error, never a result ([#94](https://github.com/imapanda/libredi/issues/94); the translator's own driver does the same, [#254](https://github.com/imapanda/libredi/pull/254)) | In place for the driver; shared drivers in progress |
| **Secrets in the repository, an image, a log or a configuration** | A secret is named by an environment variable or a file, never written: Docker secrets can be mounted ([`services/connectors/internal/secret`](../services/connectors/internal/secret/secret.go)); secret scanning with push protection on the repository; no secret in a metric label or a log line | In place for connectors and the repository |
| **Secrets at rest in the database** (SFTP passwords, AS2 keys, tokens) readable by whoever reads a backup | Encrypted with a key held outside the database, with a way to rotate it | **Gap** ([#147](https://github.com/imapanda/libredi/issues/147)) |
| **A backup that leaks, or that does not restore** | Backups of the database and the archive, encrypted, with a tested restore | In review ([#151](https://github.com/imapanda/libredi/issues/151), [#270](https://github.com/imapanda/libredi/pull/270)) |
| **Partner data in logs, traces and metrics** | Logs and spans carry identifiers, never documents; ids are validated; metric labels never come from input (cap of 1000 label sets); error messages of the validator quote a value from the document, so **logs may contain a fragment of a document** | Identifiers in review ([#277](https://github.com/imapanda/libredi/pull/277)); **gap**: decide how much of a value an error may quote, and whether logs are customer data |
| **A queue message lost or run by two replicas** | Leases and a fencing attempt: a replica that is slow cannot complete a job another one has taken; poison jobs are dead-lettered; a stop gives jobs back at once ([#282](https://github.com/imapanda/libredi/pull/282)); the chaos test is [#101](https://github.com/imapanda/libredi/issues/101) | In review; PostgreSQL version in milestone 3 |

## The platform

| Threat | Controls | Status |
| --- | --- | --- |
| **A compromised container** reaches more than it should | Every service runs read-only, without capabilities (`cap_drop: ALL`), with `no-new-privileges`, as a non-root user, with an `init`; the images hold one bundled file (and a static binary on distroless for `connectors`); networks decide who may talk to whom (`db` and `work` are internal, `egress` is for `connectors` only) | In place (`compose.yaml`, `scripts/smoke-image.sh`, `scripts/smoke-compose.sh`) |
| **Reaching a service without the proxy**, or **DNS rebinding** | No service publishes a port; only the proxy listens on the host, on `127.0.0.1`; it answers only to the expected host names | In place (`infra/caddy/Caddyfile`) |
| **Traffic read or altered in transit** | The Compose proxy listens on plain HTTP (`auto_https off`): a TLS-terminating proxy or tunnel in front of it is required, and the install guide says so; the transports use their own protocols (SFTP, AS2 signing and encryption) | Documented ([install guide](install.md)); **gap**: a TLS profile in Compose |
| **A vulnerable base image or package** | Base images pinned by digest; every image is built and scanned in CI and every week, failing on a high or critical vulnerability that has a fix; the weekly run catches new ones ([CI](ci-cd.md#image-scan)); images are rebuilt on both architectures | In place; arm64 builds in review ([#260](https://github.com/imapanda/libredi/pull/260)) |
| **Exhausting a host** (memory, CPU, processes) | Timeouts, in-flight limits and heap limits inside the services; no memory or CPU limit on the containers in `compose.yaml` | **Gap**: resource limits and a readiness that stops routing to a busy replica |
| **A stolen metrics or trace endpoint** | Metrics are on a separate port, off by default, never a route of the service; traces go where `OTEL_EXPORTER_OTLP_ENDPOINT` says ([#277](https://github.com/imapanda/libredi/pull/277)) | In review |

## The repository and the supply chain

| Threat | Controls | Status |
| --- | --- | --- |
| **A malicious change merged** | Changes only through pull requests, squash merge, required checks (`CI result`, `PR title`, `DCO`), signed commits, linear history, no force push, nobody can bypass the ruleset; DCO sign-off on every commit ([ADR 9](adr/0009-developer-certificate-of-origin.md)) | In place ([CI](ci-cd.md#repository-protection)) |
| **A compromised dependency** | Lockfile; pnpm refuses releases younger than 7 days (`minimumReleaseAge`); Dependabot waits 7 days before it proposes an update; dependency review blocks a pull request that adds a known vulnerability of moderate severity or more; CodeQL for TypeScript, Go and the workflows; OpenSSF Scorecard; Libredi keeps its dependencies few (the observability and job code of #277 and #282 add none) | In place |
| **A compromised action or workflow** | Actions pinned to a full commit SHA and refused otherwise; `permissions: {}` by default and each job asks for what it needs; no `pull_request_target`, no `workflow_run`; `zizmor` and `actionlint` in CI; third-party binaries are downloaded at a pinned version and checked against a pinned checksum (Grype) | In place |
| **A tampered release or image** | Releases are immutable once published; tags cannot be moved. Images are **not published yet**: when they are, they need an SBOM and a signed build provenance attestation | Gap by design ([#18](https://github.com/imapanda/libredi/issues/18), a decision of the maintainer) |
| **Licence or data contamination**: UN/EDIFACT directory data, GPL data, a partner's real files | No derived directory data enters the repository or the images, and a script fails the build if Git tracks one; test data is synthetic and real partner data is refused by the contribution rules; GPL data is used for cross-checks only ([ADR 7](adr/0007-standards-licensing.md), [ADR 3](adr/0003-reuse-before-build.md)) | In place |
| **A third-party component with a bad record or terms** (SFTPGo, OpenAS2) | Run unmodified as containers, pinned, scanned like ours; attribution and source-link terms honoured ([SFTP gateway](sftp-gateway.md)) | Designed |

## The hosted offer (later)

Everything above holds, and **another customer is the attacker**. What must be true before two
customers share an instance: row-level security on every table with the customer in it
([#175](https://github.com/imapanda/libredi/issues/175)), archive references and queue messages
scoped to the customer, per-customer keys for secrets, per-customer limits so that one customer
cannot starve another, metering that cannot be reset by the customer, and a threat model update
that treats the platform operators as an attacker too. None of it exists; this section is the list.

## What to do first

In this order, because each item removes the most risk for the least work, and none is built yet:

1. **Encrypt secrets at rest** ([#147](https://github.com/imapanda/libredi/issues/147)), before
   any credential is stored.
2. **Scope tokens and roles to an environment** ([#274](https://github.com/imapanda/libredi/issues/274))
   and review every permission ([#149](https://github.com/imapanda/libredi/issues/149)), before the
   API is exposed.
3. **A TLS profile for Compose, and rate limiting at the proxy**: today the install guide says to put
   TLS in front, and nothing limits a flood.
4. **Resource limits on the containers** and a readiness that stops routing to a replica that is full.
5. **Scope archive references to an environment**, so that the hash of a file is never enough to
   read it ([#93](https://github.com/imapanda/libredi/issues/93)).
6. **Allow-list the destinations of outbound webhooks and remote servers**, and refuse private
   ranges, before the connectors are given to a user.
7. **Decide what an error may quote of a document**, and whether logs are customer data, before
   anything is logged in production.
8. **Quarantine poison files** ([#275](https://github.com/imapanda/libredi/issues/275)) and run the
   chaos test ([#101](https://github.com/imapanda/libredi/issues/101)).

Issues 3, 4, 6 and 7 do not exist yet; a maintainer decides which to open.

## Review

This page is reviewed when a transport, a tool, a role or a service is added, and at least before
each release. A review answers three questions: has an asset or an attacker been added? Has a
boundary moved? Has a "designed" row become code, and does the code do what the row says?

| Date | By | What |
| --- | --- | --- |
| 2026-12-01 | an AI assistant (Claude) | First version, from the repository and the open pull requests. **Not reviewed by a person**: rows marked "in place" were checked against the code, rows marked "designed" were taken from the ADRs and issues |
