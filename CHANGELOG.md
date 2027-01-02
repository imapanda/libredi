# Changelog

## 1.0.0-rc.2 (date of the release)

**The second release candidate, still for the shadow pilot.** It is what rc.1 showed had to change
before a first production: who may send what is checked more strictly, the secrets of the endpoints
can no longer be opened by the api, the SFTP gateway is safe to publish, and an installation can be
watched, upgraded and rebuilt from its backups, each with a drill. It is not 1.0: that comes after the
pilot, once its [exit criteria](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/pilot-exit-criteria.md) hold.

**Upgrading from rc.1 asks for work by hand**: read the whole of the next section first, and try it
on a copy of the machine.

### Upgrade notes

Migrations 0022 to 0042 run at the start, all in one transaction (#773). If one fails, none is applied,
and rc.1 can be started again on the same database. Once they are applied, going back is a restore of the
backup that the upgrade takes ([rolling back](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/upgrades.md#rolling-back)). The services are stopped meanwhile:
an upgrade one service at a time is not supported. With about two million messages, 0039 builds its indexes
for a minute: `migrate` then refuses to start until `LIBREDI_MIGRATE_MAX_WAIT_SECONDS=300`, in `.env`,
accepts that time ([what the start does](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/upgrades.md#what-the-start-does)).

**Before**, while rc.1 still runs:

1. **Take the stored secrets out of the way**: the passwords, private keys and webhook secrets entered in
   the console or the api, which `connectors.json` names `{"stored": "<field>"}`. rc.1 sealed them under
   `LIBREDI_MASTER_KEYS`, which nothing opens any more (#509), and the new connectors do not start
   while an endpoint names one. For each, put its value in a file of `config/secrets/`, owned by the user
   who installed Libredi (`LIBREDI_UID`), mode 600; write `{"file": "/etc/libredi/secrets/<name>"}` in its
   place, and restart the connectors. After the upgrade, you may store them again, under the new keys.
2. **Say how the sender of a mail is checked.** From this release, a mailbox endpoint
   (`"kind": "imap"`) takes a mail only with the DMARC pass of your receiving mail server (#489).
   Add `"authServId": "<the authserv-id it writes at the start of its Authentication-Results
   headers>"` to each one in `connectors.json`, or it stays off after the start, with
   `SENDER_CHECK_NOT_CONFIGURED` in the log ([connectors](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/connectors.md#files-in)). On
   rc.1 there is no check unless you ask for it: set `"requireAuthentication": "dmarc"` as well, now,
   if you take mail. The first notes of rc.1 said otherwise. In the same file, `deliver.concurrency` may be
   16 at most: the connectors do not start with more.
3. **Get a public key from each partner that uses the SFTP gateway with a password.** The gateway
   takes keys only (#487). These users have a password and no key:

   ```bash
   docker compose exec postgres psql -U libredi -d sftpgo -c \
     "select username from users where coalesce(password, '') <> '' and coalesce(public_keys::text, '') in ('', 'null', '[]')"
   ```

   For a partner that cannot use a key, `LIBREDI_SFTP_PASSWORD_LOGIN=true` in `.env`, with a long password
   ([gateway](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/sftp-gateway.md#against-password-guessing-and-floods)).
4. **Look at the names of the files you deliver**: the `name` of each entry of `files` in a CSV or
   fixed-width format, and the `outputName` of a flow that delivers JSON or XML. A name is now refused
   when it has one of `/ \ : * ? " < > |`, a control or invisible character, a space or a dot at the start
   or the end, a name that Windows reserves (`CON`, `NUL`, `COM1`...), or more than 200 bytes, counted with
   the `-<id of the message>` (37 characters) that one file per message adds (#486). The worker runs no
   flow with such a name (`FLOW_NOT_CONFIGURED`): change the name in a new version, and promote it before
   you upgrade. The upgrade lists the flows that are left, and stops (#654).
5. **Check the mappings against the new engine** (jsonata 2.3.3; rc.1 had 2.2.2). rc.1 has no command for
   it: from a clone at `v1.0.0-rc.2`, after `pnpm install --frozen-lockfile`, run
   `LIBREDI_API_TOKEN=<token> pnpm --filter @libredi/cli libredi recheck --api http://127.0.0.1:8080/api`
   ([upgrades](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/upgrades.md#running-an-upgrade)). It decides on the versions that your
   flows run, and warns of the others (#728). Three things changed for mappings. A number of an EDIFACT
   element comes without its padding (`0001` reads `1`), so a comparison with the zeros no longer matches
   (#565). `$toMillis` refuses a date that does not exist, such as 30 February (#565). And a run now has
   limits of time, memory and steps (#813).
6. **If production keeps its messages for less than 6 years**, set that floor in the database after
   the upgrade, as its owner ([retention](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/operations.md#retention)): until then, nothing is
   removed (#564).
7. **If a partner sends more than 120 files a minute, or 20,000 files or 10 GiB a day**, raise its limits
   in `.env` first (`LIBREDI_PARTNER_FILES_PER_MINUTE` and the others), or a part of its files waits (#398)
   ([limits](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/operations.md#what-a-partner-may-send)).
   An ERP file now holds 10,000 documents at most, as a partner's file does (`TOO_MANY_DOCUMENTS`): have the
   ERP write several (#817). And a partner's file in which more than 500 interchanges ask for an
   acknowledgement is refused whole, without an answer (`TOO_MANY_INTERCHANGES`): have it send several (#753).
8. **If programs of yours call the api**, these changes stop one written for rc.1:
   - `POST /messages` needs `partnerId` (#480), and a replay needs an `Idempotency-Key`: 400 without;
   - in production, only an administrator's token sends a file as a partner (`POST /messages`, or
     `POST /messages/archived` without an endpoint): an operator's gets 403;
   - the limits of step 7 answer 429, with `Retry-After`;
   - the channels of `PUT .../alert-settings` name an `endpoint` of the connectors, and have no `secret`
     (#576);
   - the search `q` of `GET /messages` finds the start of a message id, no longer any part of it (#801);
   - the settings of a flow hold no `envelope.test`, and no `fileNames` other than `per-message`: 400 (#604,
     #608).
9. **Tell the people who receive your files** what changes for them:
   - in the test environment, every interchange and CONTRL is marked as a test (UNB 0035), and its name says
     so (`12.test.edi`). In production none is marked, except the CONTRL of an interchange that is a test,
     whatever the flow says; names change only where files for two partners go to one endpoint
     (`12-<id of the message>.edi`) (#604, #608);
   - a partner that puts acknowledgements and orders in one file has the whole file refused, where its orders
     were lost (#651); and a CONTRL with a wrong count or reference is refused, where it was applied;
   - a CSV for the ERP has an apostrophe before each place of a text where a spreadsheet could start a
     formula, no longer only at its start: `Dock 7; -2 floors` is written `"Dock 7;' -2 floors"`. An ERP that
     no spreadsheet follows can have `formulaGuard: none`
     ([ERP formats](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/contracts/erp-formats/README.md)). In a fixed-width file, a value with a line break is
     refused: replace it with a space in the mapping (#741).
10. **If the settings of a flow hold `overrides`**, which rc.1 stored and did not use, try that flow in test
   after the upgrade, before its partner sends again: the worker now applies these rules (#711). Take out
   the lines that change the severity of `MISSING_ENVELOPE_SEGMENT` or `UNEXPECTED_SEGMENT`, which are
   refused now; the api does not start with such a document in `LIBREDI_OVERRIDES_DIR`.
11. **If you set variables of the translator** in `compose.override.yaml`, they now have a maximum, past
   which it does not start: `TRANSLATOR_POOL_SIZE` 64, `TRANSLATOR_TIMEOUT_MS` 25000, `TRANSLATOR_MEMORY_MB`
   2048, `TRANSLATOR_MAX_IN_FLIGHT` 1024, `TRANSLATOR_MAX_INPUT_BYTES` 64 MiB. Without them, the number of its
   workers follows the memory of its container too: 2 with the 768 MiB of `compose.yaml` (#750)
   ([translator](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/translator.md)).

**The upgrade**, with the new script. Do not run the `scripts/install.sh` of the installation: rc.1's
replaces itself while it runs, and stops halfway.

```bash
mkdir ~/rc2 && cd ~/rc2
release=https://github.com/imapanda/libredi/releases/download/v1.0.0-rc.2
curl -fsSLO "$release/install.sh" -O "$release/SHA256SUMS" -O "$release/SHA256SUMS.sigstore.json"
grep ' install.sh$' SHA256SUMS | sha256sum -c
sh install.sh --upgrade --version v1.0.0-rc.2 --dir ~/libredi \
  --backup-recipients /etc/libredi/backup-recipients.txt
```

- `--backup-recipients` names the file of the age public keys that your backups are encrypted to
  ([backup](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/backup.md)).
- It checks the signature of the files and of every image, and runs the images by their digests: the
  machine must reach `*.sigstore.dev` as well as `ghcr.io` ([signatures](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/install.md#signatures)).
- It first runs the checks of the new version on your data, and stops, with rc.1 still running, when
  one lists something: a partner without the identifier its files carry, or an identifier that two
  partners of an environment share (#641)
  ([checks](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/upgrades.md#checks-before-an-upgrade)).
- It adds the sealing keys to `.env`. **Keep a copy of `LIBREDI_SEAL_PRIVATE_KEYS` apart from the
  machine and its backups**: without it, the secrets you store cannot be opened. On a machine without
  `openssl`, `LIBREDI_SEAL_PUBLIC_KEY` stays empty: set it to what
  `docker compose run --rm --no-deps connectors seal-public-key` prints.
- If you run two deployments of the connectors on one database, one for each environment, upgrade both
  together: each now tells the other which jobs it takes, and that of rc.1 does not (#914).
- If it ends with "the stack did not start" and the log of the connectors names a stored secret, do
  step 1 above for that endpoint, then run the same command again: it goes on from there, without a
  second backup.
- The new connectors refuse a delivery that still waits under a name of step 4 (`INVALID_JOB`), and every
  alert mail of rc.1 has such a name. To lose none, stop the worker first, and wait until the query of
  [upgrades](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/upgrades.md#supported-upgrades) gives 0. The messages that a lost alert was about are in
  the console.

**After**, before the partners send again:

1. **Replace or remove every secret stored by rc.1**, until the list of
   [operations](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/operations.md#the-sealing-keys-of-the-secrets) is empty: with the old
   key and a copy of the database, they can still be read. Then remove `LIBREDI_MASTER_KEYS` from `.env`,
   and destroy its copies.
2. **Bring the SFTP gateway up to date**: its rules, users and keys live in its own database, which no
   upgrade touches. Open its administration ([install](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/install.md#first-partner-over-sftp), step 2), then, **in
   this order**:

   ```bash
   scripts/sftp-gateway.sh rules          # the new rules, with the password of the hook
   scripts/sftp-gateway.sh sweeper        # the account that sends again the files whose call failed
   ```

   Name that account in `connectors.json`: add to `sftpGateway`, or complete, `"sweep": { "url":
   "http://sftp-gateway:8080", "apiKey": { "file": "/etc/libredi/secrets/sftpgo-api-key" }, "account":
   "libredi-sweeper" }`, and restart the connectors. Then, for each partner and the ERP:

   ```bash
   scripts/sftp-gateway.sh user <name>    # its rights and folders; its keys stay
   ```

   It refuses a user that has no key: give it with `--key`. With `LIBREDI_SFTP_PASSWORD_LOGIN=true`, a user
   keeps its password until it is given one (#871). Then close the administration. Until all this is done,
   files come in as before, except one that a client uploads under a temporary name and renames, as WinSCP does: it waits
   in `in/` (#512). And a partner's next file of the same name still replaces one that waits (#805).
   The gateway also bans an address for 30 minutes after repeated refusals, and takes 20 connections from
   one address and 200 in all: tell a partner that opens more, or raise
   `LIBREDI_SFTP_CONNECTIONS_PER_ADDRESS`.
3. **Import the flow folders again**, if the order of the fields of an output matters to you: rc.1 lost
   the order written in a mapping, and its versions keep running as they did (#577)
   ([upgrades](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/upgrades.md#mapping-documents-as-written-migration-0033)).
4. **The alert settings** can now be saved in the console (#576). Until you save those of an environment,
   its entry in `config/alerts/alerts.json` still applies; once saved, they replace it.
   If Prometheus reads your installation, take the new rules of `infra/observability`; in dashboards of your
   own, the counters of the files of the connectors have a label `environment` more, and
   `libredi_message_oldest_in_progress_seconds` a label `state` (#823)
   ([monitoring](https://github.com/imapanda/libredi/blob/v1.0.0-rc.2/docs/monitoring.md)).
5. Run `scripts/check-go-live.sh`, and send a test file through a test flow.

### Known limitations

- **Receiving webhooks** is not wired yet: partners send files over SFTP, FTP or email.
- **The SFTP gateway's users** are made with `scripts/sftp-gateway.sh`, not from the console.
- **The private sealing keys** live in `.env`: lose `.env` and its copy, and the stored secrets have
  to be entered again.
- **Metrics**: `libredi_acknowledgements_overdue`, which an alert of rc.1 read, is gone. Nothing ever
  wrote it, so an alert of your own on it never fired.
- **One machine**: no high availability, no managed PostgreSQL or S3 archive in production yet.

### What changed since 1.0.0-rc.1

Two changes need a hand, above: **connectors**, a DKIM or DMARC pass is required for mail by default
(#489), and **sftp**, the gateway takes keys only (#487).

#### Features

* a permission matrix of every api operation and mcp tool, checked by tests (#442)
* **api:** take a mapping version as its yaml file, so that no node.js is needed on the install machine (#571)
* check the parties of a message against the flow's expected parties, when a flow lists them (#511)
* **cli:** compare the files of each day of the pilot with the provider's, and keep the reports (#476)
* **connectors:** one api endpoint per sftp user, so the gateway serves several partners and the erp (#569)
* **connectors:** set aside the files that keep failing, and wait when the intake asks (#516)
* **db:** count a partner's files on the database's clock, on an index of its own (#519)
* **examples:** an outbound invoice flow, and a page of the flows a first production starts from (#520)
* from a partner's specification to a flow in test through the MCP tools, end to end (M6) (#522)
* keep a partner's specification and samples in a test environment, for the caller's assistant (#513)
* keep the alert settings in the database, read by the worker's sweeps (#576)
* **ops:** a go-live checklist, and the install guide's first partner working as written (#524)
* **ops:** alertmanager, a dead man's switch and the in-app alerts' health in an optional monitoring overlay (#498)
* **ops:** an upgrade drill from the previous release, and the upgrade and rollback procedure (#449)
* **ops:** recover a lost machine from its backups, drilled and timed, and an operations routine (#504)
* record the mapping engine with each mapped message, and recheck the promoted and retired mappings before an upgrade (#515)
* seal the endpoint secrets to a public key the api cannot open with (#509)
* **sftp:** keys only, a defender and connection caps on the sftp gateway (#487)
* **web:** a first-run guide from the first partner to promotion (#523)
* **web:** the console in a real browser, the versions that processed a message, and what to do on a failed one (#636)
* **web:** why a message failed in the list, counts per partner and state, and an accessibility pass (#493)
* what waits for a person on the alerts page, and the audit log by who acted (#514)
* **mapping:** bound every step of a mapping run, and check and run drafts outside the api's process (#813)
* replicas share the turns of a partner's endpoint, one lease connection, and the load between them (#775)
* **translator:** limits that no document can evade, fair turns between flows, and a readiness that means it (#750)
* **x12:** read, check and write the envelope of an ANSI X12 file (#745)
* **worker:** the rules a partner changes in a directory apply to its real traffic (#836)
* **db:** an upgrade is applied whole or not at all, with the services stopped (#773)
* **db:** lint the migrations for what would hurt an installation with data (#770)
* **mapping:** errors that say what was read, what it gave and what to change (#835)
* **mapping:** receiving advices and order changes, each with its canonical document and its flows both ways (#740)
* **mcp:** a tool for every operation an assistant may use, and the api refuses its changes of production (#722)
* **ops:** an alert for each way a partner's files can stop, one message per incident, and none on a normal day (#823)
* **infra:** a limit to the connections open at once on the reverse proxy, in all and per client address (#958)
* **ops:** an installation runs only signed images, by digest, and what builds them is pinned (#763)
* **worker:** a record of each acknowledgement, both ways, and a person told when ours does not reach the partner (#753)

#### Bug fixes

* **api:** read a message's bytes only for a token that may see it, and keep mcp entries with the token (#642)
* **cli:** compare links as files, list what is not compared, and never read a grouped 1.500 as 1,500 (#545)
* **compose:** every container non-root, read-only and without capabilities, checked in CI (#532)
* **compose:** write sftp uploads atomically, so the sweeper never takes a cut file (#501)
* confirm before removing a sealed secret, close the endpoint form on a switch, and replay once per key (#597)
* **connectors:** a mail whose file the intake refuses for good goes to the error mailbox, and the poller goes on (#483)
* **connectors:** ask an sftp server for the pinned key's type, and retry a temporary imap login failure (#599)
* **connectors:** bound polls and deliveries against partner servers that misbehave (#526)
* **connectors:** one deployment per environment may share the delivery queue, and endpoints without environment are said (#574)
* **connectors:** open a stored secret only for an endpoint of the same environment in the api (#600)
* **connectors:** require a dkim or dmarc pass for mailbox intake by default (#489)
* **connectors:** the connection test uses only the secrets of its own endpoint (#497)
* **db:** each role does what its service does: send-only queues, no moves or numbers for the api (#563)
* **db:** keep mapping versions as written, and run them so in the worker (migration 0033) (#577)
* **db:** the api only reads the environments (#518)
* **db:** the api's role keeps only the rights its code uses (#803)
* deliver files under names partners' systems keep, with a bounded media type (#486)
* **edifact:** contrl positions as the acknowledgement counts them, one table of error codes, and padding after the last unz (#549)
* **mapping:** field order, impossible dates, padded numbers, frozen lookups and fixtures a message can give (#565)
* **mcp:** a 1 MiB sample reaches validate_sample, run_mapping's dry run checks the token, and the api's idempotent results are bounded in bytes (#566)
* **observability:** export the metrics that the alerts on messages, jobs and queues read (#474)
* refuse a sender identifier that more than one partner could own (#641)
* **sftp:** leave a client's temporary name to its rename, and record the file it renames into in/ (#512)
* size every service's postgresql connections, and give postgresql room for the replicas (#568)
* **web:** harden the console and the api's answers against partner content (#521)
* **web:** wait as long as the api for slow calls, and say why a token is not revoked (#598)
* **worker:** claim the interchanges of an inbound file, so that one received again is a duplicate (#570)
* **worker:** reject in the CONTRL the interchange of a file not taken, and read files message by message (#567)
* **worker:** retention keeps to a floor that only the database owner sets, and the api sets legal holds for a person (#564)
* **worker:** the alert sweep waits for a contrl only when asked, and alerts it cannot send no longer hide new incidents (#575)
* **api:** files sent as they are read, and places that are always given back (#729)
* **cli:** recheck decides on the mapping versions that flows run, and warns of the others (#728)
* **connectors:** a partner's file is recorded or kept, never replaced, and the sweeper has an account of its own (#805)
* **connectors:** limits on what a server answers and on the nesting of a mail (#749)
* **connectors:** read the sender's verdict in every header the mail server wrote (#756)
* **worker:** count the senders of a file in one query, and at most 50 distinct ones (#719)
* **worker:** a file that mixes acknowledgements and orders fails whole, and no CONTRL is applied in part (#792)
* **worker:** acknowledgements apply in any order, each interchange is answered once, and file names are unique (#798)
* **worker:** only the test environment marks what it sends as a test, and a file name no one can receive is refused first (#800)
* **erp-formats:** guard csv values after every separator, and refuse line breaks in fixed width (#741)
* **archive:** an acknowledged file survives a power cut, and a failing disk is never a missing file (#751)
* **connectors:** the SFTP gateway's intake under load and after an outage, and a bound to what it keeps on disk (#871)
* **db:** a revocation that is never undone, and mapping versions that never go back (#843)
* **connectors:** a backlog is left to the deployment that serves it, a file put back is taken, and a database restart costs no poll (#914)
* **edifact:** bound what one file can make the engine hold and compute (#814)
* **infra:** the proxy passes over a stopped replica, and leaves none out for requests its clients did not finish (#901)
* **worker:** retention goes on past a replayed message, and reads only what it removes (#827)

#### Performance

* **api:** lists of messages and of the audit log that stay fast on a year of traffic (#801)
* process a file of 10,000 messages in bounded jobs and memory, and read erp files in linear time (#817)
* **ops:** restore.sh links the archive objects into place in one pass, and the backup key pair is made without Compose (#525)
* read archived files into buffers of their size, and measure the stored flows and the translator alone (#561)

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
- **Set the master keys of the endpoints' secrets.** The passwords, keys and webhook secrets of the
  endpoints are now stored sealed (#475), under the master keys `LIBREDI_MASTER_KEYS` of `.env`:
  `scripts/init-env.sh`, which `install.sh` runs, adds one. Keep a copy of it apart from the
  backups: without it, the stored secrets cannot be opened
  ([operations](https://github.com/imapanda/libredi/blob/v1.0.0-rc.1/docs/operations.md#the-master-key-of-the-secrets)).

### Known limitations

- **The sender of a mail is checked only where you ask for it** (corrected on 1 January 2027: these
  notes first said that it is by default, which comes with the next release, #489). On each mailbox
  endpoint (`"kind": "imap"`), set `"requireAuthentication": "dmarc"` and `"authServId": "<the
  authserv-id your mail server writes at the start of its Authentication-Results headers>"`; the
  receiving server must add that header to every mail, and remove the incoming ones with its id.
- **Receiving webhooks** is not wired yet: partners send files over SFTP, FTP or email.
- **The SFTP gateway's users** are created through SFTPGo's REST API (the install guide has the
  commands), not from the console; files for a partner go to its own server, by mail or by webhook,
  not into its folder on the gateway.
- **The master keys of the endpoints' secrets** live in `.env`: lose `.env` and its copy, and the
  stored secrets have to be entered again.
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

