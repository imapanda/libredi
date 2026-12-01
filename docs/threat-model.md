# Threat model

> Status: **draft, for review** (updated 1 December 2026). It follows the services of
> [ADR 10](adr/0010-service-boundaries-and-communication.md) and the
> [architecture](architecture.md). It says what protects each service on `main`, what is in review
> and where, what is still missing, and in which order to do it
> ([what to do first](#what-to-do-first)). Review it again at each milestone, and before any public
> exposure.

Method: [STRIDE](https://learn.microsoft.com/en-us/azure/security/develop/threat-modeling-tool-threats)
per service and per trust boundary. S: spoofing, T: tampering, R: repudiation, I: information
disclosure, D: denial of service, E: elevation of privilege.

## What we protect

| Asset | Why it matters |
| --- | --- |
| Partner files (raw EDI, ERP exports) | Business data: prices, quantities, customers; sometimes personal data of contacts. Invoices are legal records |
| Canonical documents and rendered files | The same data after translation; a wrong file imported by an ERP ships the wrong goods or pays the wrong amount |
| Mappings, partner overrides and specifications | A partner's implementation guide is often under a confidentiality agreement; a mapping decides what the ERP receives |
| Credentials | Partner SFTP and AS2 keys and certificates, mailbox passwords, API tokens, the master keys of sealed secrets, database passwords, model API keys |
| Control references and the message history | Interchange numbering, duplicate detection, acknowledgements, the audit trail: proof of what was received and sent |
| Availability | An order that is not delivered on time is a lost sale or a penalty |

## Who and where

| Actor | Trust | Reaches |
| --- | --- | --- |
| Trading partners | Authenticated per partner, not trusted: their files are hostile input | `sftp-gateway`, `as2-gateway`, mailboxes, polled by `connectors` |
| The ERP and its integrators | Authenticated, trusted for their own company only | Drop folders, `api` |
| Console users | API tokens with a role: viewer, operator, admin (#264) | `web`, `api` |
| AI assistants | The token, and so the role, of the user who connected them; read tools only on the remote server (#334); write tools in test only (ADR 8) | `mcp`, then `api`; locally `libredi-mcp` |
| Operators | Full access to the host, the database, the archive and the master keys | Everything |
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
    MB[Mail servers]
    P -- SFTP --> SG
    P -- AS2 --> PX --> AS
    P -- email --> MB
    U -- HTTPS --> PX --> API
    PX --> MCP --> API
    SG --> API
    AS --> API
    API --- DB
    API --- AR
    API -- connection test --> CN
    WK --- DB
    WK --- AR
    WK --> TR
    CN --- DB
    CN -- outbound only --> P
    CN -- IMAP, SMTP --> MB
    WK <--> ERP
```

Trust boundaries: the Internet and the edge; the edge and the internal networks; each service and
the database (one role and one schema per service); the `translator` and the mappings it runs;
tenants; the repository and what it pulls in.

## Controls in place today

On `main`:

- **Network isolation** in [`compose.yaml`](../compose.yaml): only the proxy publishes a port, on
  `127.0.0.1`; `postgres`, `worker` and `translator` have no Internet access; the `translator`
  cannot reach the database; only `connectors` reach partners. `scripts/smoke-compose.sh` checks
  it in CI.
- **Hardened containers**: read-only file systems, no capabilities, `no-new-privileges`, non-root
  users, images pinned by tag and digest, and limits on memory, CPU and processes for every
  container (#306).
- **Images scanned** for vulnerabilities in CI (#245), the services and PostgreSQL; not yet the
  proxy (#340).
- **The proxy answers only the host names in `LIBREDI_HOSTS`** (HTTP 421 otherwise), against DNS
  rebinding.
- **API tokens and roles** (#264): every route but the health checks needs a token, the role the
  contract names for it (viewer < operator < admin), and a route without an access rule stops the
  service at start-up. Tokens are stored as SHA-256 hashes; the bootstrap token works 24 hours and
  only until an admin token is created. Requests are limited per client.
- **Files archived first, idempotently** (#273): the bytes are written to the archive before the
  message is recorded, and a file is attributed to the partner of the endpoint it came through,
  never to another one named in the request (#326, #331).
- **The console** (#265) is served with a strict Content Security Policy (`script-src 'self'`, no
  inline script) and renders file content as text.
- **Mail from partners** (#308): a message is accepted only if the topmost `Authentication-Results`
  header, written by the receiving server and carrying its configured authserv-id, says
  `dkim=pass` aligned with the From domain, or `dmarc=pass`; a forged header lower down is ignored.
  Refused mail stays visible.
- **Hostile input is parsed defensively**: the EDIFACT engine works within a memory budget and
  reports positions instead of throwing; values shown in a terminal or a log have their control
  characters replaced ([validation errors](validation-errors.md)). The CSV and fixed-width readers
  are fuzzed with damaged files (#259, in review).
- **Mappings run in a sandbox** ([`@libredi/mapping`](../packages/mapping/README.md)): no
  `$eval` or clock, limits on time, depth, sequences, strings, output size as JSON (#236) and heap,
  worker threads that can be terminated; a mapping is compiled once per worker however often it is
  parsed (#330).
- **Backups** of the database and the archive, with a restore that is tested (#270).
- **The local MCP server only reads**, only inside the folders it is given, and marks text taken
  from files as untrusted ([local MCP server](mcp-local.md)).
- **Supply chain**: CodeQL, OpenSSF Scorecard, zizmor on the workflows, dependency review on pull
  requests, Dependabot with a 7-day cooldown, pnpm `minimumReleaseAge` and no install scripts unless
  allowed, actions pinned by commit, signed commits and DCO, required checks and linear history on
  `main`.
- **No real partner data in the repository**: fictitious samples only, and a guard that keeps
  UN/EDIFACT directories and registries out of Git (ADR 7).

In review (open pull requests):

| Pull request | What it adds |
| --- | --- |
| #344, #345 | **Audit log**: who, what, when, on what, where and the outcome, for tokens, configuration, promotions (refused ones too), alert settings and every call of the remote MCP server; never secrets, setting values, file contents or addresses; no write route; 300 MCP calls a minute per token; an admin page in the console. In memory (10,000 entries) until the M3 schema |
| #334 | **Remote MCP server**: read-only tools over Streamable HTTP, behind an API token checked with the api on every request; the api's role decides what is read; requests whose `Origin` is not allowed get 403 (`MCP_ALLOWED_ORIGINS`, empty by default), against DNS rebinding; partner text between untrusted-content markers |
| #309 | **TLS profile** for Compose: a second Caddy that obtains and renews a Let's Encrypt certificate and redirects HTTP to HTTPS; bound to `127.0.0.1` unless the operator says otherwise; no HSTS by default |
| #301 | **Secrets sealed at rest**: envelope encryption (AES-256-GCM data key wrapped by a master key), bound to its context (`endpoint:<id>:password`) so that a sealed value copied to another row does not open; rotation; a `Secret` type that never prints. Wiring into the tables, the api and the connectors comes next (#147) |
| #349 | **Connection test of an endpoint**: the connectors test DNS, TCP, TLS or the SSH host key, authentication, listing and writing, behind a shared service secret compared in constant time; secrets passed by reference, never in the request; generic error texts; a webhook is not posted to |
| #342 | **AS2 prototype** (for the interop decision, not wired): signed and encrypted messages, signed MDN with the MIC checked, duplicates by `Message-ID` per partner, `Message-ID` syntax checked; an asynchronous MDN goes only to the URL configured for the partner, never to the one the message names |
| #247 | **Mapping workers in processes**: memory exhaustion ends a child process, never the translator (#233) |
| #229, #241 | **Content-addressed archive** (every read checks the SHA-256) and **retention** per environment, with a dry run |
| #352 | **Formulas in CSV cells**: a text value that a spreadsheet would run gets an apostrophe in front by default (`formulaGuard: quote`), or refuses the document (`reject`); numbers and constants untouched |
| #340 (issue) | **The proxy image**: the pinned Caddy image has 19 critical and 58 high vulnerabilities with a fix; it is the only container with a port on the host, and is not scanned yet |

## Threats by service

Each row: the threat, what mitigates it on `main` or in review (with its pull request or issue),
and the gap when there is one.

### Reverse proxy and edge

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | A web page reaches the local stack through DNS rebinding | Host allow-list, HTTP 421; `Origin` check of the MCP server (#334) | |
| T, E | A known vulnerability of the proxy image | Image pinned by digest | The image has critical vulnerabilities with a fix and is not scanned (#340): **fix before any exposure** |
| I | TLS is missing or weak once exposed | Loopback only; the `tls` profile (#309, in review) | Check a real certificate, the hardened TLS settings and HSTS before the first exposure |
| D | Floods of requests or slow clients | Requests limited per client in the api; container limits (#306) | Rate limits and timeouts at the proxy, before the api |
| E | A route exposes an internal service | Only `/api/*` and `/mcp/*` are routed; a test checks the routes | |

### `sftp-gateway`, `as2-gateway`, `connectors` (partner transports)

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | Someone sends files as a partner | SFTP keys per partner (SFTPGo, #289, #292); mail only with an aligned DKIM or DMARC pass of the receiving server (#308); AS2 signatures with pinned certificates (#342, prototype) | Certificate and key rotation, expiry alerts; AS2 certificate chains (#168) |
| T | A file is changed in transit or after receipt | AS2 signature and MIC in the MDN (#342); archived by SHA-256 before acknowledgement (#273) | |
| R | A partner denies sending, or we cannot prove we delivered | Archive of raw files, signed MDN, CONTRL, audit log (#344) | Durable, append-only audit log (M3 schema) |
| I | A partner reads another partner's folder | One SFTPGo account per partner, limited to its folder (#289) | Test it in the transport acceptance tests |
| I | Secrets of an endpoint leak from the database or a backup | Sealed at rest (#301, in review); the connection test passes secrets by reference (#349) | Wire sealing into the tables and the services (#147) |
| D | Huge or endless uploads, too many connections, a file that fails on every poll | Container limits (#306) | Size and rate limits per partner, quotas; quarantine of poison files (#275) |
| E | `connectors` reaches an address chosen by a user or a partner (SSRF): a webhook, a remote server, the URL an AS2 message names for its MDN | Own egress network, no access to the internal networks but the database; AS2 MDNs only to the configured URL (#342) | An allow-list of destinations and a refusal of private ranges, for webhooks, remote servers and the connection test (#349) |

### `api`

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | Calls without a valid identity | API tokens on every route, roles, hashes only (#264) | Tokens live in memory until the M3 schema: one replica only |
| T | Configuration changed in production | Promotion from test only, with the report of what blocks it | Enforce it in the database roles |
| R | Nobody knows who changed a mapping or what an assistant did | Audit log of changes, refused promotions and MCP calls (#344, #345) | Durable storage (M3 schema) |
| I | A user reads another environment's or tenant's messages | Roles (#264) | Scope tokens and roles to an environment (#274), review every permission (#149), row-level security per tenant (#175) |
| I | The text of an error quotes partner data (a price, a GLN, a name) | Logs keep the name, code and position of an error; its text only at debug level and in the dead-letter row (#277) | Decide what an error may quote, and whether logs and their backups are customer data |
| D | Expensive queries, large uploads | Pagination, a size limit on uploads (50 MiB), requests limited per client | Timeouts per route |
| E | A role reaches an action it should not | Role per route from the contract (#264) | Tests per role and per route (#149) |

### `worker`

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A job is replayed or forged in the queue | Idempotent consumers, jobs written with the state change in one transaction (ADR 10); leases and fencing (#300) | |
| R | A delivery without trace | State history of every message (architecture) | |
| D | A poison job blocks a queue | Retries with backoff, then a dead-letter queue and redrive (`packages/queue`) | Quarantine of poison files (#275); the chaos test (#101, #293), a paused replica among its cases |
| E | A job payload makes the worker write elsewhere | Payloads carry references, validated by their JSON Schema (`contracts/jobs`) | Validate every job on read |

### `translator` (parser, validator, mapping runner, ERP formats)

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A partner file makes the translation wrong without an error | Validation before and after conversion, positioned errors, round-trip tests, strict ERP readers fuzzed with damaged files (#259) | Decimal marks in inbound documents (#235) |
| T | A CSV written for the ERP runs as a formula when a person opens it in a spreadsheet (a text value starting with `=`, `+`, `-`, `@`, a tab or a carriage return) | `formulaGuard` of each CSV format (#352, in review): an apostrophe in front by default, or the document refused, or `none` for an ERP without a spreadsheet; numbers untouched. The XML writer escapes every value, and there is no XML reader, so no external entities | |
| I | A mapping reads what it should not | Runs in the sandbox without network, file system or database; the service has no database access | |
| I | Any holder of a file's hash can read it through the translator (#93) | The translator is on the internal network only | Scope archive references to an environment |
| D | A mapping or a file exhausts CPU or memory | Sandbox limits, output size bounded as JSON (#236), memory budgets of the parser | Heap exhaustion can abort the process: workers in processes (#247) |
| E | A mapping escapes the sandbox | No `$eval`, JSONata looks up own properties only; an audit found no escape (#231 to #234) | Processes would also contain an engine bug (#247) |

### `mcp` and the local MCP server

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | An assistant acts without the user's consent | The remote server checks the user's token with the api on every request and acts with its role (#334) | |
| S | A web page calls the remote server from the user's browser | `Origin` refused unless allowed (#334) | |
| T | A file steers the assistant (prompt injection) | Text from files and users between untrusted-content markers that the text cannot close; read tools only (#334); write tools only in test, promotion is human (ADR 8) | Review each write tool when one comes |
| R | An assistant's action cannot be traced | Every call recorded under the caller's token (#345, #344) | Durable storage (M3 schema) |
| I | Partner data reaches the model provider | The user's own model and key; privacy notes ([local MCP server](mcp-local.md)) | Private ingestion of specifications (#143) |
| D | An assistant floods the api | 300 MCP calls a minute per token (#344) | |
| E | An assistant reads files outside its scope through the local server | Folders given at start, links resolved, registry folders checked file by file | |

### `web`

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S, E | Cross-site request forgery, token theft | Bearer token in a header, not a cookie, so no CSRF; kept in session storage unless the user asks to stay signed in | Sessions with same-site cookies when login replaces tokens |
| I | Partner data shown in the browser runs as script (XSS) | React renders text; strict Content Security Policy, no inline script, no `eval` (#265) | |

### PostgreSQL and the archive

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A stored file is changed | Content addressing: every read checks the SHA-256 (#229) | Backups that are also verified |
| I | A backup or a disk leaks | Secrets sealed (#301, in review) | Encryption of backups and of the archive |
| D | The database fills up or slows down | Retention policies (#241), container limits (#306) | Monitoring and alerts |
| E | A service uses another's tables | One schema and one role per service (ADR 10) | Enforce it in the migrations |

### Supply chain and repository

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A compromised dependency, action or image | Pinned versions and digests, 7-day cooldown, dependency review, Scorecard, zizmor, image scan of the services (#245) | The proxy image (#340); SBOM and signed images at release |
| T | A new cryptographic dependency is weak | Chosen and documented per use (`go.mozilla.org/pkcs7` for AS2, #342) | Its global cipher setting, listed as a risk in #342 |
| T | A malicious pull request | Required checks, DCO, signed commits, zizmor on the workflows | Review rules for outside contributors |
| I | Secrets or real partner data committed | Fictitious samples only, derived-data guard | Check that secret scanning with push protection is on |

## What to do first

In order: each removes the most risk for the least work. **P1** comes before any exposure of the
stack or any real credential stored; **P2** before the first pilot with a partner; **P3** before
the hosted offer.

| | Action | State |
| --- | --- | --- |
| P1 | **Fix the proxy image** and scan it in CI: the only container with a port on the host has critical vulnerabilities with a fix (#340) | Issue open |
| P1 | **Seal secrets at rest** before any credential is stored (#147): the mechanism (#301), then the tables, the api and the connectors | Mechanism in review |
| P1 | **Scope tokens and roles to an environment** (#274) and review every permission, with tests per role and route (#149), before the API is exposed | Issues open |
| P1 | **TLS profile and rate limiting at the proxy**: the `tls` profile (#309), then limits and timeouts at the proxy, ahead of the api's | TLS in review |
| P1 | **Allow-list the destinations** of webhooks, remote servers and the connection test, and refuse private ranges, before the connectors are given to a user (SSRF; #349 and #342 make it more pressing) | Not started; AS2 MDNs already go only to the configured URL (#342) |
| P2 | **Durable audit log**: #344 and #345 in memory now, a table with the M3 schema, then decide whether promotions and invoices need signed entries | In review |
| P2 | **Scope archive references to an environment**, so that a hash alone never reads a file (#93) | Issue open |
| P2 | **Decide what an error may quote of a document**, and whether logs and their backups are customer data (#277 already keeps the text out of the logs but at debug level) | Decision |
| P2 | **Quarantine poison files** (#275) and run the chaos test with a paused replica among its cases (#101, #293) | In review (#293) |
| P2 | **Workers in processes** for the mappings (#247) | In review |
| P2 | **Neutralise formulas in CSV cells** written for the ERP (`formulaGuard`, default `quote`) | In review (#352) |
| P3 | **Container limits and readiness**: limits are in place (#306); a readiness that stops routing to a replica that is full is not | Half done |
| P3 | Encrypt backups and the archive; row-level security per tenant (#175); SBOM and signed images | Not started |

## Open questions for review

1. **Exposure before the TLS profile and #274.** Is "never exposed until P1 is done" enough, or
   should the proxy refuse non-local clients by default?
2. **Process isolation for mappings (#247).** The cost is about 75 MiB of resident memory per
   process instead of 25 MiB per thread. Is that acceptable for the hosted offer?
3. **Audit log integrity.** Is an append-only table enough, or do invoices and promotions need
   signed or externally anchored entries?
4. **Model providers.** Which providers may the hosted offer send partner data to, and how is the
   choice recorded per tenant?
5. **Partner hosts for `connectors`.** An allow-list per partner, or a block-list of private
   ranges?
6. **AS2 asynchronous MDNs.** Some stations may expect the URL a message names to be honoured;
   the prototype only uses the configured one (#342). Keep that rule?

## Not covered yet

AS2 in production form (certificates in the database, state in PostgreSQL, the interop matrix:
issues #167 and #168), the French e-invoicing platforms (M9), the hosted infrastructure and its operators
(M10), and physical security: each gets its section when its design exists.
