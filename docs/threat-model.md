# Threat model

> Status: **draft, for review** (updated 12 December 2026). It follows the services of
> [ADR 10](adr/0010-service-boundaries-and-communication.md) and the
> [architecture](architecture.md). It says what protects each service on `main`, what is in review
> and where, what is still missing with the issue that tracks it, and in which order to do it
> ([what to do first](#what-to-do-first)). Review it again at each milestone, and before any public
> exposure.

Scope of the first production, decided on 11 December 2026: one Linux machine running Docker
Compose behind Caddy, with SFTP and FTP, email and webhooks as the transports; the images are
published on GitHub's registry. AS2 (OpenAS2, ADR 13) and the e-invoicing platforms come after
v1.0, Kubernetes later still (#176). The rows on AS2 below describe a design, not a deployment.

Method: [STRIDE](https://learn.microsoft.com/en-us/azure/security/develop/threat-modeling-tool-threats)
per service and per trust boundary. S: spoofing, T: tampering, R: repudiation, I: information
disclosure, D: denial of service, E: elevation of privilege.

## What we protect

| Asset | Why it matters |
| --- | --- |
| Partner files (raw EDI, ERP exports) | Business data: prices, quantities, customers; sometimes personal data of contacts. Invoices are legal records |
| Canonical documents and rendered files | The same data after translation; a wrong file imported by an ERP ships the wrong goods or pays the wrong amount |
| Mappings, partner overrides and specifications | A partner's implementation guide is often under a confidentiality agreement; a mapping decides what the ERP receives |
| Credentials | Partner SFTP and AS2 keys and certificates, mailbox passwords, API tokens, the private keys of sealed secrets, database passwords, model API keys |
| Control references and the message history | Interchange numbering, duplicate detection, acknowledgements, the audit trail: proof of what was received and sent |
| Availability | An order that is not delivered on time is a lost sale or a penalty |

## Who and where

| Actor | Trust | Reaches |
| --- | --- | --- |
| Trading partners | Authenticated per partner, not trusted: their files are hostile input. A partner belongs to one environment (#389) | `sftp-gateway`, mailboxes, their own servers polled by `connectors`; `as2-gateway` (OpenAS2, ADR 13) after v1.0 |
| The ERP and its integrators | Authenticated, trusted for their own company only | Drop folders, `api` |
| Console users | API tokens with a role: viewer, operator, admin (#264), limited to their environments, `test` only by default (#361) | `web`, `api` |
| AI assistants | The token, and so the role and the environments, of the user who connected them; read tools on the remote server (#334), and tools that try things in test only, with dry runs and idempotency keys (#366, #372, ADR 8) | `mcp`, then `api`; locally `libredi-mcp` |
| Operators | Full access to the host, the database, the archive and the sealing keys; one machine for the first production | Everything |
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
      AS[as2-gateway: OpenAS2]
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
tenants; the repository and what it pulls in. Who holds each key, how to change it and what to do
when one leaks: [security operations](security-operations.md).

## Controls in place today

On `main`:

- **Network isolation** in [`compose.yaml`](../compose.yaml): only the proxy publishes a port, on
  `127.0.0.1` (and the `tls` proxy and the SFTP gateway, with their profiles); only `connectors`
  can open connections to the Internet, and the `tls` proxy for its certificates (#612); the
  `translator` cannot reach the database, and the SFTP gateway reaches PostgreSQL and the
  connectors only. The internal networks have no address of the machine, so a container reaches
  none of its services and no local user reaches a container on them
  ([networks](operations.md#networks)). `packages/contracts/src/compose-networks.test.ts` fails for
  a service or a network that is not in its table, and `scripts/smoke-compose.sh` tries the
  connections in CI.
- **Hardened containers**: every container, PostgreSQL and the proxy included, runs on a read-only
  file system, with no capability, `no-new-privileges`, Docker's default seccomp profile (unless
  the daemon sets another; AppArmor only on hosts that have it, SELinux hosts use their own
  policy), a non-root user, a health check and limits on memory, CPU and processes; images are
  pinned by tag and digest (#306). `packages/contracts/src/compose.test.ts` fails in CI for a
  service without them. Two exceptions: the `tls` proxy still runs as root (without any
  capability), because its certificates were written by root by the releases before; root there
  can write the certificates and the ACME account key of its volume, which is why moving it to a
  user is the follow-up. The one-shot `migrate` has no health check.
- **Images scanned** for vulnerabilities in CI (#245), the services, PostgreSQL and the proxy, which
  is now built from Caddy's sources (#346, closing #340).
- **The proxy answers only the host names in `LIBREDI_HOSTS`** (HTTP 421 otherwise), against DNS
  rebinding. The `tls` profile (#309) obtains and renews a Let's Encrypt certificate and redirects
  HTTP to HTTPS; it is bound to `127.0.0.1` unless the operator says otherwise, and sends HSTS for
  a real domain, never for `localhost` (#396).
- **Limits ahead of the api** (#396): the proxy limits requests per client address (IPv6 per
  /56), the time to send headers, a body or nothing (idle), and the size of headers and bodies;
  the api limits requests per address and per checked token, the time each route takes, and the
  time of each SQL statement. `scripts/check-proxy.sh` checks the proxy's in CI, and
  `docs/operations.md` lists what to check before exposing the stack.
- **API tokens and roles** (#264): every route but the health checks needs a token, the role the
  contract names for it (viewer < operator < admin), and a route without an access rule stops the
  service at start-up. Tokens are stored as SHA-256 hashes; the bootstrap token works 24 hours at
  most, and until an admin token of every environment is created with it (one limited to `test`, or
  one that another token creates, leaves it its 24 hours). Requests are limited per client. An
  intake is one unit of work, and the check of the last admin token is atomic with its revocation
  (#376).
- **Environments** (#361, #389): a token has the environments it was given, `test` only by
  default, and cannot give one it lacks; a route that names an environment answers 403 without it,
  a message of another environment 404; promotion needs production. Partners belong to one
  environment, and endpoints and flows refer only to partners of theirs. A replay is a new message
  linked to the original (#370): an operator replays in test, an admin of production there.
- **The sender of an inbound interchange** (#485): before anything else reads a file, the sender of
  each of its interchanges must be one of the identifiers of the partner the file came through;
  otherwise the message fails with `SENDER_NOT_PARTNER`, refused before any translation. One
  partner only of an environment may own a sender: the api refuses identifiers that one sender
  could carry for two partners, one registration at a time, and a sender that older identifiers
  name for two fails with `SENDER_AMBIGUOUS`, whichever of them the file came from (0034).
- **The database** (#237, #327, #379, #380, #430): tokens, configuration and messages on
  PostgreSQL; one schema and one group role per service (the worker cannot read the api's tables,
  the api cannot change a message's state); each service logs in with its own role, created by the
  one-shot `migrate` service, the only one of Libredi's services with the owner's password.
- **Files archived first, idempotently** (#273): the bytes are written to the archive before the
  message is recorded, and a file is attributed to the partner of the endpoint it came through,
  never to another one named in the request (#326, #331). The archive is content-addressed: every
  read checks the SHA-256 (#229), and the retention policy of each environment (#241) is applied
  by the worker every hour, a dry run until it is turned on, with legal holds (#456).
- **Outbound destinations are guarded** (#358): every connection of the connectors to an endpoint
  (SFTP, FTP, IMAP, SMTP, webhooks, the connection test and the certificate checks) is checked on
  the address actually dialled, after resolution, so DNS rebinding is refused too. Loopback,
  private, link-local, metadata and reserved ranges are refused unless listed in `egress.allow`;
  webhooks follow no redirect; the error never names the resolved address.
- **The connection test of an endpoint** (#349) runs the steps of a transfer behind a shared service
  secret. Secrets are passed by reference: files only under `connectionTest.allowedDirs`, links
  resolved, and environment variables only those an endpoint already uses or those under
  `connectionTest.allowedEnvPrefixes`; the service's own variables (`LIBREDI_DATABASE_URL`,
  `DATABASE_URL`, `PG*`, `CONNECTORS_API_SECRET*`) are always refused, so a request cannot send them
  to a server it names; nor are the sealing keys (`LIBREDI_SEAL*`, and the former master keys) and
  the secrets the configuration names outside its endpoints. A variable or file an endpoint uses,
  and a drop folder, serve only the test of that endpoint, by its id, at its own destination: the
  configuration holds every environment's endpoints, and a test does not use another endpoint's
  secret (a file is compared by identity, links and hard links included). Refusals look the same
  whether the file or variable exists or not.
- **Certificates and host keys watched** (#329): an alert before an endpoint's certificate expires
  and when an SFTP host key changes; alerts go once per incident by email and signed webhook (#281).
- **The console** (#265) is served with a strict Content Security Policy (`script-src 'self'`, no
  inline script) and renders file content as text.
- **Audit log** (#344, #345): who, what, when, on what, where and the outcome, for tokens,
  configuration, promotions (refused ones too), alert settings and every call of the remote MCP
  server; never secrets, setting values, file contents or addresses; no write route; an admin page
  in the console. Every write route declares its entry, and a test fails otherwise (#460); the log
  is in the database, shared by the replicas and append-only for the api (#484). API tokens rotate
  without downtime, with a grace period (#460).
- **Mail from partners** (#308): a message is accepted only if the topmost `Authentication-Results`
  header, written by the receiving server and carrying its configured authserv-id, says
  `dmarc=pass` for the From domain (the default), or `dkim=pass` aligned with it; a forged header
  lower down is ignored. The authserv-id is required; turning the check off takes an explicit
  `"requireAuthentication": "none"`, which the service warns about at start. Refused mail stays
  visible, in the error mailbox when its sender is not authenticated.
- **Hostile input is parsed defensively**: the EDIFACT engine works within a memory budget and
  reports positions instead of throwing; values shown in a terminal or a log have their control
  characters replaced ([validation errors](validation-errors.md)). The CSV and fixed-width readers
  are fuzzed with damaged files (#259). Inbound numbers follow the decimal mark of the interchange
  (#235, #387).
- **Formulas in CSV cells** (#352): a text value written for the ERP that a spreadsheet would run
  (starting with `=`, `+`, `-`, `@`, a tab or a carriage return) gets an apostrophe in front by
  default (`formulaGuard: quote`), or refuses the document (`reject`); numbers are untouched.
- **Mappings run in a sandbox** ([`@libredi/mapping`](../packages/mapping/README.md)): no
  `$eval` or clock, limits on time, depth, sequences, strings, output size as JSON (#236) and heap;
  a mapping is compiled once per worker however often it is parsed (#330). The pool can run its
  workers as child processes, so that memory exhaustion ends a child, never the pool (#247), and the
  translator does so by default, stopping them after 30 s without work (#381).
- **Queues**: jobs are taken with leases and fenced by the attempt read, poison and stuck jobs are
  given up to a dead-letter queue (#300, #312), and the chaos test kills replicas under load and
  checks that no job is lost or applied twice (#293, closing #101).
- **Remote MCP server** (#334): tools over Streamable HTTP, behind an API token checked with the
  api on every request, so the api's role and environments decide what is read; requests whose
  `Origin` is not allowed get 403 (`MCP_ALLOWED_ORIGINS`, empty by default); partner text between
  untrusted-content markers; 300 calls a minute per token. The tools that act (validate a sample,
  run a mapping) work in test only, with a dry run and an idempotency key (#366, #372).
- **The local MCP server reads only inside the folders it is given**, and marks text taken
  from files as untrusted ([local MCP server](mcp-local.md)); it writes only mapping drafts, in its
  drafts folder (#144), and private copies: a partner's specification and samples are taken in on the
  machine, into a folder only the user can read (#343). Nothing it writes is promoted without a
  person.
- **Endpoint secrets sealed at rest** (#301, #397): sealed to the public key of a sealing key
  pair (X25519, HKDF-SHA256, AES-256-GCM), bound to its context
  (`endpoint:<environment>:<id>:<field>`) so that a sealed value copied to another row, field or
  environment does not open; rotation with a rewrap; a `Secret` type that never prints. The api
  seals what an admin enters with the public key only: it can neither read a stored value back
  nor open one. No answer, log or audit entry holds a value, and the settings of an endpoint
  refuse one; the MCP server has no tool for them. Only the connectors hold the private keys, and
  send a stored secret only where their own configuration sends that endpoint, the connection
  test included. The private keys are in the connectors' environment, never in the database or
  its backups. Sealing keeps a stored secret from being read, not from being replaced: the api,
  which has the public key, can still store a value of its choice for any endpoint. Code running
  in the api can replace a credential, and see those entered while it runs, but cannot open those
  already stored.
- **Backups** of the database, the archive and the SFTP gateway (#270, #436): encrypted with age
  to public keys and signed by the server (#433, #402), with a check for the operator to run
  every week, and a restore drill in CI every night (#436).
- **Logs, traces and metrics** follow a message across services; logs, spans and alerts keep the
  name, code and position of an error, never a value of a document (#277, #435,
  [ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)). PostgreSQL itself, every queue and the
  disks are watched, with alerts (#443).
- **Supply chain**: CodeQL, OpenSSF Scorecard, zizmor on the workflows, dependency review on pull
  requests, Dependabot with a 7-day cooldown, pnpm `minimumReleaseAge` and no install scripts unless
  allowed, actions pinned by commit, signed commits and DCO, required checks and linear history on
  `main`, secret scanning with push protection, review rules for pull requests from outside
  (#438). The published images are built on native runners, signed with cosign (keyless) and
  attested with their provenance and an SBOM per architecture (#429); an installation pulls those
  of a release by its version (#434, [install](install.md)), and `cosign verify` or
  `gh attestation verify` check them ([CI/CD](ci-cd.md)).
- **No real partner data in the repository**: fictitious samples only, and a guard that keeps
  UN/EDIFACT directories and registries out of Git (ADR 7).

In review (open pull requests, 12 December 2026):

| Pull request | What it adds |
| --- | --- |
| #442 | **Every permission reviewed** (#149): a matrix of every operation and MCP tool, with its role and environments, generated from the contract and checked by tests that fail on an undeclared route or tool |
| #497 | **The connection test uses only the secrets of its own endpoint**: a variable, file or drop folder an endpoint uses serves only a test of that endpoint, at its own destination; the service's own secrets never |
| #480, #490 | **What a partner can send is limited** (#398) at the intake, whatever the transport; SFTP uploads streamed to the archive, polled files limited in size |
| #487 | **The SFTP gateway safe to publish**: keys only, SFTPGo's defender on, connections capped |
| #489 | **Mailbox intake checks the sender by default**: a DKIM or DMARC pass is required unless turned off |
| #491 | **The MCP traffic limited per client and per token** by the api, after authentication |
| #498 | **The alerts checked**: a dead man's switch for the alerts, and the in-app alerts' health |
| #143 | **A partner's specification and samples on an instance**, to draft a flow: kept as given, in a test environment only (the api's routes, and a trigger of the table behind them), read by the operators of that environment only, every read in the audit log without the content, deleted for good on request. Not sealed: since #509 the api can open nothing it seals, and they are read back through it. They are protected as the partner's messages and files are: the roles of the api and of the database, encrypted volumes and backups |

## Threats by service

Each row: the threat, what mitigates it on `main` or in review (with its pull request), and the
gap with the issue that tracks it. A row without a gap has none known today.

### Reverse proxy and edge

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | A web page reaches the local stack through DNS rebinding | Host allow-list, HTTP 421, on the HTTP and HTTPS ports of the `tls` profile too; `Origin` check of the MCP server (#334) | |
| R | Nobody can tell who read, or who tried tokens | An access log of both proxies, by client address, without headers nor query ([operations](operations.md#before-exposing-the-stack)); changes are in the audit log, by token | The log does not name the token; it holds 100 MB, unless a collector keeps it |
| T, E | A known vulnerability of the proxy image | Built from Caddy's sources, pinned, scanned in CI (#346) | |
| I | TLS is missing or weak once exposed | Loopback only by default; the `tls` profile (#309); Caddy's TLS 1.2 and 1.3 only; HSTS for a real domain, a year, no `includeSubDomains` (#396) | Run the checks of `docs/operations.md` on the pilot's domain |
| D | Floods of requests or slow clients | Requests per client address at the proxy (counted from the right of `X-Forwarded-For`, only from trusted fronts, then passed alone to the api), timeouts for headers, bodies and idle connections, sizes of headers and bodies (#396); requests per address and per token in the api; container limits (#306) | Connections at once from one address are not limited |
| D | The proxy's own memory fills up | Counters per address only, never per token (a header anyone can make up), IPv6 per /56, no metric per address, forgotten within 10 s; 256 MiB, logs rotated (#396) | A flood from more addresses than that (a botnet) needs a front with DDoS protection |
| E | A route exposes an internal service | Only `/api/*`, `/mcp/*` and the console are routed; the worker, the translator and the connectors never are (`scripts/smoke-compose.sh`) | |
| I | A compromised dependency of the api, the MCP server, the console, the worker or the translator sends out what it can read | Their networks are internal: no route out, and no outside name resolved (#612). The plain proxy and the SFTP gateway, whose published ports need another network, get no answer from outside and resolve no name there | What the connectors deliver for them is checked by the connectors (#358), not hidden from a service that can write a job |

### `sftp-gateway`, `as2-gateway`, `connectors` (partner transports)

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | Someone sends files as a partner | SFTP keys per partner (SFTPGo, #289, #292), keys only by default, an address banned after 10 refused keys, 4 unknown user names or 10 refused connections in 10 minutes (#464); mail only with a DMARC (by default) or aligned DKIM pass of the receiving server, unless an endpoint turns the check off explicitly (#308); AS2 messages refused unless signed with the partner's certificate (ADR 13, #394, in review) | AS2 certificate management and rotation (#169), the OpenAS2 gateway itself (#168) |
| S, E | Someone else becomes the administrator of the SFTP gateway before the operator does | SFTPGo's web admin, whose setup page makes one of whoever posts it first, is off; the administrator is created from a random password of `.env` (#611); the go-live checks list the administrators | |
| S | A partner's certificate expires or its SFTP host key changes unnoticed | Alerts before expiry and on a changed host key (#329) | |
| T | A file is changed in transit or after receipt | AS2 signature and MIC in the MDN (ADR 13, after v1.0); archived by SHA-256 before acknowledgement (#273), checked on every read (#229) | |
| T | A file is processed twice (an AS2 resend, a poll that repeats) | Deduplication by SHA-256 at the intake (#273, #376); OpenAS2 does not detect duplicates, so this stays the guarantee (ADR 13) | |
| R | A partner denies sending, or we cannot prove we delivered | Archive of raw files, signed MDN, CONTRL; an append-only audit log in the database (#344, #468) | |
| I | A partner reads another partner's folder | One SFTPGo account per partner, limited to its folder (#289); a test in CI tries every way in, through `..`, absolute paths, links, another account and SSH commands ([SFTP gateway](sftp-gateway.md#partners-kept-apart), #399) | |
| I | A file is attributed to the wrong partner, or test changes production's partners | Attributed to the partner of the endpoint, never to one named in the request (#326, #331); a file sent to the api names a partner of its environment, only an administrator may in production, and each such file is in the audit log; the route where an endpoint names the partner is for the services on the private network only (#480); partners per environment (#389, in review) | On that route an operator token used from the private network may name any endpoint of its environments |
| I | Secrets of an endpoint leak from the database or a backup | Stored sealed, opened by the connectors only (#301, #397); the connection test passes secrets by reference, never reads the service's own variables (#349), and sends a stored secret only to the destination of the connectors' configuration, with its user, TLS mode and host key | A changed secret reaches the connectors when they restart |
| D | Huge or endless uploads, too many connections, a file that fails on every poll | Container limits (#306); per partner at the intake, whatever the transport: file size (per endpoint too), files per minute, files and bytes per day, refusals in the audit log (#398); a remote file refused for good no longer stops its poller; on the SFTP gateway, 20 connections at once per address, 200 in all, 10 new ones a second, idle sessions closed after 5 minutes and within 8 (#464) | A partner's own limits and an alert when one is reached (#398 follow-ups); the same for a mailbox's poller (#477); quarantine of poison files (#275); connections that never log in hold the total cap for up to 2 minutes each, so a wide attack can fill it: the answer is a front with its own limits |
| E | `connectors` reaches an address chosen by a user or a partner (SSRF): a webhook, a remote server, the connection test, the URL an AS2 message names for its MDN | Every outbound connection checked after resolution, internal ranges refused unless allowed, no redirects (#358); AS2 MDNs only to the configured URL (#342, ADR 13) | |
| T, I | A test delivery reaches a production partner, or a production file is recorded in test | Flows, partners and tokens of an environment never name another's (#361, #389); each endpoint of the connectors has an environment, a delivery goes only through an endpoint of its job's environment, and a received file is recorded in its endpoint's (#459) | |
| S, T | Another partner's interchange comes in through a partner's endpoint | The file is the endpoint's partner's (#326, #331); before anything else reads an inbound file, the sender (UNB identification and qualifier) of each of its interchanges must be one of that partner's identifiers, or the message fails with `SENDER_NOT_PARTNER` (#485). One partner only of an environment may own a sender: the api refuses two identifiers that one sender could carry (the same value, with the same qualifier or none on either side), one registration at a time, and a sender that identifiers recorded before could name for two partners fails with `SENDER_AMBIGUOUS`, for whichever of them the file came from | |

### `api`

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | Calls without a valid identity | API tokens on every route, roles, hashes only (#264) | |
| S | Tokens lost on restart, or not shared between replicas | Tokens and configuration on PostgreSQL (#327, #380) | |
| T | Configuration changed in production | Promotion from test only, with the report of what blocks it; promotion needs a token with production (#361) | |
| T | A service changes what is not its own | One schema and one role per service; the api cannot change a message state or the audit log (#237, in review) | |
| R | Nobody knows who changed a mapping or what an assistant did | Audit log of changes, refused promotions and MCP calls (#344, #345), in the database, append-only for the api (#468) | |
| I | A user reads another environment's messages | Tokens limited to their environments, 404 for a message of another one, lists and reports (usage included) of the token's environments only (#361, #149) | Scope archive references to an environment, as for the translator below |
| I | A tenant reads another tenant's data | One instance per customer today | Row-level security per tenant (#175) |
| I | The text of an error quotes partner data (a price, a GLN, a name) | Logs from `info` up, spans and alerts keep the name, code and position of an error; its text only in debug lines, the dead-letter row and the console (#277, #400, [ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)); logs are customer data, rotated by size | |
| D | Expensive queries, large uploads | Pagination, a size limit on uploads (50 MiB), requests limited per address and per token, 30 s per route (120 s for a promotion or a mapping run) and per SQL statement (#396); uploads 60 a minute per token and 4 at once per replica, 2 of them per token, mapping runs 10 a minute per token with a place of the pool kept for promotions, ids that are no UUID answered without a query (#469) | A timed-out route is answered, not cancelled; a token that trickles its bodies holds its 2 places for as long as a request may last (30 s), and two such tokens hold a replica's |
| I | A viewer of production reads the mapping drafts and fixtures made in test | Mappings are shared by the environments by design ([permissions](permissions.md)); fixtures are fictitious or anonymized samples | Limit drafts to tokens of test if fixtures ever hold real data |
| E | A role reaches an action it should not | Role per route from the contract (#264); every role × environments × route tested (#361); every operation and MCP tool declares its role and environments, in a [matrix](permissions.md) the tests write (#149) | |

### `worker`

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A job is replayed or forged in the queue | Idempotent consumers, jobs written with the state change in one transaction (ADR 10); leases and fencing (#300, #312) | |
| R | A delivery without trace | State history of every message (architecture) | |
| D | A poison job blocks a queue | Retries with backoff, then a dead-letter queue and redrive (#312); the chaos test kills replicas under load (#293) | Quarantine of poison files (#275) |
| E | A job payload makes the worker write elsewhere | Payloads carry references and have JSON Schemas (`contracts/jobs`); the worker and the connectors check every job they read against them, and dead-letter one that breaks them (#473) | |

### `translator` (parser, validator, mapping runner, ERP formats)

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A partner file makes the translation wrong without an error | Validation before and after conversion, positioned errors, round-trip tests, strict ERP readers fuzzed with damaged files (#259); numbers read with the interchange's decimal mark (#235, #387) | |
| T | A CSV written for the ERP runs as a formula when a person opens it in a spreadsheet | `formulaGuard` of each CSV format (#352): an apostrophe in front by default, or the document refused, or `none` for an ERP without a spreadsheet. The XML writer escapes every value, and there is no XML reader, so no external entities | |
| I | A mapping reads what it should not | Runs in the sandbox without network, file system or database; the service has no database access | |
| I | Any holder of a file's hash can read it through the translator | The translator is on the internal network only | Scope archive references to an environment (no issue yet) |
| D | A mapping or a file exhausts CPU or memory | Sandbox limits, output size bounded as JSON (#236), memory budgets of the parser; workers in child processes (#247), by default in the translator (#381) | |
| E | A mapping escapes the sandbox | No `$eval`, JSONata looks up own properties only; an audit found no escape (#231 to #234); a child process also contains an engine bug (#247, #381) | |

### `mcp` and the local MCP server

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | An assistant acts without the user's consent | The remote server checks the user's token with the api on every request and acts with its role and environments (#334, #361) | |
| S | A web page calls the remote server from the user's browser | `Origin` refused unless allowed (#334) | |
| T | A file steers the assistant (prompt injection) | Text from files and users between untrusted-content markers that the text cannot close; read tools only (#334); write tools only in test, promotion is human (ADR 8) | Action tools come with #141, each reviewed against this row |
| R | An assistant's action cannot be traced | Every call recorded under the caller's token (#345, #344), in the database (#484) | |
| I | Partner data reaches the model provider | The user's own model and key; privacy notes ([local MCP server](mcp-local.md)); private ingestion on the machine (#343, in review) | |
| D | An assistant floods the api | 300 MCP calls a minute per token (#344, in review); the api counts each client of the MCP server by its own address, and the server refuses again, without asking the api, a token the api refused | |
| E | An assistant reads files outside its scope through the local server | Folders given at start, links resolved, registry folders checked file by file | |

### `web`

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S, E | Cross-site request forgery, token theft | Bearer token in a header, not a cookie, so no CSRF; kept in session storage unless the user asks to stay signed in; selects offer only the token's environments (#361) | |
| I | Partner data shown in the browser runs as script (XSS) | React renders text, and no page writes HTML (no `dangerouslySetInnerHTML`, `innerHTML` or `eval`); strict Content Security Policy, no inline script (#265); a link from a mapping is followed only when it is an http or https address | Trusted Types, once the console is tested in a real browser |
| T | The console is framed, or another site's window drives it (clickjacking, `window.opener`) | `frame-ancestors 'none'` and `X-Frame-Options: DENY`; `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy: same-origin`, sent by the console's own server as well as the proxy | |
| I, E | A partner's file runs when it is downloaded or opened from the api | Downloads are `application/octet-stream`, `attachment`, with `nosniff`; every answer of the api has `Content-Security-Policy: default-src 'none'; sandbox`, whatever proxy is in front; the file name is encoded so that nothing breaks out of the header, and saved without separators or control characters | |

### PostgreSQL and the archive

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A stored file is changed | Content addressing: every read checks the SHA-256 (#229); backups checksummed and signed by the server, and restored and checked every week by `verify-backup.sh` (#402) | |
| I | A backup or a disk leaks | Endpoint secrets stored sealed, the private keys outside the database and its backups (#397); the partner's files, and the specifications and samples kept to draft a flow (#143), are in clear inside them, hence what follows; backups encrypted with age to public keys, the private key off the server, and signed by the server so that a restore refuses a forged one; the archive and the database on encrypted volumes or S3 default encryption, by decision ([backup](backup.md#the-archive-and-the-database-at-rest), #402) | |
| I | A flaw of the api reads the database, or its answers and logs show a secret | The api's role cannot read a sealed value, only which fields are set (#397); values are never answered, logged or audited | |
| D | The database or the archive fills up | Container limits (#306), logs of every container capped at 100 MB, alerts on stuck queues and failing jobs, alerts before the database, the archive or the backups fill up, in space or in files (#402); retention of messages and files on a schedule (#456), once applied | |
| E | A service uses another's tables | One schema and one role per service in the migrations (#237, in review) | |

### Supply chain and repository

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A compromised dependency, action or image | Pinned versions and digests, 7-day cooldown, dependency review, Scorecard, zizmor, every image scanned (#245, #346); published images signed with cosign, with provenance and an SBOM (#429) | |
| T | A third-party component of a gateway is weak or abandoned | SFTPGo pinned by digest; OpenAS2 (after v1.0) in its own container, our own image built from a tagged commit, the AS2 test partner as a fallback (ADR 13) | |
| T | A malicious pull request | Required checks, DCO, signed commits, zizmor and `check-workflows.sh` on the workflows, no `pull_request_target`, the review rules for pull requests from outside and the sensitive paths in `CODEOWNERS` (#403) | A second maintainer, so that a code owner's approval can be required |
| I | Secrets or real partner data committed | Fictitious samples only, derived-data guard, secret scanning with push protection | |

## What to do first

In order: each removes the most risk for the least work. **P1** comes before any exposure of the
stack or any real credential stored; **P2** before the first pilot with a partner; **P3** before
the hosted offer.

| | Action | State |
| --- | --- | --- |
| P1 | **Fix the proxy image** and scan it in CI (#340) | Done (#346) |
| P1 | **Store endpoint secrets sealed** before any credential is stored: the mechanism (#301), then the tables, the api and the connectors (#397) | Done (#397) |
| P1 | **Scope tokens and roles to an environment** (#274, #389), then review every permission (#149) | Done ([permissions](permissions.md)) |
| P1 | **Harden the proxy**: the `tls` profile (#309), then rate limits, timeouts and HSTS ahead of the api (#396) | Done; check the pilot's domain with `docs/operations.md` |
| P1 | **Guard outbound destinations** (SSRF) for webhooks, remote servers and the connection test | Done (#358); the connection test cannot read the service's own variables (#349) |
| P2 | **Durable audit log**: #344 and #345, then a table in the M3 schema (#237), then decide whether promotions and invoices need signed entries | In the database (#468); signed entries open |
| P2 | **Scope archive references to an environment**, so that a hash alone never reads a file (#93) | Open |
| P2 | **Decide what an error may quote of a document**, and whether logs are customer data (#400) | Done ([ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)) |
| P2 | **Quarantine poison files** (#275) and limit what a partner can send (#398) | Open |
| P2 | **Workers in processes** for the mappings | Done (#247, #381) |
| P2 | **Keep test and production apart in the connectors** (#437) and **check each interchange's sender** | Done (#459, #485) |
| P2 | **Neutralise formulas in CSV cells** written for the ERP | Done (#352) |
| P2 | **Prove the SFTP isolation** between partners (#399) and **validate jobs on read** (#401) | Done (#450, #473) |
| P3 | **Container limits and readiness**: limits are in place (#306); a readiness that stops routing to a replica that is full is not | Half done |
| P3 | Encrypt and verify backups and the archive (#402); row-level security per tenant (#175); SBOM and signed images (#18); review rules for outside contributors (#403) | Done except row-level security (#433, #429, #438); one instance per customer until then |

## Open questions for review

1. **One connectors process for both environments.** It holds the endpoints and the secrets of
   test and production, kept apart by their ids and environments (#459, #497): is a deployment per
   environment worth its cost, at least for the hosted offer?
2. **Process isolation for mappings.** #381 measures it: is the cost per idle replica, with
   workers stopped after 30 s, acceptable for the hosted offer?
3. **Audit log integrity.** Is an append-only table enough, or do invoices and promotions need
   signed or externally anchored entries?
4. **Model providers.** Which providers may the hosted offer send partner data to, and how is the
   choice recorded per tenant?
5. **AS2 asynchronous MDNs.** Some stations may expect the URL a message names to be honoured;
   ADR 13 and the test partner only use the configured one. Keep that rule?

## Not covered yet

AS2 in production form (OpenAS2 integrated, certificates in the database: issues #168 and #169)
and the French e-invoicing platforms (M9), both after v1.0; Kubernetes (#176), the hosted
infrastructure and its operators (M10); and physical security: each gets its section when its
design exists. The first production is one machine: its operators and its host are trusted.
