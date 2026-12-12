# Changelog

## 1.0.0-rc.1 (2026-12-12)

**A release candidate, for the shadow pilot.** Libredi 1.0.0-rc.1 is the version that runs next to
an existing EDI provider, on the same traffic, while the provider stays the one the business relies
on ([pilot exit criteria](https://github.com/imapanda/libredi/blob/v1.0.0-rc.1/docs/pilot-exit-criteria.md)). It is not 1.0: version 1.0 is declared
after the pilot, once its exit criteria hold. Until then, anything may still change, and each
release candidate says what to do to upgrade to the next.

What it does: it receives EDIFACT and ERP files over SFTP (its own gateway, or a partner's server it
polls), FTP, email and ERP folders; validates them against the UN/EDIFACT directories you build
yourself; translates them with versioned mappings tested on fixtures; delivers the results over
the same transports and webhooks; writes and matches CONTRL acknowledgements; and keeps every file
in its archive. A console shows each message and why it failed, replays it, and promotes
configuration from test to production; an MCP server gives AI assistants read-only and test-only
tools. It runs on one Linux machine with Docker Compose. AS2 (M8), French e-invoicing through a
*plateforme agréée* (M9; Libredi is not one) and Kubernetes (M10) come after 1.0.

### Install

On a Linux server with Docker Engine 28 or later (amd64 or arm64):

```bash
release=https://github.com/imapanda/libredi/releases/download/v1.0.0-rc.1
curl -fsSLO "$release/install.sh" -O "$release/SHA256SUMS" -O "$release/SHA256SUMS.sigstore.json"
grep ' install.sh$' SHA256SUMS | sha256sum -c
sh install.sh --version v1.0.0-rc.1 --dry-run
sh install.sh --version v1.0.0-rc.1 --domain edi.example.org --email ops@example.org
```

`SHA256SUMS` lists the release's archive and `install.sh`, and is signed by the release workflow
(`SHA256SUMS.sigstore.json`, checked by `install.sh` when cosign is installed).

See the [install guide](https://github.com/imapanda/libredi/blob/v1.0.0-rc.1/docs/install.md). The images are on GitHub Container Registry,
`ghcr.io/imapanda/libredi-<service>:1.0.0-rc.1`, for amd64 and arm64, signed with cosign (keyless)
and with provenance and SBOM attestations ([how to verify them](https://github.com/imapanda/libredi/blob/v1.0.0-rc.1/docs/ci-cd.md#verifying-an-image)).

### Upgrade notes

None from an earlier release: this is the first one. From here on, each release says what an
upgrade needs ([upgrades](https://github.com/imapanda/libredi/blob/v1.0.0-rc.1/docs/upgrades.md)), and `install.sh --upgrade` backs up before it changes
anything.

**From a build of `main` before this release** (a pilot machine installed from a checkout):

- **Fill in each partner's identifiers before upgrading.** An inbound interchange is now checked
  against the partner of the endpoint it came through (#485): a file whose UNB sender is not one
  of that partner's identifiers is refused (`SENDER_NOT_PARTNER`). [Upgrades](https://github.com/imapanda/libredi/blob/v1.0.0-rc.1/docs/upgrades.md)
  has the step, and a check that lists the partners without identifiers before you upgrade.
- **Import the flows configured from files.** The worker now runs only the flows the api stores
  (#478): a message of a flow configured from a folder of `config/flows` (`LIBREDI_FLOW_FOLDERS`)
  fails `FLOW_NOT_CONFIGURED` until that flow is imported with `libredi flow import`
  ([upgrades](https://github.com/imapanda/libredi/blob/v1.0.0-rc.1/docs/upgrades.md#flows-from-files-to-the-database-452)).
- **Set the sealing keys of the endpoints' secrets.** The passwords, keys and webhook secrets of
  the endpoints are now stored sealed to a public key (#475, #509): the api has the public key
  (`LIBREDI_SEAL_PUBLIC_KEY`) and cannot open what it stores; only the connectors have the private
  keys (`LIBREDI_SEAL_PRIVATE_KEYS`). `scripts/init-env.sh`, which `install.sh` runs, adds a pair
  to `.env`. Keep a copy of the private keys apart from the backups: without them, the stored
  secrets cannot be opened. Upgrade the api and the connectors together across migration 0022
  ([operations](https://github.com/imapanda/libredi/blob/v1.0.0-rc.1/docs/operations.md#the-sealing-keys-of-the-secrets),
  [upgrades](https://github.com/imapanda/libredi/blob/v1.0.0-rc.1/docs/upgrades.md#supported-upgrades)).
- **Name the mail server's authserv-id on each mailbox endpoint.** Mailbox endpoints
  (`"kind": "imap"`) now take mail only with the DMARC pass of your receiving mail server by
  default (#489). Before upgrading, add `"authServId": "<the authserv-id your mail server writes at
  the start of its Authentication-Results headers>"` to each imap endpoint of `connectors.json` (or
  `"requireAuthentication": "dkim"` for an aligned DKIM pass, or `"none"` to keep taking the From
  header as written). An imap endpoint without `authServId` is left off at start: its other
  endpoints run, the connectors log `endpoint disabled` with `SENDER_CHECK_NOT_CONFIGURED`, and
  the alert `LibrediEndpointDisabled` fires until it is fixed and the connectors restarted. The
  receiving server must add its Authentication-Results header to every mail and remove incoming
  ones with its id
  ([connectors, files in](https://github.com/imapanda/libredi/blob/v1.0.0-rc.1/docs/connectors.md#files-in)).

### Known limitations

- **Receiving webhooks** is not wired yet: partners send files over SFTP, FTP or email.
- **The SFTP gateway's users** are created through SFTPGo's REST API (the install guide has the
  commands), not from the console; files for a partner go to its own server, by mail or by webhook,
  not into its folder on the gateway.
- **The private sealing keys of the endpoints' secrets** live in `.env`: lose `.env` and its copy,
  and the stored secrets have to be entered again.
- **One machine**: no high availability, no managed PostgreSQL or S3 archive in production yet.

### What is in it

Every change since the beginning of the project, by milestone of the [roadmap](https://github.com/imapanda/libredi/blob/v1.0.0-rc.1/docs/roadmap.md).

### M0, foundations

- Create the monorepo skeleton with one image and one CI job per service ([#189](https://github.com/imapanda/libredi/pull/189))
- Generate TypeScript and Go code from the contracts and check it for drift ([#199](https://github.com/imapanda/libredi/pull/199))
- Link #123 to the issue or pull request on github ([#406](https://github.com/imapanda/libredi/pull/406))
- Fix: install the signal handlers before saying the service is listening ([#230](https://github.com/imapanda/libredi/pull/230))

### M1, the EDIFACT engine

- Define the JSON Schema of the EDIFACT definition registry ([#194](https://github.com/imapanda/libredi/pull/194))
- Download the UN/ECE directories and parse them into the registry ([#197](https://github.com/imapanda/libredi/pull/197))
- Add the libredi registry build command and the derived data guard ([#198](https://github.com/imapanda/libredi/pull/198))
- Tokenize EDIFACT files into a flat token stream ([#203](https://github.com/imapanda/libredi/pull/203))
- Find the messages of a file and check its character sets ([#204](https://github.com/imapanda/libredi/pull/204))
- Read messages into a tree with positions and a memory budget ([#205](https://github.com/imapanda/libredi/pull/205))
- Write trees back byte for byte and support syntax version 4 ([#206](https://github.com/imapanda/libredi/pull/206))
- Validate envelopes and report errors in plain language ([#207](https://github.com/imapanda/libredi/pull/207))
- Validate message structure and data elements against a registry ([#208](https://github.com/imapanda/libredi/pull/208))
- Write CONTRL acknowledgements and match the ones that come in ([#209](https://github.com/imapanda/libredi/pull/209))
- Add libredi inspect to show an EDIFACT file and its validation report ([#210](https://github.com/imapanda/libredi/pull/210))
- Add partner overrides that change the rules of a registry for one flow ([#214](https://github.com/imapanda/libredi/pull/214))

### M2, mappings and the command line

- Define the canonical documents and generate their types ([#195](https://github.com/imapanda/libredi/pull/195))
- Define the mapping format with confidence and specification references ([#196](https://github.com/imapanda/libredi/pull/196))
- Write and read csv, write json and xml, from format configurations ([#211](https://github.com/imapanda/libredi/pull/211))
- Add the sandboxed mapping runner and libredi test ([#212](https://github.com/imapanda/libredi/pull/212))
- Write and read fixed-width files from a record layout ([#213](https://github.com/imapanda/libredi/pull/213))
- Add a read-only local mcp server over stdio, with its guide ([#223](https://github.com/imapanda/libredi/pull/223))
- Build EDIFACT messages from the documents of mappings ([#225](https://github.com/imapanda/libredi/pull/225))
- Add reference flows and libredi convert ([#227](https://github.com/imapanda/libredi/pull/227))
- Run pool workers in child processes on request, so memory exhaustion cannot abort the pool ([#247](https://github.com/imapanda/libredi/pull/247))
- Add inbound reference flows for supplier invoices, despatch advices and order responses ([#286](https://github.com/imapanda/libredi/pull/286))
- Compare the erp files of libredi with those of the provider, and propose the pilot exit criteria ([#302](https://github.com/imapanda/libredi/pull/302))
- Guard the text cells of a csv against spreadsheet formulas ([#352](https://github.com/imapanda/libredi/pull/352))
- Fix: bound the output as json before serializing it, and refuse functions ([#236](https://github.com/imapanda/libredi/pull/236))
- Fix: read a timestamp without an offset as utc in $toMillis ([#238](https://github.com/imapanda/libredi/pull/238))
- Fix: check the mapping and the input the runner is given, and bound the queue of the pool ([#250](https://github.com/imapanda/libredi/pull/250))
- Fix: give numbers to mappings with a point, and write them with the mark of the envelope ([#252](https://github.com/imapanda/libredi/pull/252))
- Fix: follow the scopes of an expression when refusing unavailable functions ([#257](https://github.com/imapanda/libredi/pull/257))
- Fix: compile a mapping once per worker, however often it is parsed ([#330](https://github.com/imapanda/libredi/pull/330))
- Fix: make the reference flows run against the real D.96A directory ([#347](https://github.com/imapanda/libredi/pull/347))

### M3, the reliable core

- Add the content-addressed archive with filesystem and s3 backends ([#229](https://github.com/imapanda/libredi/pull/229))
- Add the m3 data model as sql migrations, with gap-free numbering ([#237](https://github.com/imapanda/libredi/pull/237))
- Bootstrap fastify with zod, openapi and health endpoints, and generate the api client ([#240](https://github.com/imapanda/libredi/pull/240))
- Add retention policies per environment, with a dry run before removal ([#241](https://github.com/imapanda/libredi/pull/241))
- Add pgmq jobs with retries, dead-letter queues and redrive ([#246](https://github.com/imapanda/libredi/pull/246))
- Add the message state machine as types and data ([#248](https://github.com/imapanda/libredi/pull/248))
- Detect duplicates by content hash and interchange reference ([#249](https://github.com/imapanda/libredi/pull/249))
- Add the transactional outbox to the data model ([#251](https://github.com/imapanda/libredi/pull/251))
- Run mappings behind a stateless REST interface ([#254](https://github.com/imapanda/libredi/pull/254))
- Make the flow a contract and check its mapping chain at load ([#255](https://github.com/imapanda/libredi/pull/255))
- Run recurring jobs from schedules any worker replica can claim ([#263](https://github.com/imapanda/libredi/pull/263))
- Authenticate api tokens and check roles on every route ([#264](https://github.com/imapanda/libredi/pull/264))
- Replay messages as new linked messages with chosen mapping versions, and deliver outputs idempotently ([#271](https://github.com/imapanda/libredi/pull/271))
- Receive messages archive first and idempotently ([#273](https://github.com/imapanda/libredi/pull/273))
- Follow a message across services with logs, traces and metrics ([#277](https://github.com/imapanda/libredi/pull/277))
- Stop cleanly on a signal and keep the lease of long jobs ([#284](https://github.com/imapanda/libredi/pull/284))
- Add configuration endpoints with test to production promotion ([#288](https://github.com/imapanda/libredi/pull/288))
- Fence every change to a job by the attempt read, and give up poison and stuck jobs ([#312](https://github.com/imapanda/libredi/pull/312))
- Carry inbound and outbound messages from received to a delivery job for the connectors ([#316](https://github.com/imapanda/libredi/pull/316))
- Send the parse job of a received message, and release the keys of one not recorded ([#317](https://github.com/imapanda/libredi/pull/317))
- Keep the state of the worker, the tokens of the api and intake in the schema ([#318](https://github.com/imapanda/libredi/pull/318))
- Run the pipeline on postgresql, the archive folder and the translator ([#319](https://github.com/imapanda/libredi/pull/319))
- Take the direction of an archived file from the endpoint it came through ([#326](https://github.com/imapanda/libredi/pull/326))
- Keep tokens and messages on PostgreSQL when a database is set ([#327](https://github.com/imapanda/libredi/pull/327))
- Deliver alerts through the connectors with transport.deliver ([#360](https://github.com/imapanda/libredi/pull/360))
- Read and write the shared archive of @libredi/archive ([#374](https://github.com/imapanda/libredi/pull/374))
- One unit of work per intake, duplicates under race, atomic last-admin check, endpoints by name ([#376](https://github.com/imapanda/libredi/pull/376))
- The PostgreSQL side of #376: one transaction per intake, and a locked last-admin check ([#379](https://github.com/imapanda/libredi/pull/379))
- Keep the configuration on PostgreSQL when a database is set ([#380](https://github.com/imapanda/libredi/pull/380))
- Run the mapping workers as processes, stopped after 30 s without work ([#381](https://github.com/imapanda/libredi/pull/381))
- Give each environment its own partners ([#389](https://github.com/imapanda/libredi/pull/389))
- Make messageId optional in the job envelope ([#391](https://github.com/imapanda/libredi/pull/391))
- Run the fixtures of a promotion in the translator, over REST ([#392](https://github.com/imapanda/libredi/pull/392))
- Token environments, replay idempotency keys and the CONTRL read (decisions of 2026-12-04) ([#411](https://github.com/imapanda/libredi/pull/411))
- Fix: refuse a partner other than the one of the endpoint a file came through ([#331](https://github.com/imapanda/libredi/pull/331))
- Fix: exit on SIGTERM only once the workers of the pool have ([#412](https://github.com/imapanda/libredi/pull/412))

### M4, transports

- Push and poll files over sftp and ftp under leases ([#239](https://github.com/imapanda/libredi/pull/239))
- Read and write erp drop folders and send and receive signed webhooks ([#266](https://github.com/imapanda/libredi/pull/266))
- Poll mailboxes over imap and send email over smtp ([#267](https://github.com/imapanda/libredi/pull/267))
- Run sftpgo in compose with its own postgresql database ([#289](https://github.com/imapanda/libredi/pull/289))
- Forward sftp gateway uploads to the message intake ([#292](https://github.com/imapanda/libredi/pull/292))
- Share leases between replicas with postgresql advisory locks ([#296](https://github.com/imapanda/libredi/pull/296))
- Take pgmq jobs with leases, fencing, retries and a graceful stop ([#300](https://github.com/imapanda/libredi/pull/300))
- Require the mail server's dkim or dmarc verdict, and keep refused mail visible ([#308](https://github.com/imapanda/libredi/pull/308))
- Read and write the shared filesystem archive ([#310](https://github.com/imapanda/libredi/pull/310))
- Run the configured pollers and deliveries in the service ([#311](https://github.com/imapanda/libredi/pull/311))
- Log, trace and count like the other services ([#328](https://github.com/imapanda/libredi/pull/328))
- Alert before endpoint certificates expire and when sftp host keys change ([#329](https://github.com/imapanda/libredi/pull/329))
- Test an endpoint's connection step by step for the console ([#349](https://github.com/imapanda/libredi/pull/349))
- Refuse internal destinations on every outbound connection ([#358](https://github.com/imapanda/libredi/pull/358))
- Send a file as the text body of a mail ([#364](https://github.com/imapanda/libredi/pull/364))
- About and licences page with SFTPGo's attribution and source, and the shared db network in the docs ([#414](https://github.com/imapanda/libredi/pull/414))
- Fix: fence jobs like @libredi/queue does ([#375](https://github.com/imapanda/libredi/pull/375))

### M5, the console

- Bootstrap the react console with sign-in, role-aware navigation and translations ([#265](https://github.com/imapanda/libredi/pull/265))
- Add the message list with filters and pagination ([#291](https://github.com/imapanda/libredi/pull/291))
- Add the partners, endpoints and flows screens, with promotion ([#295](https://github.com/imapanda/libredi/pull/295))
- Add the message detail page with the file segment by segment ([#298](https://github.com/imapanda/libredi/pull/298))
- Edit a mapping field by field and preview its fixtures in the browser ([#307](https://github.com/imapanda/libredi/pull/307))
- Review the differences with production before promoting a flow ([#333](https://github.com/imapanda/libredi/pull/333))
- Explain the problems of a message in plain language on its detail page ([#335](https://github.com/imapanda/libredi/pull/335))
- Alert settings per environment, in the api and the console ([#336](https://github.com/imapanda/libredi/pull/336))
- Complete the input paths of an expression in the mapping editor ([#337](https://github.com/imapanda/libredi/pull/337))
- Audit log in the api and the console ([#344](https://github.com/imapanda/libredi/pull/344))
- Test the connection to an endpoint from the console ([#357](https://github.com/imapanda/libredi/pull/357))
- Validate a sample file in test, and explain promotion without production ([#368](https://github.com/imapanda/libredi/pull/368))
- Replay a message from the console and the api, as a new message linked to it ([#370](https://github.com/imapanda/libredi/pull/370))
- The detail of a message, with what happened, its documents side by side and its outputs ([#431](https://github.com/imapanda/libredi/pull/431))

### M6, MCP and AI onboarding

- Draft a mapping from a partner's specification, and hand it over to a person ([#314](https://github.com/imapanda/libredi/pull/314))
- Serve read-only tools over streamable http behind an api token ([#334](https://github.com/imapanda/libredi/pull/334))
- Take in a partner's specification and samples privately ([#343](https://github.com/imapanda/libredi/pull/343))
- Record every tool call in the audit log ([#345](https://github.com/imapanda/libredi/pull/345))
- Validate a sample and run a mapping in test, from the api and the MCP server ([#366](https://github.com/imapanda/libredi/pull/366))
- Dry runs and idempotency keys for the MCP tools that try things in test ([#372](https://github.com/imapanda/libredi/pull/372))

### M7, ready for the pilot

- Back up and restore the database of the stack and the archive ([#270](https://github.com/imapanda/libredi/pull/270))
- Add health dashboards, alerts and a scrape configuration on the metrics of service-kit ([#276](https://github.com/imapanda/libredi/pull/276))
- Add an install script for a fresh server, and a release checklist ([#278](https://github.com/imapanda/libredi/pull/278))
- Alert once per incident by email and signed webhook ([#281](https://github.com/imapanda/libredi/pull/281))
- Seal secrets at rest with envelope encryption ([#301](https://github.com/imapanda/libredi/pull/301))
- Add a tls profile with HTTPS and a certificate from Let's Encrypt ([#309](https://github.com/imapanda/libredi/pull/309))
- Limit each token to its environments ([#361](https://github.com/imapanda/libredi/pull/361))
- Count usage per day, environment and direction ([#373](https://github.com/imapanda/libredi/pull/373))
- Run the stack on its database and archive, with a migrate service and login roles ([#430](https://github.com/imapanda/libredi/pull/430))
- Rate limits, timeouts and hsts at the proxy and the api before exposure ([#432](https://github.com/imapanda/libredi/pull/432))
- Encrypted, signed and checked backups, and alerts before storage fills up ([#433](https://github.com/imapanda/libredi/pull/433))
- Install a release from its published images, with https and a first admin token ([#434](https://github.com/imapanda/libredi/pull/434))
- A restore drill in CI, and the SFTP gateway in the backups ([#436](https://github.com/imapanda/libredi/pull/436))
- Watch postgresql itself and every pgmq queue, with alerts and a dashboard ([#443](https://github.com/imapanda/libredi/pull/443))
- Alert sweeps on a schedule, and a contrl matched by the interchanges it names ([#447](https://github.com/imapanda/libredi/pull/447))
- Fix: give every container a limit on memory, CPU and processes ([#306](https://github.com/imapanda/libredi/pull/306))
- Fix: build the reverse proxy from Caddy's sources and scan its image ([#346](https://github.com/imapanda/libredi/pull/346))
- Fix: refuse a sealed secret whose base64url is not canonical ([#384](https://github.com/imapanda/libredi/pull/384))
- Fix: run the services as the caller, and read and clean up through a container ([#413](https://github.com/imapanda/libredi/pull/413))
- Fix: record a second copy of an erp file as a duplicate, and never answer 201 for nothing stored ([#440](https://github.com/imapanda/libredi/pull/440))
- Fix: send again the uploads a failed hook call left in the sftp gateway's in folders ([#446](https://github.com/imapanda/libredi/pull/446))

### M9, French e-invoicing (preparation)

- Write en 16931 invoices in ubl and cii from canonical invoices ([#305](https://github.com/imapanda/libredi/pull/305))

### Also in this release

29 documentation, 18 tests, 7 continuous integration, 2 features without a milestone, 2 refactoring, 2 build, and 17 dependency updates.

