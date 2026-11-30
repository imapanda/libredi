# Threat model

> Status: **first draft, for review** (December 2026). It follows the services of
> [ADR 10](adr/0010-service-boundaries-and-communication.md) and the
> [architecture](architecture.md). Most services are still stubs: this page says what protects
> each one today, what is planned and where, and the open questions. Review it again at each
> milestone, and before any public exposure.

Method: [STRIDE](https://learn.microsoft.com/en-us/azure/security/develop/threat-modeling-tool-threats)
per service and per trust boundary. S: spoofing, T: tampering, R: repudiation, I: information
disclosure, D: denial of service, E: elevation of privilege.

## What we protect

| Asset | Why it matters |
| --- | --- |
| Partner files (raw EDI, ERP exports) | Business data: prices, quantities, customers; sometimes personal data of contacts. Invoices are legal records |
| Canonical documents and rendered files | The same data after translation; a wrong file imported by an ERP ships the wrong goods or pays the wrong amount |
| Mappings, partner overrides and specifications | A partner's implementation guide is often under a confidentiality agreement; a mapping decides what the ERP receives |
| Credentials | Partner SFTP and AS2 keys and certificates, API tokens, database passwords, model API keys |
| Control references and the message history | Interchange numbering, duplicate detection, acknowledgements, the audit trail: proof of what was received and sent |
| Availability | An order that is not delivered on time is a lost sale or a penalty |

## Who and where

| Actor | Trust | Reaches |
| --- | --- | --- |
| Trading partners | Authenticated per partner, not trusted: their files are hostile input | `sftp-gateway`, `as2-gateway`, polled by `connectors` |
| The ERP and its integrators | Authenticated, trusted for their own company only | Drop folders, `api` |
| Console users | Authenticated, with roles (#81, #118, #149) | `web`, `api` |
| AI assistants | The rights of the user who connected them, read tools everywhere, write tools in test only (ADR 8) | `mcp`, then `api`; locally `libredi-mcp` |
| Operators | Full access to the host, the database and the archive | Everything |
| Other tenants (hosted offer) | Must never see each other (#175) | Their own data only |
| The supply chain | Dependencies, base images, GitHub Actions, contributors | The code and the images |

```mermaid
flowchart LR
    subgraph Internet
      P[Partners]
      U[Console users and assistants]
    end
    subgraph Edge[Edge: published ports]
      PX[reverse proxy]
      SG[sftp-gateway]
      AS[as2-gateway]
    end
    subgraph Core[Internal networks]
      API[api]
      WK[worker]
      TR[translator]
      MCP[mcp]
      CN[connectors]
      DB[(PostgreSQL)]
      AR[(archive)]
    end
    ERP[ERP]
    P -- SFTP --> SG
    P -- AS2 --> PX --> AS
    U -- HTTPS --> PX --> API
    PX --> MCP --> API
    SG --> API
    AS --> API
    API --- DB
    API --- AR
    WK --- DB
    WK --- AR
    WK --> TR
    CN --- DB
    CN -- outbound only --> P
    WK <--> ERP
```

Trust boundaries: the Internet and the edge; the edge and the internal networks; each service and
the database (one role and one schema per service); the `translator` and the mappings it runs;
tenants; the repository and what it pulls in.

## Controls in place today

- **Network isolation** in [`compose.yaml`](../compose.yaml): only the proxy publishes a port, on
  `127.0.0.1`; `postgres`, `worker` and `translator` have no Internet access; the `translator`
  cannot reach the database; only `connectors` reach partners. `scripts/smoke-compose.sh` checks
  it in CI.
- **Hardened containers**: read-only file systems, no capabilities, `no-new-privileges`, non-root
  users, images pinned by tag and digest.
- **The proxy answers only the host names in `LIBREDI_HOSTS`** (HTTP 421 otherwise), against DNS
  rebinding.
- **Hostile input is parsed defensively**: the EDIFACT engine works within a memory budget and
  reports positions instead of throwing; values shown in a terminal or a log have their control
  characters replaced ([validation errors](validation-errors.md)).
- **Mappings run in a sandbox** ([`@libredi/mapping`](../packages/mapping/README.md)): no
  `$eval` or clock, limits on time, depth, sequences, strings and heap, worker threads that can be
  terminated.
- **The archive checks every read** against the SHA-256 of the file
  ([`@libredi/archive`](../packages/archive/README.md), in review in #229).
- **The local MCP server only reads**, only inside the folders it is given, and marks text taken
  from files as untrusted ([local MCP server](mcp-local.md)).
- **Supply chain**: CodeQL, OpenSSF Scorecard, zizmor on the workflows, dependency review on pull
  requests, Dependabot with a 7-day cooldown, pnpm `minimumReleaseAge` and no install scripts unless
  allowed, actions pinned by commit, signed commits and DCO, required checks and linear history on
  `main`.
- **No real partner data in the repository**: fictitious samples only, and a guard that keeps
  UN/EDIFACT directories and registries out of Git (ADR 7).

## Threats by service

Each row: the threat, what mitigates it now or is planned (with its issue or milestone), and the
gap when there is one.

### Reverse proxy and edge

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | A web page reaches the local stack through DNS rebinding | Host allow-list, HTTP 421 | |
| I | TLS is missing or weak once exposed | Today: loopback only, TLS is the operator's proxy ([install](install.md)) | Built-in TLS and a hardened configuration before any exposure (M7) |
| D | Floods of requests or slow clients | None yet | Rate limits and timeouts per route and per client |
| E | A route exposes an internal service | Only `/api/*` and `/mcp/*` are routed; a test checks the routes | |

### `sftp-gateway`, `as2-gateway`, `connectors` (partner transports)

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | Someone sends files as a partner | SFTP keys per partner, AS2 signatures and certificates (M4, M8) | Certificate expiry alerts, key rotation |
| T | A file is changed in transit or after receipt | AS2 signature and MDN; archived by SHA-256 before acknowledgement (architecture, rule 1) | |
| R | A partner denies sending, or we cannot prove we delivered | Archive of raw files, MDN and CONTRL, audit trail (M3) | Signed, append-only audit log |
| I | A partner reads another partner's folder | Planned: one account per partner, limited to its folder (SFTPGo, M4) | Test it in the transport acceptance tests |
| D | Huge or endless uploads, too many connections | None yet | Size and rate limits per partner, quotas |
| E | `connectors` polls an address chosen by a user and reaches the internal network (SSRF) | `connectors` has its own egress network, no access to the internal networks except the database | An allow-list of partner hosts, refuse private ranges |

### `api`

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | Calls without a valid identity | Authentication, API tokens and sessions (#81, #118) | Not built yet: no login today, so the stack must not be exposed |
| T | Configuration changed in production | Promotion from test only, never live edits (architecture) | Enforce it in the API and the database roles |
| R | Nobody knows who changed a mapping | Audit log of every action, MCP included (ADR 8, M3) | |
| I | A user or a tenant reads another one's messages | Roles (#149), row-level security per tenant (#175) | |
| D | Expensive queries, large uploads | None yet | Pagination, size limits, timeouts |
| E | A role reaches an action it should not | Fine-grained permissions (#149) | Tests per role and per route |

### `worker`

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A job is replayed or forged in the queue | Idempotent consumers, jobs written with the state change in one transaction (ADR 10) | |
| R | A delivery without trace | State history of every message (architecture) | |
| D | A poison job blocks a queue | Retries with backoff, then a human; dead-letter queue (ADR 10) | Limits on retries and alerts (M3) |
| E | A job payload makes the worker write elsewhere | Payloads carry references, validated by their JSON Schema (`contracts/jobs`) | Validate every job on read |

### `translator` (parser, validator, mapping runner, ERP formats)

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A partner file makes the translation wrong without an error | Validation before and after conversion, positioned errors, round-trip tests, strict ERP readers | Decimal marks in inbound documents (#235) |
| I | A mapping reads what it should not | Runs in the sandbox without network, file system or database; the service has no database access | |
| D | A mapping or a file exhausts CPU or memory | Sandbox limits, memory budgets of the parser | An output small in memory but huge as JSON aborts the process (#231, fixed in #236); heap exhaustion sometimes aborts the process (#233: workers in processes); bounded queue (#234) |
| E | A mapping escapes the sandbox | No `$eval`, JSONata looks up own properties only; an audit found no escape (#231 to #234) | Isolation in processes would also contain an engine bug (#233) |

### `mcp` and the local MCP server

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | An assistant acts without the user's consent | The remote server authenticates the user and acts with the user's rights (#137) | |
| T | A file steers the assistant (prompt injection) | Text from files is marked untrusted; write tools only in test, promotion is human (ADR 8) | Review what each write tool can change |
| R | An assistant's change cannot be traced | Every MCP action in the audit log (ADR 8) | |
| I | Partner data reaches the model provider | The user's own model and key; privacy notes ([local MCP server](mcp-local.md)) | Private ingestion of specifications (#143) |
| E | An assistant reads files outside its scope through the local server | Folders given at start, links resolved, registry folders checked file by file | |

### `web`

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S, E | Cross-site request forgery, session theft | Planned with login (#118) | Same-site cookies, CSRF tokens, Content Security Policy |
| I | Partner data shown in the browser runs as script (XSS) | Planned | Escape all file content, strict Content Security Policy |

### PostgreSQL and the archive

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A stored file is changed | Content addressing: every read checks the SHA-256 (#229) | Backups that are also verified |
| I | A backup or a disk leaks | None yet | Encryption at rest of secrets (#147), of backups and of the archive |
| D | The database fills up or slows down | Retention policies (#241), load test before M3 | Monitoring and alerts |
| E | A service uses another's tables | One schema and one role per service (ADR 10) | Enforce it in the migrations |

### Supply chain and repository

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A compromised dependency or action | Pinned versions and digests, 7-day cooldown, dependency review, Scorecard, zizmor | Image scanning in CI (#19), SBOM and signed images at release |
| T | A malicious pull request | Required checks, DCO, signed commits, zizmor on the workflows | Review rules for outside contributors |
| I | Secrets or real partner data committed | Fictitious samples only, derived-data guard | Check that secret scanning with push protection is on |

## Open questions for review

1. **Exposure before M3.** The stack has no login. Is "never exposed until #81" enough, or should
   the proxy refuse non-local clients by default?
2. **Process isolation for mappings (#233).** The cost is about 40 MiB per worker instead of
   16 MiB. Is that acceptable for the hosted offer?
3. **Audit log integrity.** Is an append-only table enough, or do invoices and promotions need
   signed or externally anchored entries?
4. **Model providers.** Which providers may the hosted offer send partner data to, and how is the
   choice recorded per tenant?
5. **Partner hosts for `connectors`.** An allow-list per partner, or a block-list of private
   ranges?

## Not covered yet

AS2 cryptography details (M8), the French e-invoicing platforms (M9), the hosted infrastructure
and its operators (M10), and physical security: each gets its section when its design exists.
