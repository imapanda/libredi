# Threat model

> Status: **checked against the code of `main`, claim by claim, on 1 January 2027** (#148, #609):
> each control below was read in the code, with the test that keeps it; the claims that no test
> keeps yet are in #674. It follows the services of
> [ADR 10](adr/0010-service-boundaries-and-communication.md) and the
> [architecture](architecture.md). It says what protects each service, what is still missing with
> the issue that tracks it, and in which order to do it ([what to do first](#what-to-do-first)).
> Review it again at each milestone, and before any public exposure.

Scope of the first production, decided on 11 December 2026: one Linux machine running Docker
Compose behind Caddy, with SFTP and FTP, email and webhooks as the transports; the images are
published on GitHub's registry. AS2 (OpenAS2, ADR 13) is planned
for v1.1 and off by default; the e-invoicing platforms and Kubernetes (#176) come later.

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
| AI assistants | The token, and so the role and the environments, of the user who connected them; on the remote server, tools that read (#334), and tools that act in test only, with dry runs (#366, #372, ADR 8): the api refuses a change of production that comes through the server, whatever the token | `mcp`, then `api`; locally `libredi-mcp` |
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
      AS[as2-gateway: OpenAS2, after v1.0]
    end
    subgraph Core[No published port]
      WEB[web]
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
    P -. AS2 .-> PX -. after v1.0 .-> AS
    P -- email --> MB
    U -- HTTPS --> PX --> API
    PX --> WEB
    PX --> MCP --> API
    SG -- upload hook --> CN -- intake --> API
    AS -.-> API
    API --- DB
    API --- AR
    API -- connection test --> CN
    WK --- DB
    WK --- AR
    WK --> TR
    TR --- AR
    CN --- DB
    CN --- AR
    CN -- outbound only --> P
    CN -- IMAP, SMTP --> MB
    CN <--> ERP
```

Trust boundaries: the Internet and the edge; the edge and the internal networks; each service and
the database (one role and one schema per service); the `translator` and the mappings it runs;
tenants; the repository and what it pulls in. Who holds each key, how to change it and what to do
when one leaks: [security operations](security-operations.md).

## Controls in place today

On `main`:

- **Network isolation** in [`compose.yaml`](../compose.yaml): without a profile, only the proxy
  publishes a port, on `127.0.0.1`; the `sftp` and `tls` profiles publish theirs (2022; 80 and
  443), on `127.0.0.1` too until the operator sets `LIBREDI_SFTP_BIND` or `LIBREDI_TLS_BIND`.
  Each service has the networks it needs ([networks](operations.md#networks), #612): only
  `connectors` can open connections to the Internet, through the guard below, and the `tls` proxy,
  for its certificates; the `translator` and the `mcp` service cannot reach PostgreSQL, and the SFTP
  gateway reaches PostgreSQL and the connectors only. The internal networks have no address of the
  machine, so a container reaches none of its services, and no local user reaches a container on
  them. `packages/contracts/src/compose-networks.test.ts` fails for a service or a network that is
  not in its table, `compose-tls.test.ts` checks the address of the ports, and
  `scripts/smoke-compose.sh` tries the connections in CI, allowed and refused.
- **Hardened containers**: every container, PostgreSQL and the proxy included, runs on a read-only
  file system, with no capability, `no-new-privileges`, Docker's default seccomp profile (unless the
  daemon sets another; AppArmor only on hosts that have it, SELinux hosts use their own policy), a
  non-root user, a health check (#532) and limits on memory, CPU and processes (#306).
  `packages/contracts/src/compose.test.ts` fails in CI for a service without them. The base images,
  and those the stack runs as they are, are pinned by tag and digest. Two exceptions: the `tls`
  proxy still runs as root (without any capability), because its certificates were written by root
  by the releases before; root there can write the certificates and the ACME account key of its
  volume, which is why moving it to a user is the follow-up. The one-shot `migrate` has no health
  check.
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
- **API tokens and roles** (#264): every route but the health checks and the published contract
  (`/openapi.json`) needs a token, the role the contract names for it (viewer < operator < admin),
  and a route without an access rule stops the service at start-up. Tokens are stored as SHA-256
  hashes. The bootstrap token works until an admin token with every environment is created with it,
  and for 24 hours at most: a token of another role, or limited to test, does not end it. Requests
  are limited per client. An intake is one unit of work, and the check of the last admin token is
  atomic with its revocation (#376).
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
  the api cannot change a message's state), and a service that only sends to a queue can add a job
  to it and nothing else (#563, migration 0032); each service logs in with its own role, created by
  the one-shot `migrate` service, the only one of Libredi's services with the owner's password.
- **Files archived first, idempotently** (#273): the bytes are written to the archive before the
  message is recorded. A file that comes through a partner's endpoint is that partner's, and a
  request that names another one is refused (#326, #331); a file sent to the api without an
  endpoint is the partner's that the caller names, which an operator may do in test and only an
  admin in production, with an entry in the audit log (#519). The archive is content-addressed:
  every read checks the SHA-256 (#229), and the retention policy of each environment (#241) is
  applied by the worker every hour, a dry run until it is turned on, with legal holds (#456).
- **What a partner can send is limited** (#398, #519), whatever the transport: the size of a file,
  files a minute, files and bytes a day, the same for every partner
  ([operations](operations.md#what-a-partner-may-send)). The first refusal of a partner for a
  reason in a minute is in the audit log. A file that keeps failing at a server or a drop folder is
  set aside until a person releases it (#275, #516).
- **The SFTP gateway** (#464, #487): logins with keys only by default, an address banned after
  repeated failures, connections capped, each account kept in its folder (#399).
- **Outbound destinations are guarded** (#358): every connection of the connectors to an endpoint
  (SFTP, FTP, IMAP, SMTP, webhooks, the connection test and the certificate checks) is checked on
  the address actually dialled, after resolution, so DNS rebinding is refused too. Loopback,
  private, link-local, metadata and reserved ranges are refused unless listed in `egress.allow`; a
  host listed there by name is taken at its word, whatever address it resolves to. Webhooks follow
  no redirect; the error never names the resolved address.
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
  configuration, promotions (refused ones too), alert settings and every request the remote MCP
  server makes to the api, up to its limit; never secrets, file contents, e-mail addresses or the
  URLs of webhooks (it does keep names, ids, the short parameters of an MCP call and the note of a
  person who acknowledges an alert); no write route; an admin page in the console. Every write route
  declares its entry, and a test fails otherwise (#460); a change of the configuration, of a token or
  of the alert settings is made with its entry or not at all, and a promotion has one in each of the
  two environments (#696), while a file received, a replay, a connection test and the reading of a
  specification go on when theirs cannot be written, with an error in the api's log; the log is in
  the database, shared by the replicas and append-only for the api (#484). API tokens rotate without
  downtime, with a grace period (#460).
- **Mail from partners** (#308, #662): a message is accepted only if the receiving server says
  `dmarc=pass` for the From domain (the default), or `dkim=pass` aligned with it, in the
  `Authentication-Results` headers it writes at the top of the mail with its configured
  authserv-id, one for all its checks or one per check, which must agree; a forged header lower down
  does not let a mail in. This rests on that server, which has to report the check for every mail, to
  remove the incoming headers that carry its id, and to quote what it copies from the mail;
  signatures that hold more than plain values are refused, as not every server quotes them
  ([connectors](connectors.md#files-in)). The authserv-id is required: a mailbox without it stays
  off. Turning the check off takes an explicit `"requireAuthentication": "none"`, which the service
  warns about at start. Refused mail is counted by reason, and goes to the error mailbox when the
  endpoint names one; without, it is marked as read and logged.
- **Hostile input is parsed defensively**: the EDIFACT engine works within a memory budget and
  reports positions instead of throwing; values shown in a terminal or a log have their control
  characters replaced ([validation errors](validation-errors.md)). The readers of ERP files (CSV,
  fixed width, XML, JSON) are fuzzed with damaged files (#259). Inbound numbers follow the decimal
  mark of the interchange (#235, #387).
- **Formulas in CSV cells** (#352): a text value written for the ERP holds no start of a formula
  (`=`, `+`, `-`, `@`) at its start or after any character that a spreadsheet may split on: each gets
  an apostrophe in front by default (`formulaGuard: quote`), or the document is refused (`reject`);
  numbers are untouched.
- **Mappings run in a sandbox** ([`@libredi/mapping`](../packages/mapping/README.md)): no
  `$eval` or clock, limits on time, depth, sequences, strings, the size and nesting of the values
  an expression builds and of the output as JSON (#236), the size of the mapping itself, and heap;
  a mapping is compiled once per worker however often it is parsed (#330), and a document that
  fails leaves nothing running in the worker. The pool can run its workers as child processes, so
  that memory exhaustion ends a child, never the pool (#247), without environment, files, network or
  code from text (the permission model of Node.js). The translator does so by default, stopping them
  after 30 s without work (#381), and so does the api for the fixtures of a promotion, a minute for
  a mapping at most, and for the mapping runs in test. The api also reads and checks a new mapping
  in a process of its own, with 10 s and 256 MiB, 1 MiB of YAML at most.
- **Queues**: jobs are taken with leases and fenced by the attempt read, poison and stuck jobs are
  given up to a dead-letter queue (#300, #312), and the chaos test kills consumers of the queue
  under load and checks that no job is lost or applied twice (#293, closing #101).
- **Remote MCP server** (#334): tools over Streamable HTTP, behind an API token checked with the api
  on every request, so the api's role and environments decide what is read; requests whose `Origin`
  is not allowed get 403 (`MCP_ALLOWED_ORIGINS`, empty by default); partner text between
  untrusted-content markers. The api takes 300 requests a minute per token from it (#344). The tools
  that act (try a sample or a mapping, configure a partner and its flows, send a test file, replay)
  work in test only, with a dry run (#366, #372, #513): the api refuses (403) and records every call
  of the MCP server that is not a read and acts on a production environment, a promotion included,
  whatever the role of the token. A token can be made for an assistant: the api then keeps these
  rules whatever program calls with it, in test too for promotions, tokens and secrets, and records
  each call. With another token they hold for the calls of the MCP server, known by a header: an
  assistant that could also call the api itself would have that token's rights. No tool manages a
  token, takes a secret, or names one by a variable or a file of the connectors; the addresses of a
  webhook and of an endpoint are given without their path; and a draft keeps the fields of low
  confidence for a person, also when a flow is given another mapping.
- **The local MCP server only reads**, inside the folders it is given (the current one without
  any), unless it is started with `--drafts`: then it also writes, in that folder only, draft
  mappings and flows, the files converted from samples, and the partner's specification and samples
  it takes in, in files only the user can read (#343). Nothing it writes is promoted without a
  person. It marks text taken from files as untrusted ([local MCP server](mcp-local.md)).
- **A partner's specification and samples on an instance** (#143, #513), to draft a flow: kept as
  given, in a test environment only (the api's routes, and a trigger of the table behind them),
  read by the operators of that environment only, every read in the audit log without the content,
  deleted for good on request. They are not sealed, since the api could not read back what it
  seals (#509): what protects them is what protects the partner's messages and files, the roles of
  the api and of the database, encrypted volumes and backups.
- **Endpoint secrets sealed at rest** (#301, #397): sealed to the public key of a sealing key pair
  (X25519, HKDF-SHA256, AES-256-GCM), bound to its context (`endpoint:<environment>:<id>:<field>`)
  so that a sealed value copied to another row, field or environment does not open; rotation with a
  rewrap; a `Secret` type that never prints. The api seals what an admin enters with the public key
  only: it can neither read a stored value back nor open one. No answer, log or audit entry holds a
  value, and the settings of an endpoint refuse one; the MCP server has no tool for them. Only the
  connectors hold the private keys, and send a stored secret only where their own configuration
  sends that endpoint, the connection test included. The private keys are in `.env` and in the
  connectors' environment, never in the database or its backups, which leave `.env` out. Sealing
  keeps a stored secret from being read, not from being replaced: the api, which has the public key,
  can still store a value of its choice for any endpoint. Code running in the api can replace a
  credential, and see those entered while it runs, but cannot open those already stored.
- **Backups** of the database, the archive and the SFTP gateway (#270, #436): encrypted with age
  to public keys and signed by the server (#433, #402), with a check for the operator to run
  every week, and a restore drill in CI every night (#436). A backup in clear or unsigned takes an
  explicit choice, and the [go-live check](go-live-checklist.md) reports it.
- **Point-in-time recovery**, where it is on (`compose.pitr.yaml`): the log of PostgreSQL, its base
  backups and the new files of the archive are encrypted to the same public keys, and signed by the
  server before they go to a bucket. A recovery replays what it reads as the superuser, so it takes
  only what the server signed, checks each file again as it reads it, and says when one is missing.
  Whoever can write in the folder of the machine is taken for PostgreSQL. Whoever can write in the
  bucket can remove the newest files, and make a recovery end earlier: it prints the time it ends at;
  object lock prevents it.
- **Logs, traces and metrics** follow a message across services; from the level `info` up, logs,
  spans and alerts keep the name, code and position of an error, never a value of a document
  (#277, #435, [ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)): a rule that reviewers
  keep, with tests on the paths of a message. PostgreSQL itself, every queue and the disks are
  watched, with alerts (#443); the optional monitoring overlay adds a dead man's switch and the
  health of the in-app alerts (#498).
- **Supply chain**: CodeQL, OpenSSF Scorecard, zizmor on the workflows, dependency review on pull
  requests, Dependabot with a 7-day cooldown, pnpm `minimumReleaseAge` and no install scripts unless
  allowed, actions pinned by commit, signed commits and DCO, required checks and linear history on
  `main`, secret scanning with push protection, review rules for pull requests from outside
  (#438). The published images are built on native runners, signed with cosign (keyless) and
  attested with their provenance and an SBOM per architecture (#429), by a BuildKit and an SBOM
  scanner pinned by digest (#601); an installation checks the signature of the files and of every
  image of a release, and runs the digests it checked (#434, #603,
  [install](install.md#signatures)).
- **No real partner data in the repository**: fictitious samples only, by rule and by review, and a
  guard in CI that keeps UN/EDIFACT directories and registries out of Git (ADR 7).

## Threats by service

Each row: the threat, what mitigates it on `main`, and the gap with the issue that tracks it. A row
without a gap has none known today. What is said of AS2 holds when it is switched on
([AS2](as2-gateway.md)).

### Reverse proxy and edge

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | A web page reaches the local stack through DNS rebinding | Host allow-list, HTTP 421; `Origin` check of the MCP server (#334) | |
| T, E | A known vulnerability of the proxy image | Built from Caddy's sources, pinned, scanned in CI (#346) | |
| I | TLS is missing or weak once exposed | Loopback only by default; the `tls` profile (#309); TLS 1.2 and 1.3 only (Caddy's defaults); HSTS for a real domain, a year, no `includeSubDomains` (#396) | Run the checks of `docs/operations.md` on the pilot's domain |
| D | Floods of requests or slow clients | Requests per client address at the proxy (counted from the right of `X-Forwarded-For`, only from trusted fronts, then passed alone to the api), timeouts for headers, bodies and idle connections, sizes of headers and bodies (#396); connections open at once, in all, and per address on the `tls` profile, where the next one is closed before TLS (`infra/caddy/connlimit`); requests per address and per token in the api; container limits (#306) | Many addresses together (a botnet) can take all the connections: that needs a front with DDoS protection. Behind the plain proxy, the connections of each client are the front's to limit |
| D | The proxy's own memory fills up | Counters per address only, never per token (a header anyone can make up), IPv6 per /56, no metric per address, forgotten within 10 s; 256 MiB, logs rotated (#396) | A flood from more addresses than that (a botnet) needs a front with DDoS protection |
| E | A route exposes an internal service | Only `/api/*`, `/mcp/*` and the console (every other path, `GET` and `HEAD` only) are routed; `worker`, `translator`, `connectors` and PostgreSQL never are: `infra/caddy/routes.caddy` has no other route (`scripts/smoke-compose.sh` checks that the worker's own answer never comes through) | |
| I | A compromised dependency of the api, the MCP server, the console, the worker or the translator sends out what it can read | Their networks are internal: no route out, and no outside name resolved (#612). The plain proxy and the SFTP gateway, whose published ports need another network, get no answer from outside and resolve no name there | What the connectors deliver for them is checked by the connectors (#358), not hidden from a service that can write a job |

### `sftp-gateway`, `as2-gateway`, `connectors` (partner transports)

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | Someone sends files as a partner | SFTP keys per partner (SFTPGo, #289, #292), keys only by default, an address banned after 10 refused keys, 4 unknown user names or 10 refused connections in 10 minutes (#464); mail only with a DMARC (by default) or aligned DKIM pass of the receiving server, unless an endpoint turns the check off explicitly (#308); AS2: messages refused unless signed with one of the two certificates the admin gave for the partner's identifier (ADR 13, #169) | |
| S | A partner's certificate expires or its SFTP host key changes unnoticed | Alerts before expiry and on a changed host key (#329), 30 days before an AS2 certificate in use ends (#169) | |
| T | A file is changed in transit or after receipt | AS2 signature and MIC in the MDN (ADR 13); archived by SHA-256 before acknowledgement (#273), checked on every read (#229) | |
| T | A file is processed twice (an AS2 resend, a poll that repeats) | Deduplication by SHA-256 at the intake (#273, #376); OpenAS2 does not detect duplicates, so this stays the guarantee (ADR 13) | |
| R | A partner denies sending, or we cannot prove we delivered | Archive of raw files, the signed AS2 receipt kept with the file it is for (#168), CONTRL; an append-only audit log in the database (#344, #468) | |
| I | A partner reads another partner's folder | One SFTPGo account per partner, limited to its folder (#289); a test in CI tries every way in, through `..`, absolute paths, links, another account and SSH commands ([SFTP gateway](sftp-gateway.md#partners-kept-apart), #399) | |
| I | A file is attributed to the wrong partner, or test changes production's partners | Attributed to the partner of the endpoint, never to one named in the request (#326, #331); a file sent to the api names a partner of its environment, only an administrator may in production, and each such file is in the audit log; the route where an endpoint names the partner is for the services on the private network only (#519); partners per environment (#389) | On that route an operator token used from the private network may name any endpoint of its environments |
| I | Secrets of an endpoint leak from the database or a backup | Stored sealed, opened by the connectors only (#301, #397); the connection test passes secrets by reference, never reads the service's own variables (#349), and sends a stored secret only to the destination of the connectors' configuration, with its user, TLS mode and host key | A changed secret reaches the connectors when they restart |
| D | Huge or endless uploads, too many connections, a file that fails on every poll | Container limits (#306); per partner at the intake, whatever the transport: file size (per endpoint too), files per minute, files and bytes per day, the first refusal of a partner for a reason in a minute in the audit log (#398); a file refused for good, or that fails 5 times in a row, is set aside and its poller goes on (#516), and a mail with such a file goes to the error mailbox (#483); polls and deliveries bounded against servers that misbehave (#526); on the SFTP gateway, 20 connections at once per address, 200 in all, 10 new ones a second, idle sessions closed after 5 to 8 minutes (#464) | A partner's own limits and an alert when one is reached (#398); a mail that fails for a passing reason is tried again at every poll, without a count; the gateway's disk, when a user is given no quota: the go-live check notes it, and a file the intake refuses stays there until a person looks (#672); connections that never log in hold the total cap for up to 2 minutes each, so a wide attack can fill it: the answer is a front with its own limits |
| E | `connectors` reaches an address chosen by a user or a partner (SSRF): a webhook, a remote server, the connection test, the URL an AS2 message names for its MDN | Every outbound connection checked after resolution, internal ranges refused unless allowed, no redirects (#358); AS2: a receipt goes to the hosts of the endpoint only, and the gateway itself has no way out (ADR 13) | |
| T, I | A test delivery reaches a production partner, or a production file is recorded in test | Flows, partners and tokens of an environment never name another's (#361, #389); each endpoint of the connectors serves one environment, the intake's when it names none, a delivery goes only through an endpoint of its job's environment, and a received file is recorded in its endpoint's (#459) | |
| S, T | Another partner's interchange comes in through a partner's endpoint | The file is the endpoint's partner's (#326, #331); before anything else reads an inbound file, the sender (UNB identification and qualifier) of each of its interchanges must be one of that partner's identifiers, or the message fails with `SENDER_NOT_PARTNER` (#485). One partner only of an environment may own a sender: the api refuses two identifiers that one sender could carry (the same value, with the same qualifier or none on either side), one registration at a time, and a sender that identifiers recorded before could name for two partners fails with `SENDER_AMBIGUOUS`, for whichever of them the file came from | |
| E | Someone else becomes the administrator of the SFTP gateway | SFTPGo's web admin, whose setup page makes one of whoever posts it first, is off: nobody but the operator creates the administrator, with a random password of `.env` (#611). Its REST API is published on the machine only, while the operator sets it up ([install](install.md#first-partner-over-sftp)); the go-live check reports one left open, a web admin turned on, and lists the administrators to confirm | |

### `api`

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | Calls without a valid identity | API tokens on every route but the health checks and the published contract, roles, hashes only (#264) | |
| S | Tokens lost on restart, or not shared between replicas | Tokens and configuration on PostgreSQL (#327, #380) | |
| T | Configuration changed in production | Promotion from test only, with the report of what blocks it; promotion needs a token with production (#361) | |
| T | A service changes what is not its own | One schema and one role per service (#237); the api cannot move a message, take a control reference or change the audit log, and can only add jobs to the queue it sends to (#563) | |
| R | Nobody knows who changed a mapping or what an assistant did | Audit log of changes, refused promotions and MCP calls (#344, #345), in the database, append-only for the api (#468) | |
| I | A user reads another environment's messages | Tokens limited to their environments, 404 for a message of another one, lists and reports (usage included) of the token's environments only (#361, #149) | Scope archive references to an environment, as for the translator below (#671) |
| I | A tenant reads another tenant's data | One instance per customer today | Row-level security per tenant (#175) |
| I | The text of an error quotes partner data (a price, a GLN, a name) | Logs from `info` up, spans and alerts keep the name, code and position of an error; its text only in debug lines, the dead-letter row and the console (#277, #400, [ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)); logs are customer data, rotated by size | |
| D | Expensive queries, large uploads | Pagination, a size limit on uploads (50 MiB), requests limited per address and per token, 30 s per route (120 s for a promotion, its check and a mapping run) and per SQL statement (#396); uploads 60 a minute per token and 4 at once per replica, 2 of them per token, mapping runs 10 a minute per token with a place of the pool kept for promotions, ids that are no UUID answered without a query (#469); a replica handles 6 files that come in, 16 files sent and 32 other requests at once, each kind apart from the others, and refuses the rest; a client that sends or reads slowly holds none of these places, files being sent apart ([overload](operations.md#when-more-comes-than-a-replica-can-handle)) | A timed-out route is answered, not cancelled; a token that trickles its bodies holds its 2 places for as long as a request may last (30 s), and two such tokens hold a replica's; the mappings the api runs (fixtures, runs in test) are in threads of its own process, not in the translator's processes |
| I | A viewer of production reads the mapping drafts and fixtures made in test | Mappings are shared by the environments by design ([permissions](permissions.md)); fixtures are fictitious or anonymized samples | Limit drafts to tokens of test if fixtures ever hold real data |
| E | A role reaches an action it should not | Role per route from the contract (#264); every role × environments × route tested (#361); every operation and MCP tool declares its role and environments, in a [matrix](permissions.md) the tests write (#149) | |

### `worker`

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A job is replayed or forged in the queue | Idempotent consumers, jobs written with the state change in one transaction (ADR 10); leases and fencing (#300, #312) | |
| R | A delivery without trace | State history of every message (architecture) | |
| D | A poison job blocks a queue | Retries with backoff, then a dead-letter queue and redrive (#312); the chaos test kills consumers under load (#293); a file that keeps failing before it is a message is set aside by the connectors (#516) | |
| E | A job payload makes the worker write elsewhere | Payloads carry references and have JSON Schemas (`contracts/jobs` for the jobs between services, the worker's code for its own steps); the worker and the connectors check every job they read against them, and dead-letter one that breaks them (#473) | |

### `translator` (parser, validator, mapping runner, ERP formats)

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A partner file makes the translation wrong without an error | Validation before and after conversion, positioned errors, round-trip tests, strict ERP readers fuzzed with damaged files (#259); numbers read with the interchange's decimal mark (#235, #387) | |
| T | A CSV written for the ERP runs as a formula when a person opens it in a spreadsheet | `formulaGuard` of each CSV format (#352): an apostrophe in front by default, or the document refused, or `none` for an ERP without a spreadsheet. The XML and JSON writers escape every value | |
| T, D, I | A hostile or damaged XML or JSON file on the ERP side names an entity or a file to read, goes as deep as a parser can, or repeats a value so that one of them is lost | The reader refuses a document type declaration, so it knows no entity but the five of XML and opens nothing (`packages/erp-formats/src/xml-read.ts`); 100 levels deep, 1,000 attributes on an element, 10,000 names in an object, 1,048,576 characters in a value and 200,000 records at most ([limits](../contracts/erp-formats/README.md#limits)); a value or a property that comes twice, and what the format does not describe unless it says `unknown: ignore`, is an error with its position. Both readers are fuzzed with damaged files | |
| I | A mapping reads what it should not | Runs in the sandbox without network, file system or database, which Node.js refuses to its process too; the service has no database access | |
| I | Any holder of a file's hash can read it through the translator | The translator is on the internal network only | Scope archive references to an environment (#671) |
| D | A mapping or a file exhausts CPU or memory | Sandbox limits, values and output bounded as JSON (#236), memory budgets of the parser; workers in child processes (#247), by default in the translator (#381), whose time and whole memory are limited from outside; the service itself never reads a document; the flows take turns, and a call waits for a bounded time ([translator](translator.md#what-a-document-cannot-do)) | |
| E | A mapping escapes the sandbox | No `$eval`, JSONata looks up own properties only; an audit found no escape (#231 to #234); a child process also contains an engine bug (#247, #381): it has no environment, and may open no file, connection or process | |

### `mcp` and the local MCP server

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S | An assistant acts without the user's consent | The remote server checks the user's token with the api on every request and acts with its role and environments (#334, #361) | |
| S | A web page calls the remote server from the user's browser | `Origin` refused unless allowed (#334) | |
| T | A file steers the assistant (prompt injection) | Text from files and users between untrusted-content markers that the text cannot close; the tools that act work in test only, which the api enforces for every call of the MCP server; each tool reaches only the operations of the api it declares (#442); promotion, tokens and secrets are a person's (ADR 8) | A steered assistant can do in test what its token may: give it the least role it needs. Each new tool that acts is to be reviewed against this row |
| R | An assistant's action cannot be traced | Every request a tool makes to the api recorded under the caller's token, up to the 300 a minute it may make (#345, #344), in the database (#484) | |
| I | Partner data reaches the model provider | The user's own model and key; privacy notes ([local MCP server](mcp-local.md)); private ingestion on the machine (#343); a specification kept on an instance is read by operators of its test environment only (#513) | |
| D | An assistant floods the api | 300 requests of the MCP server to the api a minute per token (#344); the server handles 16 requests at once, half of what the api gives it and the console, 8 of a token at most, holds 48 with those that a client sends or reads slowly, and stops what it asked for a client that left; the api counts each client of the MCP server by its own address, and the server refuses again, without asking the api, a token the api refused | |
| E | An assistant reads files outside its scope through the local server | Folders given at start, links resolved, registry folders checked file by file; a file outside them and one that is not there are refused alike | Started without a folder, it serves the current one, unless that is the root of the disk or holds the home folder: always give it one ([local MCP server](mcp-local.md)) |

### `web`

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| S, E | Cross-site request forgery, token theft | Bearer token in a header, not a cookie, so no CSRF; kept in session storage unless the user asks to stay signed in; the environments a page offers are the token's (#361; the filter of the audit page lists both, and the api answers for the token's only) | |
| I | Partner data shown in the browser runs as script (XSS) | React renders text, and no page writes HTML (no `dangerouslySetInnerHTML`, `innerHTML` or `eval`); strict Content Security Policy, no inline script (#265), and Trusted Types (#673): a browser that has them refuses a string as HTML or as a script, and only a script of the console's own origin may start a worker; a link from a mapping is followed only when it is an http or https address | |
| T | The console is framed, or another site's window drives it (clickjacking, `window.opener`) | `frame-ancestors 'none'` and `X-Frame-Options: DENY`; `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy: same-origin`, sent by the console's own server as well as the proxy | |
| I, E | A partner's file runs when it is downloaded or opened from the api | Downloads are `application/octet-stream`, `attachment`, with `nosniff`; every answer of the api has `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox`, whatever proxy is in front; the file name is encoded so that nothing breaks out of the header, and saved without separators or control characters | |

### PostgreSQL and the archive

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A stored file is changed | Content addressing: every read checks the SHA-256 (#229); backups checksummed and signed by the server; `verify-backup.sh` restores one into a throw-away database and checks it, every week where the operator schedules it, and the monitoring overlay alerts after 8 days without (#402) | |
| I | A backup or a disk leaks | Endpoint secrets stored sealed, the private keys outside the database and its backups (#397); the partner's files, and the specifications and samples kept to draft a flow (#143), are in clear inside them, hence what follows; backups encrypted with age to public keys, the private key off the server, and signed by the server so that a restore refuses a forged one; the archive and the database on encrypted volumes or S3 default encryption, by decision ([backup](backup.md#the-archive-and-the-database-at-rest), #402) | |
| I | A flaw of the api reads the database, or its answers and logs show a secret | The api's role cannot read a sealed value, only which fields are set (#397); values are never answered, logged or audited | |
| D | The database or the archive fills up | Container limits (#306), logs of every container capped at 100 MB, alerts on stuck queues and failing jobs, alerts before the database, the archive or the backups fill up, in space or in files (#402); retention of messages and files on a schedule (#456), once applied | |
| E | A service uses another's tables | One schema and one role per service in the migrations (#237), each with what its service does and nothing else (#563), tested role by role | |

### Supply chain and repository

| | Threat | Mitigation | Gap |
| --- | --- | --- | --- |
| T | A compromised dependency, action or image | Pinned versions and digests, 7-day cooldown, dependency review, Scorecard, zizmor, every image scanned (#245, #346); published images signed with cosign, with provenance and an SBOM (#429), and checked by `install.sh`, which runs them by digest (#603) | |
| T | A third-party component of a gateway is weak or abandoned | SFTPGo pinned by digest; OpenAS2 in its own container, without a database nor a way out, our own image built from a tagged commit and run against four other implementations at each change, the AS2 test partner as a fallback (ADR 13). If a message took the AS2 gateway over: no database, no Internet, no volume but the two it shares, where the connectors read files only, follow no link and check the digest of each content; the relay sends to the address of an endpoint and nowhere else | It would have the AS2 private keys in use, could forge receipts and received files, and reaches the proxies and the metrics of the connectors. There it can choose the address it is counted under while `LIBREDI_TRUSTED_PROXIES` holds private ranges, the default |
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
| P2 | **Scope archive references to an environment**, so that a hash alone never reads a file (#671) | Open |
| P2 | **Decide what an error may quote of a document**, and whether logs are customer data (#400) | Done ([ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)) |
| P2 | **Quarantine poison files** (#275) and limit what a partner can send (#398) | Done (#516, #519); a partner's own limits and an alert when one is reached are open |
| P2 | **Keep the services off the Internet but the connectors** (#612), and close the set-up page of the SFTP gateway (#611) | Done ([networks](operations.md#networks), [the administrator](sftp-gateway.md#the-administrator)) |
| P2 | **Workers in processes** for the mappings | Done (#247, #381) |
| P2 | **Keep test and production apart in the connectors** (#437) and **check each interchange's sender** | Done (#459, #485) |
| P2 | **Neutralise formulas in CSV cells** written for the ERP | Done (#352) |
| P2 | **Prove the SFTP isolation** between partners (#399) and **validate jobs on read** (#401) | Done (#450, #473) |
| P3 | **Container limits and readiness**: limits are in place (#306); a readiness that stops routing to a replica that is full is not | Half done |
| P3 | Encrypt and verify backups and the archive (#402); row-level security per tenant (#175); SBOM and signed images (#18); review rules for outside contributors (#403) | Done except row-level security (#433, #429, #438); one instance per customer until then |

## Open questions for review

1. **One connectors process for both environments.** It holds the endpoints and the secrets of
   test and production, kept apart by their ids and environments (#459, #497). A deployment per
   environment can share the delivery queue (#574): is it worth its cost, at least for the hosted
   offer?
2. **Process isolation for mappings.** #381 measures it: is the cost per idle replica, with
   workers stopped after 30 s, acceptable for the hosted offer?
3. **Audit log integrity.** Is an append-only table enough, or do invoices and promotions need
   signed or externally anchored entries?
4. **Model providers.** Which providers may the hosted offer send partner data to, and how is the
   choice recorded per tenant?
5. **AS2 asynchronous MDNs.** Some stations may expect the URL a message names to be honoured;
   ADR 13 and the test partner only use the configured one. Keep that rule?

## Not covered yet

The French e-invoicing platforms (M9), after v1.0; Kubernetes (#176), the hosted
infrastructure and its operators (M10); and physical security: each gets its section when its
design exists. The first production is one machine: its operators and its host are trusted.
