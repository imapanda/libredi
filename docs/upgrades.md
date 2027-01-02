# Upgrades and migrations

> Status: **policy proposed for review**, ahead of the first release. It sets the rules that
> releases and pull requests follow from now on; the procedure is written for the Compose stack,
> the only supported way to run Libredi today.

Libredi moves business messages, so an upgrade must not lose a message, process one twice, or
stop the flows longer than it takes to restart the services. This page says which upgrades are
supported, how to run one, and the rules a change must follow to keep them safe.

## Versions

- **One version for the whole of Libredi**, set by the release automation from the
  [Conventional Commits](https://www.conventionalcommits.org/) of the merged pull requests
  (`release-please-config.json`): the images of every service carry the same version.
- **Semantic versioning.** From 1.0, a major version is a breaking change (a contract, a
  configuration, a migration that needs a manual step), a minor version adds, a patch fixes.
  **Before 1.0**, a breaking change raises the minor version (`bump-minor-pre-major`), and the
  release notes say what to do.
- **Release notes** list every step an operator must take; a release that needs none says so.

## Supported upgrades

**Stop the services, migrate, start**: this is the one way to upgrade, for every version that adds a
migration. `install.sh --upgrade` and the steps below do it; the flows stop from the backup to the
start. Rolling upgrades, one service at a time, are not supported for 1.0.

| From | To | How |
| --- | --- | --- |
| Any version since 1.0.0-rc.1 | Any later one | Stop, back up, migrate, start: the migrations of every release in between run in order, in one transaction |
| A later version | An earlier one (rollback) | Not by running migrations backwards: restore the backup taken before the upgrade into a fresh database of the earlier version ([rolling back](#rolling-back)). A mapping that uses what the earlier version's engine lacks does not run there: since jsonata 2.3 (#409), template strings such as `«Order {BGM.e2}»` are an example |
| An upgrade whose migrations failed | The version before | Start it again: its database has not changed ([what the start does](#what-the-start-does)) |

A release can end a supported path only in a major version (or a minor one before 1.0), and its
notes say which version to upgrade through first.

### Why the services stop

The code of a release is tested on its own schema only. On 2027-01-01, the suites of 1.0.0-rc.1
that need PostgreSQL ran on the schema of `main` (migrations 0022 to 0034), to see what an old
service does there:

| Old service | On the new schema |
| --- | --- |
| api | An admin cannot set the secret of an endpoint: error 500 (0022 takes values of the new format only). The rest of its suites pass: intake, configuration, replay, audit log |
| connectors | Every transfer through an endpoint whose secret is stored fails: since 0022, their query gets the sealed value and its environment as one text, which does not open (the query alone was run, not the service) |
| worker | The retention sweep of production is refused, every hour, when its policy is under 6 years (0029). Nothing is removed meanwhile. The steps of a message, its outputs, numbers and schedules work |

Deliveries that fail for the length of an upgrade are not worth the minutes it would save on one
machine. So `migrate` guards the order: when migrations are missing, it refuses to start while the
api, the worker or the connectors are connected to the database. An api with nothing to do holds no
connection and is not seen, so stop all three yourself, as the steps below do. It also refuses a
database that a newer release has migrated, so that an older version is not started on it by
mistake (the `migrate` of 1.0.0-rc.1 only says so, and goes on).

**Migration 0022** (the endpoints' secrets sealed to a public key) is not expand-then-contract:
it recreates `connectors.endpoint_secret` with another shape and stores only values of the new
format (`lsec2`). An api or connectors image from before it fails on stored secrets once it has
run. So:

- **Upgrading across it** needs the api and the connectors stopped, as every upgrade, and both
  started together with the new version.
- **Going back** to a version before it restores the database from the backup taken before the
  upgrade (the row above); running the earlier images on the upgraded database does not work.
- **Its check of the stored values is `NOT VALID`**: values of the former format (`lsec1`) stay
  until they are stored again ([operations](operations.md#the-sealing-keys-of-the-secrets)).
  Never `VALIDATE` that constraint while any is left: it would fail.

**ERP files of more than 10,000 documents** (outbound flows) now fail with `TOO_MANY_DOCUMENTS`, as
partners' files of more than 10,000 messages already do. There was no limit before, and such a file
ended the time of its job. Have the ERP write them in several files.

**Version 2 of `message.map`**: the worker maps a file of many messages in several jobs, and those
after the first are of version 2, which workers from before it do not know: one that reads such a
job gives it up, and the message fails with `PROCESSING_STOPPED`. Only a file of more than about a
thousand messages is concerned, and only while replicas of both versions run. Replace every
replica of the worker together, or replay such a message once they all are.

**The `subject` of `transport.deliver`** (#472): the worker may put it in a delivery job, and
connectors from before it refuse a job with a field they do not know. The other way round, the
connectors since #486 refuse the file name that a worker from before gave its alert mails
(`[Libredi] Production: message ….txt`, with a colon): such a job fails as `INVALID_JOB`, and the
alert is lost. So neither order is safe while deliveries wait. Upgrade the worker and the
connectors together, as a normal upgrade does, with no alert left to deliver. `install.sh
--upgrade` stops both at once and does not wait: before you run it, stop the worker, leave the
connectors running, and wait until this gives 0. It counts the alert mails of the former version
that still wait, not the files.

```bash
docker compose stop worker
docker compose exec -T postgres psql -U libredi -d libredi -Atc "SELECT count(*) FROM pgmq.q_connectors_deliver WHERE message -> 'payload' ->> 'fileName' LIKE '[Libredi]%:%'"
```

When it does not reach 0, the mail server does not take them: upgrade all the same, and read on the
console the messages they are about. A letter in `connectors_deliver_dlq` that the connectors
refused for its name is an alert nobody received: the message it is about is on the console.

## Running an upgrade

Read the release notes of every version between yours and the new one first. Then follow the
path of your installation.

Since 1.0.0-rc.1, these changes ask something of an upgrade (and files set aside while the api
refused the connectors' token, before #648, have [a way back](sftp-gateway.md#files-left-in-in)):

- **Mailboxes** (#489): an `imap` endpoint takes mail only with a DMARC pass for the From domain
  (by default), or an aligned DKIM pass, that the receiving mail server wrote, and needs the
  `authServId` of that server. Give it to every mailbox in the connectors' configuration before
  you upgrade: one without it stays off after the start, with `endpoint disabled` and
  `SENDER_CHECK_NOT_CONFIGURED` in the connectors' log and the alert `LibrediEndpointDisabled`
  ([connectors](connectors.md#files-in)). Check too that the server removes the
  `Authentication-Results` headers that arrive from outside with its id, and writes a result of the
  chosen check on every mail (`dmarc=none` when there is nothing to check): the check relies on both.
  After the start, look at the first mails of each partner: `libredi_connector_mails_refused_total`
  counts the refused ones by reason, and the same page says what each reason asks for.
- **Two endpoints on one source** (#783): the connectors no longer start when two `imap` endpoints
  take the mail of the same sender in one mailbox, or two `sftp` or `ftp` endpoints the same files in
  one folder: such a configuration started before, and each file went to whichever looked first.
  Give each endpoint its own `allowedSenders`, or its own `pattern` or `dir`, before you upgrade. Look
  too for the pairs that the connectors cannot see, such as two patterns that fit one file
  ([connectors](connectors.md#files-in)).
- **Senders** (migrations 0019 and 0034, #641): the `senders` check
  ([`scripts/upgrade-checks/senders.sql`](../scripts/upgrade-checks/senders.sql)) lists what the
  worker of the new version would refuse, now including an identifier that one sender could
  carry for two partners of an environment. `check-upgrade.sh` runs it, on both paths below.
- **Connections to PostgreSQL**: the login of each service may open three quarters of them, 147
  with the 200 of `LIBREDI_POSTGRES_MAX_CONNECTIONS` by default: 12 worker replicas with their
  defaults. An installation that runs more raises the setting first
  ([operations](operations.md#connections)).
- **Two deployments of the connectors on one database** (#872), one per environment: each tells the
  others that it takes jobs, and they leave it its own, whatever the backlog. One of 1.0.0-rc.1 says
  nothing: upgrade both together, or the jobs of the other environment go on failing after
  `deliver.foreignWait`.
- **The lists at volume** (migration 0039): it builds nine indexes on the messages and the audit log
  while the services are stopped, about a minute for two million messages, and then `migrate` asks
  you to accept that time ([what the start does](#what-the-start-does)). It needs the
  extension `pg_trgm`, which the image of `infra/postgres` has; on a PostgreSQL of your own, the role
  that runs the migrations must be able to create it. A message that failed without a recorded error
  gets the code `UNKNOWN`. A search (`q`) finds the start of a message id, no longer any part of it.
- **ERP formats** (#741, #963): the `erp-formats` check
  ([`scripts/upgrade-checks/erp-formats.sql`](../scripts/upgrade-checks/erp-formats.sql)) lists the
  flows whose format the new version refuses, because it changed data without a word. Some files and
  documents that rc.1 took are now an error of their message, with the position: a file read as
  `iso-8859-1` with a byte 0x80 to 0x9F (it is in `windows-1252`, where 0x80 is the euro sign: say
  so in the format), a file with a NUL character, or over one of the
  [limits](../contracts/erp-formats/README.md#limits) (200,000 records, for instance), a fixed-width
  number with its sign among the zeros of its padding, a fixed-width value that holds a line break
  (a mapping replaces it with a space), and a fixed-width file that ends with a carriage return
  alone. A CSV value that holds `=`, `+`, `-` or `@` after a comma, a semicolon, a bar, a tab or a
  line break now gets an apostrophe there, as it did at its start, and with `formulaGuard: reject`
  its document is refused ([formulas in cells](../contracts/erp-formats/README.md#csv)). Save a
  description that uses a new key or a new encoding once every worker is upgraded: an old one
  refuses it.
- **Mappings** (#515): the promoted and retired mappings are checked against the new engine
  (step 2 of a git checkout).
- **Canonical documents** (#638): a message whose canonical document breaks its schema now fails
  with `CANONICAL_INVALID` instead of going on, for example an invoice without its VAT per rate, one
  whose totals are not those of its lines
  ([rules between fields](../contracts/canonical/README.md#rules-between-fields)), or a date the ERP
  writes `25/10/2030`. A mapping that gives such documents today stops working on them
  after the upgrade, and its fixtures may not show it. `libredi recheck` (step 2 of a git checkout)
  runs the last messages of the instance through their mappings again and lists those this version
  would refuse. Correct the mappings it names, promote them, and run it until it passes. There is
  no setting to keep the former behaviour. A flow whose mappings do not meet on one canonical
  document (each `flow.direction` and `flow.canonical` in its place, as `libredi flow import`
  requires) now fails its messages with `FLOW_NOT_CONFIGURED`; the recheck finds those too.
  In a rolling upgrade, upgrade the translator before the worker: the new worker takes no canonical
  document from a translator that does not check it, and tries again until it meets one that does.
- **Flows copied from `examples/flows`** (#692): the examples of 1.0.0-rc.1 dropped without a word what
  they do not read: a cancelled order was booked as a new one, a price for a hundred as the price of
  one, a discount on a supplier's invoice was lost. They now carry it or refuse the file. A copy of
  yours keeps its former behaviour: compare its mappings with the new ones, and take the checks you
  need.
- **File names** (#486, #654): a flow whose ERP files have a name that Windows refuses, or that
  ends with a space or a dot, runs no more: the `file-names` check lists them
  ([checks](#checks-before-an-upgrade)). Fix them in test and promote the flow.
- **Lenient validation** (#704) is refused by the api, but from a flow that has it already, and
  gone from the console: it never changed anything. What a partner may bend is said rule by rule,
  in the `overrides` of its flow, which the worker now applies (#711, [the partner's
  rules](../contracts/flow/README.md#the-partners-rules)).
- **Test interchanges in production** (#848): one that a partner marks as a test (UNB 0035) is no
  more processed there as a real order, and a CONTRL it marks so is no more applied to what
  production sent (#919). If a partner leaves the indicator on, set `acceptTests` in the settings
  of its flows, both ways, before you upgrade: the eleventh element of the UNB of its files is then
  `1` to `5`, or `T` (*Messages* in the console shows them)
  ([flow](../contracts/flow/README.md#in-the-database)).
- **Interchanges sent twice** (#847) are now recognised too when the identifier of the partner has
  no qualifier. Those received before the
  upgrade were not recorded, so a copy of one is still processed. A partner that starts its
  references again had its new orders processed until now: they become duplicates. Ask it for
  references of its own for each interchange, and for those orders again under new ones.
- **Replays** (migration 0049): the replay of a file that failed its checks now claims its
  interchanges. It ends as a `duplicate`, or fails with `INTERCHANGE_RECEIVED_ALREADY`, when the
  partner sent the same ones again meanwhile and they were processed. It processed them a second
  time before.
- **Partner overrides** (#711): the worker now applies those in the settings of a flow
  (`settings.overrides`), which nothing read in 1.0.0-rc.1. If a flow of yours has some, try it in
  test first. A document can no longer change the severity of `MISSING_ENVELOPE_SEGMENT` or
  `UNEXPECTED_SEGMENT`, which would hide a part of a file that no one reads: remove these lines. The
  api does not start with such a document in `LIBREDI_OVERRIDES_DIR`, and says which one.
- **Acknowledgements** (migration 0038, #753): a CONTRL of ours that cannot be delivered to its
  partner now alerts, under the setting of the failed messages. A webhook that receives your alerts
  gets a `kind` it may not know, `acknowledgement-not-delivered`: it should still show `summary` and
  `link` ([the event](../contracts/alerts/alert-event.schema.json)). The CONTRLs sent before the
  upgrade have no record: their history stays empty, and one that fails on the day of the upgrade
  alerts nobody. A file whose interchanges ask for more than 500 CONTRLs is now refused
  ([`TOO_MANY_INTERCHANGES`](validation-errors.md#too_many_interchanges)): warn a partner that
  sends such files.
- **What goes to partners** (#604, #608, migration 0036): the test environment marks every
  interchange and CONTRL as a test (UNB 0035) and names it `<reference>.test.edi`, and production
  marks none, whatever `envelope.test` says in a flow's settings. The api now answers 400 to a flow
  whose settings hold `envelope.test`, or a `fileNames` it does not know, which 1.0.0-rc.1 took:
  remove them from the documents and scripts you send. In production the names change only where two
  partners' files go to one endpoint (`<reference>-<message id>.edi`). Tell a partner whose system
  reads the names of your test files.
- **Files of partners** (#693, #769): a file that was accepted may be refused, with a CONTRL when
  it asks for one. Run the new version's [`libredi inspect`](../packages/cli/README.md) on a recent
  file of each partner before you upgrade. It is refused when:
  - a name of its envelope is too long (`VALUE_TOO_LONG`): a control reference of more than 14
    characters, an identifier of UNB or UNG of more than 35 or its qualifier of more than 4, a
    message type in UNH of more than 6, its version, release or agency of more than 3;
  - a segment of the envelope has a value that it has no place for (`UNEXPECTED_ELEMENT`,
    `UNEXPECTED_COMPONENT`, `REPETITION_NOT_ALLOWED`);
  - the fourth component of the first element of UNB names another encoding than the character set
    has, such as code page 850 (`UNSUPPORTED_CHARSET`);
  - it has messages both in groups and outside them (`GROUPS_AND_MESSAGES_MIXED`);
  - it has no interchange, or no UNB after its UNA string (`NO_INTERCHANGE`,
    `MISSING_ENVELOPE_SEGMENT`);
  - it starts with a UTF-8 byte order mark and says that it is in ISO 8859 (`WRONG_ENCODING`).

  A warning is new too, and worth a look: `SUSPECT_ENCODING` names the partners whose accents reach
  the ERP garbled.
- **Endpoints and partners that are turned off** (#469): until now an endpoint with `enabled: false`
  and a partner with `active: false` still let files in. From this version on, the api takes none
  ([operations](operations.md#what-is-turned-off-takes-no-file)): the files wait at their source
  until they are turned on again, and a file sent under the name of one that waits replaces it.
  Before you upgrade, list those that received a message in the last 90 days, and turn on again
  those you still use: a partner in the console, an endpoint with
  `PATCH /api/environments/<env>/endpoints/<id>` and `{"enabled": true}`:

  ```bash
  docker compose exec -T postgres psql -U libredi -d libredi -c "
    SELECT e.key AS environment, 'endpoint' AS what, n.id, n.name, max(m.received_at) AS last_file
      FROM api.endpoints n JOIN api.environments e ON e.id = n.environment_id
      JOIN api.messages m ON m.endpoint_id = n.id AND m.environment_id = n.environment_id
      WHERE NOT n.enabled AND m.received_at > now() - interval '90 days' AND m.replay_of IS NULL
      GROUP BY e.key, n.id, n.name
    UNION ALL
    SELECT e.key, 'partner', p.id, p.name, max(m.received_at)
      FROM api.partners p JOIN api.environments e ON e.id = p.environment_id
      JOIN api.messages m ON m.partner_id = p.id AND m.environment_id = p.environment_id
      WHERE NOT p.active AND m.direction = 'inbound' AND m.received_at > now() - interval '90 days'
        AND m.replay_of IS NULL
      GROUP BY e.key, p.id, p.name
    ORDER BY 1, 2, 4;"
  ```

- **Settings of the endpoints** (#469): more names hold a secret, and are refused with a value when
  an endpoint is saved (`bearer`, `auth`, `hmac`, `pw`, `apikeys`, `privateKeyPem`, an address with
  a password). What was saved before keeps working, and only administrators read it. This query
  lists what to look at, by the name of the setting, and it may list one that holds no secret. Put
  each secret in a [stored secret](connectors.md#stored-secrets), name it by reference, and change
  the secret itself if others may have read it:

  ```bash
  docker compose exec -T postgres psql -U libredi -d libredi -c "
    SELECT e.key AS environment, n.id, n.name, x.setting
      FROM api.endpoints n JOIN api.environments e ON e.id = n.environment_id
      CROSS JOIN LATERAL (
        SELECT s->>'key' AS setting
          FROM jsonb_path_query(n.settings, '$.** ? (@.type() == \"object\").keyvalue()') s
          WHERE s->>'key' ~* '((password|secret|token|credential|api[ _-]?key)s?|pass(wd|phrase)?|pwd?|key|auth(orization)?|bearer|hmac)[ _-]?(pem|base64|hex|value|text)?$'
            AND NOT s->>'key' ~* '(public|host)[ _-]?key$'
            AND jsonb_typeof(s->'value') NOT IN ('null', 'boolean')
            AND NOT (jsonb_typeof(s->'value') = 'object' AND s->'value' ?| ARRAY['stored', 'env', 'file'])
        UNION
        SELECT 'an address with a password' FROM jsonb_path_query(n.settings, '$.**') v
          WHERE jsonb_typeof(v) = 'string'
            AND v #>> '{}' ~* '^ *(https?:/*[^/@]+@|[a-z][a-z0-9+.-]*:/*[^/@:]*:[^/@]+@)'
      ) x
      ORDER BY 1, 2, 4;"
  ```

- **The console that alerts link to** (#634): saving the alert settings refuses a `consoleUrl` over
  `http://`, except on the machine itself (`http://localhost:8080`). Settings saved before, and those
  of the worker's file, keep alerting, and the worker says at start what to correct.
- **Promotions through the api** (#687): a program that promotes flows sends the report it read,
  `{"reviewed": "<digest of the check>"}` ([contract](../contracts/openapi/api.yaml), `promoteFlow`);
  without it the answer is 400. The console of the same version does it.
- **Replays through the api** (#665, #686): a program that replays a message whose file was delivered,
  by it or by another replay, says so with `"deliverAgain": true`, and in a replay of several with the
  list of those messages (`"deliverAgain": ["<id>", …]`). Without it the answer is 409
  (`WOULD_DELIVER_AGAIN`), for that message alone in a replay of several. The console asks.

The [upgrade drill](#the-upgrade-drill) runs the senders check and fixes what it lists; it has no
mailbox and does not run the recheck of the mappings.

### The networks and the SFTP gateway's web admin

Also since 1.0.0-rc.1, two changes of `compose.yaml` may ask something of an installation:

- **Networks** (#612): the networks of `compose.yaml` are new ones, with new names, which
  `docker compose up` creates while it replaces the containers. Look at your `compose.override.yaml`
  before the upgrade:
  - one that names `edge`, `db` or `work` stops every `docker compose` command, since they are gone:
    `app` is where the proxies, the api, the MCP server and the console meet, `data` where
    PostgreSQL is, `translate` the translator's;
  - one that publishes a port of the api, the MCP server or the console, or sends them to a host
    outside, must give them a network that can, and so must a service of your own that was on `edge`
    to reach the Internet (a tunnel, for example): [networks](operations.md#networks) has the
    examples.

  The old networks (`libredi_edge`, `libredi_db`, `libredi_work`) stay, with nothing on them:
  `docker network rm` removes them once the new version runs.
- **SFTPGo's web admin is off** (#611). In 1.0.0-rc.1, the port that the install guide publishes for
  the REST API served it too. The API stays ([the administrator](sftp-gateway.md#the-administrator));
  check that every administrator of the gateway is yours.

### An installation made by install.sh

An installation of `scripts/install.sh` is the files of a release (no `.git`) and runs its signed,
published images ([install](install.md)). `install.sh --upgrade` moves it to another version:

```bash
sh install.sh --upgrade --version v<version> --dir ~/libredi \
  --backup-recipients /etc/libredi/backup-recipients.txt --backup-sign-key /etc/libredi/backup-signing.key
```

In this order, and the old version runs until the fifth:

1. It gets the files of the new version, checks them, and runs the [checks before an
   upgrade](#checks-before-an-upgrade) of that version on the running stack. When one lists
   something, it stops, and no file of the installation has changed: fix it, then run the same
   command again. When all that is listed is past and cannot be fixed (a test file received from
   no partner stays in the list for 90 days), `--accept-checks` goes on all the same. It does not
   recheck the mappings: do it first, from a checkout of the new version (step 2 of a git
   checkout).
2. It puts the files in place, keeping `.env`, `config/`, `data/` and `compose.override.yaml`, and
   stops when Docker Compose refuses the result (an override that names what the new version no longer
   has).
3. It pulls the new images and asks them how long their migrations would hold the large tables: over
   the limit, it stops (`LIBREDI_MIGRATE_MAX_WAIT_SECONDS` in `.env` raises it).
4. It asks the new connectors whether they would start with your configuration
   ([`check-config`](connectors.md#checking-a-configuration)): a value that the old version took
   and the new one refuses, a secret that is not there. They call no partner. When they say
   something, it stops: fix it in the configuration, then run the same command again
   (`--accept-connectors` goes on all the same: partners' files then wait until it is fixed). The
   folder has the files of the new version by then, and the old one runs: no `docker compose up`
   until the command has passed. To give the upgrade up, run the same command towards the version
   that runs, with `--allow-downgrade`.
5. It stops the services that take files, backs up and checks the backup, and starts the new version,
   whose `migrate` runs first ([the steps, in install](install.md#upgrades)).

Then check: `docker compose ps`, `docker compose logs migrate`, the health routes, and a test
message through a test flow.

### A git checkout

A clone that builds its images (`--build`, development, or the [upgrade drill](#the-upgrade-drill))
upgrades by hand. The old version keeps running while the new one is fetched and built; the flows
stop from the backup to the start, so that the backup is the last state of the old version. From
the folder of the stack:

1. **Get the new version**: `git fetch --tags && git checkout v<version>`, then
   `scripts/init-env.sh`, which adds to `.env` the settings the new version needs and never
   changes one that is set (until it has run, `docker compose` refuses to start).
2. **Check the data and the mappings against the new version**, with the stack of the current
   version still running: `scripts/check-upgrade.sh`. It runs the [checks before an upgrade](#checks-before-an-upgrade)
   of the new version on the database, reading only, and lists what that version would refuse.
   Fix what it lists, run it again until it says there is nothing to fix, then go on. It exits
   with 1 while something is listed. It reaches the database through `docker compose`, so run it
   with the same `COMPOSE_PROJECT_NAME` as the running stack, if you set one.
   Then check the promoted mappings against the new engine, with an API token of the running
   instance that is allowed in every environment: `LIBREDI_API_TOKEN=<token> pnpm --filter
   @libredi/cli libredi recheck --api <url of its api>`. A promoted version is frozen but the
   engine that runs it is not: the version of `jsonata` is in the release notes, and each mapped
   message records the engine of the worker's release (`engine` in the `detail` of its move to
   `mapped`, in `api.transitions`). Every version that an enabled flow runs must pass: one that
   fails would map its messages differently after the upgrade. Fix it in test, promote the flow with
   the new version, and run the check again. The versions that no flow runs any more are listed
   apart, as warnings: only the replay of an old message runs them. The command then runs the last
   messages of each environment (50 in each state; `--messages` changes it) through what their flow
   runs now, up to their canonical document, and lists those this version would refuse, and what it
   could not check. A release that changes the engine is best upgraded all at once, not one service
   at a time.
3. **Build its images**: `docker compose build`. Nothing restarts yet. Then ask the new connectors
   whether they would start with your configuration: `docker compose run --rm --no-deps connectors
   check-config`.
4. **Stop the services that take files, then back up** with the scripts of the new version, which
   run age from its image; PostgreSQL keeps running for the backup. Nothing is received from here
   to the start, so nothing is lost if you roll back ([backup](backup.md)):

   ```bash
   docker compose stop api worker connectors sftp-gateway
   scripts/backup.sh --recipients /etc/libredi/backup-recipients.txt \
     --sign-key /etc/libredi/backup-signing.key \
     --out /backups/libredi-before-v<version> --archive ./data/archive
   ```

   Keep `.env` aside too. Where the private key is, `scripts/verify-backup.sh` proves the backup
   restores. Do not delete it before the new version has run for a while.
5. **Start**: `docker compose up --wait`.
6. **Check**: `docker compose ps`, `docker compose logs migrate`, the health routes, and a test
   message through a test flow.

### What the start does

The one-shot `migrate` service runs first: under an advisory lock, it applies the missing
migrations in order, all in one transaction, then sets the login roles; the services start once it
has succeeded, and take the jobs that waited in the queues
([contracts between services](#contracts-between-services)).

**When a migration fails**, none of them is applied: the database is at the migration it was at
before, `migrate` exits with an error that says so (`docker compose logs migrate`), and the services
do not start. Then either:

- fix the cause and start again. An error about a lock means that another session uses a table:
  `migrate` has already tried five times, so find that session (`pg_stat_activity`) and end it;
- or start the version you came from again. Its database has not changed, so no restore is needed.

Trust the error over this page: it says "Nothing was changed" only when that is so. After the
migrations, `migrate` sets the environments and the login roles; if that fails, it says that the
migrations are applied, and the earlier version cannot go on with that database: run it again.

**When it would take long**: an index or a check on a table that grows with the traffic reads it
whole, and nothing can write to that table until the end of the upgrade. `migrate` estimates that
time from the one its author measured and from the rows of your database. Over 60 seconds, it
refuses to start, and says the time and what to set to accept it, in `.env` or for one start:

```bash
LIBREDI_MIGRATE_MAX_WAIT_SECONDS=300 docker compose up --wait
```

From a git checkout, you can know it before you stop anything, once the images of the new version are
built (step 3) and while the old version runs. It only reads, and exits with 1 over the limit:

```bash
docker compose run --rm --no-deps migrate node dist/migrate.js --plan
```

`install.sh --upgrade` asks it of the new version before it stops anything, and goes no further over
the limit: set the variable in `.env`, then run the same command again.

| Migration | Holds | Measured |
| --- | --- | --- |
| 0027 | `api.messages`, for its index `messages_partner_recorded` | 1.35 s on 2,081,612 rows, in memory for the most part: longer on a cold disk |
| 0039 | `api.messages`, for five indexes and a check | 38 s on 2,081,612 rows |
| 0039 | `api.audit_log`, for four indexes | 26 s on 2,494,853 rows |
| 0041 | `api.messages`, for a column, a check and two indexes | 1.2 s on 473,210 rows |

The other migrations since 1.0.0-rc.1 read no large table whole (the tests of `@libredi/db` check
it). Their own durations, which add to the time a table stays locked, are in the output of
`migrate`.

Once the services have started, `scripts/diagnose.sh` says whether the new version runs as it should:
its images and its migrations in place, each service's role logging in, every endpoint answering
([diagnose an installation](operations.md#diagnose-an-installation)).

## Rolling back

Migrations never run backwards: going back to the earlier version is a restore of the backup taken
before the upgrade, with the scripts of the newer version, then the files and images of the earlier
one. The restore goes into an empty database and sets the upgraded one aside
([backup](backup.md#restore)): nothing of the newer version stays in it, and nothing is deleted. The
private key of the backups must be there for the time of the restore, unless the backup is not
encrypted.

**1. Restore the backup**, in the folder of the stack, with the newer version's files still there:

```bash
docker compose stop api worker connectors sftp-gateway
scripts/restore.sh backups/before-v<newer>-<time> --signer ~/backup-signing.key.pub \
  --identity /dev/shm/libredi-backup.key --no-config --keep-numbering --yes
```

`--keep-numbering` goes on from the numbers used since the upgrade: without it, the next interchanges
would repeat references that partners have seen, and be dropped as duplicates. `--no-config` leaves
the configuration folder as it is; leave it out to take back the one of before the upgrade too. Do
not start the services yet: the newer version would migrate the restored database forward again.

**2. Start the earlier version.** An installation of `install.sh`, with the `install.sh` of the
newer version:

```bash
sh install.sh --upgrade --allow-downgrade --version v<earlier> --dir ~/libredi \
  --backup-recipients /etc/libredi/backup-recipients.txt --backup-sign-key /etc/libredi/backup-signing.key
```

It refuses while the database has a migration that the earlier version does not know: the restore
of step 1 comes first. It puts the files of the earlier version in place, pulls its images, backs up
the restored database, and starts it. When a step fails, the services stay stopped.

A git checkout:

```bash
git checkout v<earlier version>
docker compose build
docker compose up --wait
```

- **What is lost**: the messages received and the changes made since the upgrade, until you take them
  back by hand. They can be read in the database set aside, and their files stay in the archive (a
  restore never removes an object). **Ask again only for what the newer version did not finish**: a
  message that it delivered would be delivered twice, an order twice in the ERP, an invoice to the
  partner under a new reference, and the restored database cannot know. These are to be sent again,
  by the partner or from the ERP (give the name that `restore.sh` printed, and the time of the
  backup):

  ```bash
  docker compose exec postgres psql -U libredi -d libredi_before_<time> -c "SELECT m.received_at, e.key AS environment, p.name AS partner, m.direction, m.file_name, m.state FROM api.messages m JOIN api.environments e ON e.id = m.environment_id LEFT JOIN api.partners p ON p.id = m.partner_id WHERE m.received_at > '<time of the backup>' AND m.state NOT IN ('delivered', 'acknowledged', 'duplicate') ORDER BY 1"
  ```

  Partners, endpoints and tokens made since the upgrade are to be made again; the script names the
  counters of partners that the backup does not have.
- **What runs again**: the jobs that waited when the backup was made. The upgrade stops the services
  before its backup, so few do; a message delivered since, from a job of the backup, is delivered
  again.
- **The archive keeps the id of the database set aside**, when the backup is of a version before
  migration 0055. After the next upgrade, retention would take the two for two installations on one
  archive, say so at each sweep and remove no file ([retention](operations.md#retention)). Before
  that upgrade, make the archive forget it: `rm -r data/archive/databases`. `restore.sh` does it
  when it is given `--archive`.
- **To which versions**: back to 1.0.0-rc.1 and later.
- The SFTP gateway's host keys and folders are in volumes of their own, kept; its database is
  restored with the rest.
- **Once the earlier version has run for a while**, drop the databases set aside, with the commands
  that `restore.sh` printed.

## The upgrade drill

[`scripts/upgrade-drill.sh`](../scripts/upgrade-drill.sh) runs the procedure above for real, with
fictitious data:

1. It installs the earlier version (`UPGRADE_FROM`; by default the latest release tag, or the
   commit `6175c0b` until there is one) in a worktree, and runs that version's own end-to-end
   test, which leaves its stack up with the messages of an order and a despatch.
2. Its worker stops and the partner uploads one more order: its job waits in the queue.
3. It runs the [checks before an upgrade](#checks-before-an-upgrade) of the checkout on the old
   data, fixes what they list as an operator would (the partner's GLN), and runs them again: they
   must pass.
4. It builds the images of the checkout, and checks that its `migrate` refuses to start, and changes
   nothing, while the old services run. Then it stops the services that take files, backs up
   (encrypted and signed), and starts the checkout on the same volumes and archive, without its
   worker.
5. It checks that every migration of the checkout is applied, and that the messages,
   transitions, audit log, archive objects and numbering of before are unchanged, row for row.
6. It imports the flow folders of before through the api (`libredi flow import`), then starts the
   worker, and checks that every archive file of before is there, byte for byte; that the SFTP
   gateway kept its three host keys (RSA, ECDSA and Ed25519, each asked for until it answers, so
   that a dropped connection is not read as a changed key, and compared by type and key, not by
   the server's banner, which names its version); that the order that waited is delivered by the
   new worker; and that the queues end empty, with no dead letter more than before.

The way back is tried by `scripts/test-install.sh --upgrade-from v<earlier>`, on a fresh machine with
the published images: it installs the earlier release, upgrades it, refuses to go back without a
restore, then [rolls back](#rolling-back) as above and looks for what came before and after.

The drill takes about 20 minutes (two versions are built). CI runs it every week and on every pull
request that adds a migration ([CI](ci-cd.md#upgrade-drill)).

## Checks before an upgrade

`scripts/upgrade-checks/` holds one query per check, read by `scripts/check-upgrade.sh`. A
release whose new rules would refuse data an earlier version accepted adds one, and its notes
say to run the script.

| Check | From | Lists | Fix |
| --- | --- | --- | --- |
| `senders` | Migrations 0019 and 0034 | Each partner of an environment that files may come from (an active partner with an enabled endpoint or flow, or inbound files in the last 90 days) but has no identifiers; each sender (UNB) of the last 90 days that is none of the identifiers of the partner it came from; inbound files of the last 90 days that came from no partner. From 0019, the worker refuses such files ([`SENDER_NOT_PARTNER`](validation-errors.md#sender_not_partner)). From 0034, each identifier that one sender could carry for two partners of an environment, as a row for each: the worker refuses that sender, whichever of the two the file came from ([`SENDER_AMBIGUOUS`](validation-errors.md#sender_ambiguous)). | Add to the partner the identifier, with its qualifier, that its interchanges give as sender ([console](console.md), Partners page). Files from no partner were posted to the api without `partnerId` (post them with it), or came through an endpoint without a partner (give the endpoint its partner). Give each of two partners that share a value its own qualifier, or remove the identifier from the one that does not send it. A replay of a file older than 90 days is checked like a new file: if you replay old files, check their senders too. |
| `erp-formats` | The version after 1.0.0-rc.1 | Each flow whose ERP format is refused when it is loaded, which fails its messages with `FLOW_NOT_CONFIGURED`: a fixed-width column of numbers whose `pad` is not a space or `0`, and a CSV format whose `quote` is `=`, `+`, `-` or `@` while its `formulaGuard` is on. | Correct the format of the flow: `pad: "0"` or no `pad`, another `quote` or `formulaGuard: none`, and check the file that the ERP receives. |
| `shared-sources` | The api of this version (#679) | Each endpoint of the ERP (without a partner) that several enabled outbound flows take the files of. An ERP file does not say which flow it is for: the first flow runs them all, whatever partner they are for. The api refuses a second one (`SOURCE_TAKEN`), and leaves those that are there: this check is an advice, and the upgrade goes on. | After the upgrade, disable the flows that never ran: in production, `PATCH /api/environments/production/flows/<id>` with `{"enabled": false}`. Before it, production refuses that (409): disable the flow in test, and promote it. Never stop the flow that runs while another enabled one waits for the same files: they would all go to the partner of that one, and the new version refuses it (`SOURCE_TAKEN`). Then give each flow you need an endpoint of its own in test, and promote it. Look for the files that went to the wrong partner meanwhile: in *Messages*, those of the flow that runs. |
| `partner-endpoints` | The api of this version (#781) | Each enabled flow that takes its files from an endpoint of another partner, delivers to one, or sends its CONTRLs to one: that partner reads them. The api refuses to create, enable or promote such a flow, and leaves those that run: this check is an advice, and the upgrade goes on. | If the endpoint is that of the flow's own partner, set it right (`PATCH /api/environments/<env>/endpoints/<id>` with `{"partnerId": "<id>"}`, until a file came through it). If several partners share it, as behind one provider, create an endpoint without a partner for it. Otherwise give the flow an endpoint of its partner. Do it in test and in production, then promote the flow. |
| `file-names` | The delivery contract (#486) | Each inbound flow whose ERP files have a name the new version delivers nowhere: a character Windows refuses (a colon), a control or an invisible one, a space or a dot at an end, a name Windows reserves, or more than 200 bytes with the id of the message, which the worker puts before the extension. Version 1.0.0-rc.1 took any name; the worker now refuses the messages of such a flow before it accepts them (`FLOW_NOT_CONFIGURED`, with the rule the name breaks). | Change the `name` of the file in the flow's ERP format, or its `outputName`, in test, and promote the flow. |
| `partner-files` | The test mark and the names of what goes to partners (#604, #608) | Each enabled flow of production with `envelope.test` in its settings, whose interchanges leave marked as tests and would be real ones; and each with `fileNames: per-message`, for its interchanges or its CONTRLs (`acknowledgements.fileNames`), which 1.0.0-rc.1 ignored and which now adds the id of the message to their names. It does not list the partners that share an endpoint, whose names change too. | Change the flow in test, then promote it: production takes its settings from there, with everything else you changed in it. A flow still on trial: disable it, until the partner is ready for real orders; otherwise remove `envelope.test`. A flow with `fileNames`: remove it, and set it again after the upgrade, when the partner expects such names. |

## Rules for changes

What a pull request must do so that the upgrades above stay safe. A reviewer checks them.

### Database migrations

The migrations are plain SQL files applied in order by the runner of `@libredi/db` (#237): one
transaction for all those that are missing, an advisory lock so that only one replica applies them,
the SHA-256 of each applied file recorded.

- **Never change a migration once merged**; fix forward with a new file. The runner refuses an
  applied file whose content changed.
- **Say what it takes away.** The services are stopped during an upgrade, so a migration may drop,
  rename or narrow something that the previous release uses, if the code of the same release no
  longer does. The linter asks for the reason. Where a rolling upgrade must be kept (none is
  today), it goes over two releases: the first adds the new thing and stops using the old one, the
  next takes the old one away.
- **Never** end the transaction of the upgrade (`COMMIT`), or change something outside the database:
  a failed upgrade could not undo it.
- **No long lock on a busy table, without saying how long.** Add a column with a constant default
  (instant since PostgreSQL 11), not one that rewrites the table; add a constraint `NOT VALID`,
  then `VALIDATE` it in a later migration. An index on a table that grows with the traffic is
  built in the migration's transaction, while every write of the table waits: the upgrade stops the
  services that take files first, and the migration says how long the index takes on 2 million
  messages. (`CREATE INDEX CONCURRENTLY` cannot run in a transaction, and the runner has no other
  way to apply a file.)
- **No long wait for a lock.** Everything that uses a table waits behind a migration that waits for
  its strong lock. The runner gives each migration 5 seconds per lock (`lock_timeout`); one that
  times out has changed nothing and can be run again. A migration may set its own limit, which the
  linter keeps to 10 seconds.
- **No large backfill in a migration.** Copying or recomputing data for millions of rows is a job
  of the worker, in batches, after the migration has added what it fills.
- **States and codes are data.** A new state of the message lifecycle, or a new environment, is a
  row in a table, not an `ALTER TYPE`, so that it is added like the rest.
- **Linted.** The tests of `@libredi/db` read every migration with PostgreSQL's own parser and
  refuse what breaks these rules, with what to do instead
  ([the linter](../packages/db/README.md#the-linter)). A statement that is safe all the same says
  why above it, for the reviewer: `-- lint: allow <rule>: <reason>`.
- **Tested from an empty database and from the previous release.** The tests of `@libredi/db`
  apply every migration to an empty database; the [upgrade drill](#the-upgrade-drill) upgrades
  the previous release, with its data, to the pull request, in CI on every pull request that adds
  a migration.

### Contracts between services

The queues keep the jobs of the version before during an upgrade, and partners and ERPs do not
upgrade with Libredi, so every contract is read by the version before and after it ([contracts](../contracts/README.md)):

- **Jobs** carry a `version` per job type. A release that changes a payload in a breaking way adds
  a version; consumers handle the new and the previous one before producers send the new one,
  that is one release earlier.
- **REST**: within a version of the API, only additions (optional properties, new routes); readers
  ignore properties they do not know. A breaking change is a new version of the route.
- **Canonical documents, mappings, ERP formats, registries and overrides** carry a schema or
  format version. A new version lives next to the old one (`contracts/canonical/v2/` next to
  `v1/`), and nothing is converted behind a mapping's back: moving a partner to a new version is a
  new mapping version that passes its fixtures.

### Configuration

- A new environment variable has a safe default, or the service refuses to start and says which
  variable is missing; it is added to `.env.example`.
- A removed or renamed setting is still read, with a warning, for one minor version.

### Flows from files to the database (#452)

Until v1.0.0-rc.1, the worker read flow folders (`LIBREDI_FLOWS_DIR`, `config/flows`, with
`LIBREDI_FLOW_FOLDERS` naming each flow's folder). It now runs the flows the api stores, and
ignores those variables with a warning at start. Before upgrading, import each folder into its
test environment, with its endpoints, then promote it, as [partner onboarding](partner-onboarding.md)
says:

```bash
LIBREDI_API_TOKEN=$ADMIN_TOKEN pnpm --filter @libredi/cli libredi flow import \
  "$PWD/config/flows/orders-to-csv/flow.yaml" --api http://127.0.0.1:8080/api \
  --partner 'Sample Retail' --destination erp-orders
```

The `endpoint` of a folder's `deliver.yaml` is `--destination`, and its
`acknowledgements.endpoint` is `--acknowledgements`. Then remove the two variables from `.env` and
the `flows` folder of the configuration.

### Room for the workers in PostgreSQL (#776)

A worker replica now stops at its start, with `PostgreSQL has no room for this replica`, when its
connections (12 by default) would leave fewer than 30 to the other services; it only warned before.
An installation that runs more workers than that, and worked because the api had not needed all its
connections yet, sees the last replicas start again in a loop. Before the upgrade, count them with
the table of [Scaling](scaling.md#the-connections-of-postgresql): with the default
`LIBREDI_POSTGRES_MAX_CONNECTIONS` (200) up to 13 workers fit, and with 100, 5. Raise it in `.env`,
or run fewer.

The connectors poll 32 partners' servers and mailboxes at once at most, per replica; before, all
those due were polled together. `polling.concurrency` in `connectors.json` changes it.

### Numbers read from EDIFACT (#534)

From this version, a value of a data element of type `n` comes to a mapping in the form of a
canonical decimal: `012` as `12`, `02.50` as `2.50`, `24.` as `24`, `.5` as `0.5`. A line number
sent as `0001` therefore reads `1`. A mapping that compared such a value with its zeros
(`LIN.e1 = "0001"`) no longer matches: compare the number (`$number(LIN.e1) = 1`), run its
fixtures with `libredi test`, and make a new version before the upgrade reaches production.

### Mapping documents as written (migration 0033)

From migration 0033, the api keeps each mapping version as written, and the worker, the promotion
gate and the console read it so: the order of the fields of a mapping is the order of its output
(#533). The versions stored before it lost their order, as PostgreSQL's jsonb keeps the keys of an
object its own way (shortest first), and they keep running in that order. Their files, imported
again with `libredi flow import`, give each mapping a new version in the order written, to promote
as any other.

Upgrade the api before using `libredi flow import` of this version against it: an api of an
earlier version gives the versions in jsonb's order, so the command, which compares them as
written, makes a new version at every import until then. The `sha256` of a version stays that of
its document with the keys sorted: two versions whose fields only moved have the same one.

### The command line and plain http (#828)

`libredi flow import` and `libredi recheck` send their token over https, or over http to this
machine only (`localhost`, `127.0.0.1`, `::1`). A job that calls an api of another machine over
http stops with a message that says so: put https in front of that api, or, on a network that is
yours from end to end, add `--allow-http`. In the scripts, `scripts/new-admin-token.sh` refuses an
argument, and a shell where `LIBREDI_ADMIN_TOKEN` is set, which would win over the one it writes.

`scripts/backup.sh` refuses two things that it took before, each of which made backups that were not
worth their name. Look at its line in cron before the upgrade, or the backups stop there, and cron
mails why:

- an `--out` inside what it backs up (`objects/` of the archive, or the configuration folder): each
  backup held all those before it;
- a `--sign-key` with a passphrase, which nobody is there to give at night.

### The check of a backup (#746)

`scripts/verify-backup.sh` now fails on a backup that does not have the objects its database refers
to. When your archive is kept another way (an S3 bucket), add `--no-archive` to its line in cron, or
it mails you every week. Add `--max-age 8` to it in any case ([schedule](backup.md#schedule)): a
check that finds the same old backup every week then fails.

### Tokens made for an AI assistant (migration 0047)

The tokens of before keep what they may do: none is an assistant's. Replace the one an assistant uses
by a token made for it ([remote MCP server](mcp-remote.md#connect)), then revoke the old one. An api
of an earlier version does not know the difference, and gives such a token all that its role allows:
make the first once every replica of the api is upgraded, and revoke them before an earlier api is
started on this database, which [rolling back](#rolling-back) never does.

### AS2 endpoints (migration 0053)

An endpoint of kind `as2` could be created before there was a gateway, and did nothing. Now:

- **The migration stops when two of them in use have the same two identifiers** (`as2From`,
  `as2To`), either way round, in one environment or in two: a message says nothing else of whom it
  is for. `scripts/check-upgrade.sh` names them before you start: disable all but one of each, or
  give them other identifiers. A migration that stopped has changed nothing, and is run again with
  the upgrade. It also stops when it cannot have the lock of `api.endpoints` or `api.output_files`
  within 5 seconds.
- **The api checks their settings** when they are written. One from before with settings the gateway
  cannot use stays as it is and stays out of the gateway's configuration, and the alert
  `LibrediAs2EndpointNotReady` says so once [AS2 is on](as2-gateway.md).
- **Switch AS2 on after the upgrade, not during it**: a worker of the earlier version refuses the
  result of a delivery that holds a receipt. Without AS2, nothing changes and the order of the
  services does not matter.

### PostgreSQL itself

A new major version of PostgreSQL in `infra/postgres` cannot read the data folder of the previous
one. Such a release says so in its notes, and the upgrade is a backup with the old version, then a
restore into the new one (`scripts/backup.sh`, a fresh volume, `scripts/restore.sh`). A minor
version of PostgreSQL changes nothing on disk.

## Not yet

Upgrades of several machines (Kubernetes) come with the hosting work of milestone 10, and a
rollback drill (back to the previous release, from its backup) with the next release. Published,
signed images and releases exist (#429, #471): `install.sh` installs and upgrades from them.
