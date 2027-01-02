# Architecture

> Status: **as built for the release candidate v1.0.0-rc.1** (12 December 2026,
> [production readiness](production-readiness.md)); what merged since is in the history of `main`,
> and what is still in review in the open pull requests.
> Decisions are recorded in [`docs/adr`](adr/); the decisions taken during the night of
> 30 November are gathered in [ADR 12](adr/0012-message-flow-between-services.md), which this
> page does not repeat.

## Core concepts

| Concept | What it is |
| --- | --- |
| **Instance** | One deployment of Libredi, for example the Compose stack on your own server. In a future hosted offer (milestone 10, which does not exist today), it would be the space of one customer. |
| **Environment** | `test` or `production` inside an instance. Each has its own partners' endpoints, mapping versions, numbering counters, archive and messages. Configuration is promoted from test to production, never edited live in production. |
| **Partner** | A trading partner and its identifiers (GLN, SIRET, EDIFACT/X12 interchange IDs and qualifiers). |
| **Endpoint** | How bytes travel to or from a partner or the ERP: an SFTP folder of the gateway, a remote SFTP or FTP server, an AS2 station, an HTTP webhook, a mailbox, a local drop folder. |
| **Flow** | Partner + direction + message type + version: the mappings, the ERP format and, outbound, the envelope. The api stores it per environment, with its mapping versions; the worker runs it as stored (#452). A file (`flow.yaml`, [`examples/flows`](../examples/flows)) writes one, checked by the contract `contracts/flow` (#255), and `libredi flow import` imports it. |
| **Mapping** | A versioned, declarative file that turns a parsed message into a canonical document (and back), with its fixtures as tests ([`contracts/mapping`](../contracts/mapping/README.md)). |
| **Canonical document** | Libredi's neutral model of a business document: an order, its changes, its response, a despatch advice, a receiving advice, an invoice ([`contracts/canonical`](../contracts/canonical/README.md)). Partner mappings target it; ERP formats read and write it. |
| **Message** | One document travelling through Libredi, with its raw bytes in the archive, its state history, its errors and its links to related messages. |

## Message lifecycle

```mermaid
stateDiagram-v2
    [*] --> Received: raw bytes archived (immutable, hashed)
    Received --> Duplicate: same hash or same interchange reference
    Received --> Parsed: syntax OK (envelope, segments)
    Parsed --> Validated: directory and partner rules OK
    Validated --> Mapped: canonical document built, output rendered
    Mapped --> Delivered: written to destination, confirmed
    Delivered --> Acknowledged: the partner accepts it (CONTRL)
    Delivered --> Failed: the partner rejects it (CONTRL)
    Validated --> Acknowledged: a partner's CONTRL, once read
    Received --> Failed
    Parsed --> Failed
    Validated --> Failed
    Mapped --> Failed
    Failed --> Delivered: late result of a delivery resent by hand
    Delivered --> [*]
    Acknowledged --> [*]
```

The states are the `state` of a message in the API (`contracts/openapi/api.yaml`). The intake
records `received` or `duplicate`; the transitions after it are the worker's pipeline (#316, #319),
each with its time, component and configuration in the history of the message
(`@libredi/lifecycle`, #248).

## Services

Each service is its own image, in one monorepo, written in TypeScript except `connectors` in Go
([ADR 4](adr/0004-language-per-service.md), [ADR 10](adr/0010-service-boundaries-and-communication.md)).
Business rules live in the worker and in the mappings.

| Service | Role | On `main` |
| --- | --- | --- |
| `api` | REST API: tokens and roles, configuration (partners, endpoints, mappings, flows, promotion), message intake, queries for the console and the MCP server. | Tokens and roles limited to environments (#264, #361); intake archive first and idempotent (#273, #326, #331); configuration and promotion on PostgreSQL (#295, #380); replay (#370); audit log of every write (#344, #460); alert settings (#336); endpoint secrets sealed (#475); sample validation and mapping runs in test (#366); rate limits and timeouts (#432) |
| `worker` | The state machine of messages: parse, validate, map (through the translator), render, deliver (through the connectors), acknowledgements, alerts, scheduled jobs. | The pipeline on PostgreSQL, the archive and the translator (#316, #319); replay (#271); CONTRL written and matched (#411, #447); the sender of an interchange checked against its partner (#485); schedules and alert sweeps (#263, #447) |
| `translator` | Runs mappings: `POST /v1/mappings/run` takes the input by archive reference and returns the output by reference, in a pool of sandboxed workers. | REST interface (#254), the mapping pool (#236, #330), workers in child processes (#247, #381) |
| `connectors` | Every transport Libredi starts or polls: push to and poll remote SFTP/FTP servers, local drop folders, IMAP and SMTP, webhooks; the hook of the SFTP gateway; deliveries from the `connectors_deliver` queue. | SFTP and FTP under leases (#239), mail with DKIM or DMARC (#267, #308), the shared archive (#310), the SFTP gateway hook and its sweeper (#292, #446), the delivery queue (#300), alerts (#360), certificate and host key alerts (#329), the connection test of an endpoint (#349), sealed secrets (#475), jobs checked against their schemas (#473) |
| `sftp-gateway` | SFTPGo, for partners and the ERP to drop and pick up files; an upload calls the hook of `connectors`. | In Compose with its own database (#289), partners kept apart (#450) |
| `as2-gateway` | AS2 send and receive, signatures, encryption, MDN. | OpenAS2 in an image of our own (ADR 13), behind the `as2` profile, off by default: planned for v1.1. It has no database and no way out: the connectors give it its partners and its files through two folders, and carry what it sends ([AS2](as2-gateway.md)) |
| `web` | The console: sign-in, dashboard, messages and their detail, partners, endpoints, flows, tokens, the mapping editor. | #265, #295, #298, #307; the detail of a message (#431), replay (#370), audit log (#344), alert settings (#336), the connection test (#357), completion in the mapping editor (#337), differences before promotion (#333) |
| `mcp` | MCP server for AI assistants, through the `api` with the caller's token. | The local server `libredi-mcp` (#223, #343); the service, with tools for what an operator reads everywhere and does in test, over Streamable HTTP behind an API token (#334, #366, #372), every call in the audit log (#345) |
| `postgres` | State, configuration, queues (pgmq). | The M3 schema (#237, #318) with login roles per service (#430), the outbox (#251), pgmq, watched (#443) |
| archive | Raw and rendered files, by SHA-256. | A shared folder, written by the api and the connectors (#310); the `@libredi/archive` package with filesystem and S3 backends (#229), and retention policies with a dry run (#241), which the worker applies every hour (#456, #496) |

## Communication

Decided in [ADR 10](adr/0010-service-boundaries-and-communication.md): synchronous calls are
REST/JSON with OpenAPI contracts; asynchronous steps are pgmq queues in PostgreSQL, with job
payloads in JSON Schema; files travel by archive reference; each service owns its schema and role.

### Queues

| Queue | Sent by | Read by | Jobs |
| --- | --- | --- | --- |
| `messages` | `api` (the intake, in the transaction that records the message); the `worker` itself, from one step to the next | `worker` (#316, #319) | `message.parse`, then the steps of the pipeline (`message.map`, `message.render`, …) |
| `connectors_deliver` | `worker`, in the transaction of its render step | `connectors` (#300) | `transport.deliver`: one file to write or send to an endpoint |
| `worker_events` | `connectors`, in the transaction that ends a delivery | `worker` (#319) | `transport.result`: what became of one delivery |

**The consumers take turns between partners** (#811). Each job names whose it is: its partner on
`messages`, its endpoint on the two others. A consumer takes one job of each in turn, so that a
partner who sends 100,000 files does not hold back one who sends 3, nor a slow server the others.
With `G` of them that have a job ready and `C` consumers, the first job of each is taken within
`G / C` jobs.

Each queue has a dead-letter queue, where a job goes after its last attempt or when it cannot be
read, with the reason and the attempts, for a person to inspect and redrive. Its name is
`<queue>_dlq`, in the Go connectors (#300) and in `@libredi/queue` (#312); `messages_dlq`,
`worker_events_dlq` and `connectors_deliver_dlq` are created with the queues (#319), each granted
to its producer and its consumer. A producer that does not consume a queue may only send to it, and
its dead-letter queue is the consumer's (#558).

Every job is an envelope of [`contracts/jobs`](../contracts/jobs) (type, version, message id,
environment, trace context) around a payload checked against the schema of its type. Consumers
are idempotent, fenced by the attempt they read (#312), and a job is removed in the transaction of
what it did.

### Contracts

| Contract | What it fixes | State |
| --- | --- | --- |
| [`contracts/openapi`](../contracts/openapi) | `api.yaml` (the REST API of the console, the gateways and the MCP server) and `translator.yaml` (`POST /v1/mappings/run`); TypeScript and Go clients are generated from them, and the CI fails on drift | On `main`, with `connectors.yaml` (the connection test, #349) |
| [`contracts/jobs`](../contracts/jobs) | The job envelope, `transport.deliver` and `transport.result` | On `main` |
| [`contracts/erp-formats`](../contracts/erp-formats/README.md) | The CSV, fixed-width, JSON and XML files of an ERP, and how a canonical document is written to and read from them | On `main`, with the guard of CSV cells against spreadsheet formulas (#352) |
| [`contracts/mapping`](../contracts/mapping/README.md), [`contracts/canonical`](../contracts/canonical/README.md) | Mappings, and the canonical documents they produce | On `main` |
| [`contracts/registry`](../contracts/registry/README.md), [`contracts/overrides`](../contracts/overrides/README.md) | The EDIFACT definition registry built from the UN/ECE files, and the rules a partner changes | On `main` |
| `contracts/flow` | A flow: its mappings, ERP format, envelope and fixtures, with its mapping chain checked at load | On `main` (#255) |
| `contracts/alerts` | Alert rules and their channels (email, signed webhook) | On `main` (#281), with the alert settings (#336) |

## An inbound message

A partner sends an ORDERS; the ERP receives its CSV (#316, #319; run end to end on the Compose
stack every night, #348).

```mermaid
sequenceDiagram
    participant P as Partner
    participant G as sftp-gateway (SFTPGo)
    participant C as connectors
    participant A as api
    participant AR as archive
    participant Q as pgmq
    participant W as worker
    participant T as translator
    P->>G: upload orders.edi
    G->>C: hook (multipart)
    C->>AR: write the bytes (SHA-256)
    C->>A: POST /messages/archived (reference, idempotency key)
    A->>Q: message received + message.parse on messages (one transaction)
    A-->>C: 201, then SFTPGo moves the file to in/.processed
    W->>Q: read message.parse
    W->>AR: read, validate with the registries, archive the documents
    W->>T: POST /v1/mappings/run (references)
    T->>AR: read the input, write the output
    T-->>W: output reference
    W->>AR: render and archive the CSV (erp-formats)
    W->>Q: transport.deliver on connectors_deliver
    C->>Q: read transport.deliver
    C->>C: write the CSV to the ERP drop folder
    C->>Q: transport.result on worker_events
    W->>Q: read transport.result, message delivered
```

A file can also come by mail (IMAP, polled by `connectors`, accepted only with the receiving
server's DKIM or DMARC pass), from a partner's server polled under a lease, or through
`POST /messages` with the bytes as the body. The intake is the same: archive first, a message
recorded once per idempotency key and per content, and a duplicate recorded but never processed.

## An outbound message

The ERP writes a despatch file; the partner receives a DESADV (#316, #319), over SFTP or, once
it is switched on, over AS2 (#168).

```mermaid
sequenceDiagram
    participant E as ERP
    participant C as connectors
    participant A as api
    participant AR as archive
    participant Q as pgmq
    participant W as worker
    participant T as translator
    participant P as Partner
    E->>C: despatch.csv in a drop folder (polled under a lease)
    C->>AR: write the bytes
    C->>A: POST /messages/archived
    A->>Q: message received + message.parse on messages
    W->>Q: read message.parse
    W->>AR: read the CSV as canonical documents (erp-formats)
    W->>T: POST /v1/mappings/run (canonical to EDIFACT document)
    T-->>W: output reference
    W->>W: build the interchange with the flow's envelope and the next control reference, validate it
    W->>AR: archive the DESADV
    W->>Q: transport.deliver on connectors_deliver
    C->>Q: read transport.deliver
    C->>P: push over SFTP (or AS2, email, webhook)
    C->>Q: transport.result on worker_events
    W->>Q: read transport.result, message delivered
    P-->>C: CONTRL, received as an inbound message and correlated
```

## Reliability model

1. **Archive first.** A transport acknowledges receipt (SFTP move out of `in/`, AS2 MDN, HTTP
   2xx) only after the raw bytes are stored and a message recorded (#273, #292).
2. **Content-addressed archive.** Files are stored once, by SHA-256, and never modified; every read
   checks the hash (#229: the `@libredi/archive` package, on `main`, which the translator uses).
3. **Idempotency everywhere.** Duplicates by content hash and idempotency keys at the intake, by
   partner and interchange reference in the worker (#556); consumers fenced by the
   attempt they read (#312, `@libredi/queue`).
4. **Jobs with the state change.** A job is sent in the transaction that records the change that
   triggers it, and removed in the transaction of what it did.
5. **Retries with backoff, then a dead-letter queue and a person.**
6. **Replay** from the raw bytes with the current or a chosen mapping version, as a new message
   linked to the original (#271, #370).
7. **Numbering you can trust.** Control references allocated per partner and environment in a
   transaction, without gaps (#237).
8. **Alerts** by email or signed webhook, once per incident (#281), delivered by the connectors
   (#360), with their settings per environment (#336) and sweeps on a schedule (#447).
9. **Tested mappings.** A flow reaches production by promotion only, and only when the fixtures of
   its mappings pass and no field of low confidence is left to review (#295).
10. **Retention** per environment, with a dry run (#241, in `@libredi/archive`): the worker sweeps
    each environment every hour, reports what is past its retention and, once told to, removes the
    messages and then the files that no message refers to any more (#456, #496).

## Scaling rules every service follows

1. **No local state.** State goes to PostgreSQL, files to the archive. A replica can be killed at
   any time.
2. **Safe concurrency.** Uniqueness (duplicates, numbering) is enforced by constraints and
   transactions; endpoints are polled under leases, once an interval for all the replicas; jobs are
   fenced by their attempt. What a replica still keeps in memory, and what that means for a limit,
   is listed in [Scaling](scaling.md#what-each-replica-keeps).
3. **No leader.** Scheduled work is stored as dated jobs any replica can claim (#263).
4. **Graceful shutdown.** On `SIGTERM` a replica is no longer ready, takes no more work, finishes
   its requests and its jobs or hands them back, then exits
   ([stopping and starting](operations.md#stopping-and-starting)); an abandoned lease expires.
5. **Health and readiness endpoints** on every service.
6. **Configuration by environment variables**, the same image for test and production.

## Where it runs

- **One machine**: Docker Compose ([install guide](install.md)), every container with limits on
  memory, CPU and processes (#306), only the proxy on a host port, on `127.0.0.1`; a `tls` profile
  adds HTTPS with a certificate from Let's Encrypt (#309).
  `docker compose up --scale worker=5 --scale translator=2` adds replicas, each with its
  PostgreSQL connections, in a budget the [operations](operations.md#connections) page counts.
- **Several machines** (large installations, and a hosted offer, which does not exist): the same
  images on [Kubernetes](kubernetes.md) with a Helm chart, a PostgreSQL of the operator's and a
  volume that the machines share for the archive. The archive on S3 is not wired into the services
  yet.

Performance objectives and how they are measured are in [Performance](performance.md); the
security model is in the [threat model](threat-model.md) (#244).
