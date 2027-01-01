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

| From | To | How |
| --- | --- | --- |
| Any patch of a minor version | Any later patch of it | Rolling: one service at a time, no downtime |
| The last patch of a minor version | The next minor version | Rolling, if the release notes do not say otherwise |
| An older minor version | A later one, skipping some | Stop the services, upgrade, start: the migrations of every skipped release run in order. No rolling upgrade across more than one minor version |
| A later version | An earlier one (rollback) | Not by running migrations backwards: restore the backup taken before the upgrade, with the earlier version ([`scripts/restore.sh`](backup.md#restore)). A mapping that uses what the earlier version's engine lacks does not run there: since jsonata 2.3 (#409), template strings such as `«Order {BGM.e2}»` are an example |

A release can end a supported path only in a major version (or a minor one before 1.0), and its
notes say which version to upgrade through first.

**Migration 0022** (the endpoints' secrets sealed to a public key) is not expand-then-contract:
it recreates `connectors.endpoint_secret` with another shape and stores only values of the new
format (`lsec2`). An api or connectors image from before it fails on stored secrets once it has
run. So:

- **Upgrading across it** is not rolling: stop the api and the connectors, run the upgrade, and
  start both together with the new version.
- **Going back** to a version before it restores the database from the backup taken before the
  upgrade (the row above); running the earlier images on the upgraded database does not work.
- **Its check of the stored values is `NOT VALID`**: values of the former format (`lsec1`) stay
  until they are stored again ([operations](operations.md#the-sealing-keys-of-the-secrets)).
  Never `VALIDATE` that constraint while any is left: it would fail.

**The `subject` of `transport.deliver`** (#472): the worker may put it in a delivery job, and
connectors from before it refuse a job with a field they do not know. Upgrade the connectors
before the worker, or both together, as a normal upgrade does.

## Running an upgrade

1. **Read the release notes** of every version between yours and the new one.
2. **Back up**: `scripts/backup.sh` (database, roles and archive, encrypted,
   [backup](backup.md)), check it with `scripts/verify-backup.sh`, and keep `.env` aside. Do not
   delete the backup before the new version has run for a while.
3. **Upgrade the code**: `git fetch --tags && git checkout v<version>` (the images will come from
   the registry once releases publish them).
4. **Check the promoted and retired mappings against the new engine**, from the new version's checkout,
   with an API token of the running instance: `LIBREDI_API_TOKEN=<token> pnpm --filter
   @libredi/cli libredi recheck --api <url of its api>`. A promoted version is frozen but the
   engine that runs it is not: the version of `jsonata` is in the release notes, and each mapped
   message records the engine of the worker's release (`engine` in the `detail` of its move to
   `mapped`, in `api.transitions`). Every version must pass: one that fails would map its
   messages differently after the upgrade; fix it in test and promote it again first. A release
   that changes the engine is best upgraded all at once, not one service at a time.
5. **Check the data against the new version**, with the stack of the current version still
   running: `scripts/check-upgrade.sh`. It runs the [checks before an upgrade](#checks-before-an-upgrade)
   of the new version on the database, reading only, and lists what that version would refuse.
   Fix what it lists, run it again until it says there is nothing to fix, then go on. It exits
   with 1 while something is listed. It reaches the database through `docker compose`, so run it
   with the same `COMPOSE_PROJECT_NAME` as the running stack, if you set one.
6. **Start**: `docker compose up --build --wait`. The migrations run before the services take
   work ([database migrations](#database-migrations)); `--wait` returns once every service is
   healthy.
7. **Check**: `docker compose ps`, the health routes, and a test message through a test flow.

If a step fails, stop the services, restore the backup, and start the earlier version again. A
failed migration leaves nothing behind: each runs in one transaction.

## Checks before an upgrade

`scripts/upgrade-checks/` holds one query per check, read by `scripts/check-upgrade.sh`. A
release whose new rules would refuse data an earlier version accepted adds one, and its notes
say to run the script.

| Check | From | Lists | Fix |
| --- | --- | --- | --- |
| `senders` | Migrations 0019 and 0034 | Each partner of an environment that files may come from (an active partner with an enabled endpoint or flow, or inbound files in the last 90 days) but has no identifiers; each sender (UNB) of the last 90 days that is none of the identifiers of the partner it came from; inbound files of the last 90 days that came from no partner. From 0019, the worker refuses such files ([`SENDER_NOT_PARTNER`](validation-errors.md#sender_not_partner)). From 0034, each identifier that one sender could carry for two partners of an environment, as a row for each: the worker refuses that sender, whichever of the two the file came from ([`SENDER_AMBIGUOUS`](validation-errors.md#sender_ambiguous)). | Add to the partner the identifier, with its qualifier, that its interchanges give as sender ([console](console.md), Partners page). Files from no partner were posted to the api without `partnerId` (post them with it), or came through an endpoint without a partner (give the endpoint its partner). Give each of two partners that share a value its own qualifier, or remove the identifier from the one that does not send it. A replay of a file older than 90 days is checked like a new file: if you replay old files, check their senders too. |

## Rules for changes

What a pull request must do so that the upgrades above stay safe. A reviewer checks them.

### Database migrations

The migrations are plain SQL files applied in order by the runner of `@libredi/db`, in review in
pull request 237: one transaction per file, an advisory lock so that only one replica applies
them, the SHA-256 of each applied file recorded.

- **Never change a migration once merged**; fix forward with a new file. The runner refuses an
  applied file whose content changed.
- **Expand, then contract.** A rolling upgrade runs the new code and the old one side by side on
  the new schema, so a release only adds (tables, nullable columns, columns with a default,
  functions, values in data tables). Removing or renaming goes over two releases: the first stops
  using the old thing and writes both if needed, the next removes it.
- **No long lock on a busy table.** Add a column with a constant default (instant since
  PostgreSQL 11), not one that rewrites the table; create an index with `CREATE INDEX
  CONCURRENTLY`, in a file of its own outside a transaction; add a constraint `NOT VALID`, then
  `VALIDATE` it in a later step. Set `lock_timeout` in a migration that takes a strong lock.
- **No large backfill in a migration.** Copying or recomputing data for millions of rows is a job
  of the worker, in batches, after the migration has added what it fills.
- **States and codes are data.** A new state of the message lifecycle, or a new environment, is a
  row in a table, not an `ALTER TYPE`, so that it is added like the rest.
- **Tested from an empty database and from the previous release.** The tests of `@libredi/db`
  apply every migration to an empty database; an upgrade test from the database of the previous
  release is to add with the first release.

### Contracts between services

During a rolling upgrade, two versions of a service talk to each other, so every contract is read
by the version before and after it ([contracts](../contracts/README.md)):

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
as any other. An api of the earlier version, still running during a rolling upgrade, stores its
new versions, and the drafts it changes, in jsonb's order: import them again once the upgrade is
over. The migration waits 5 seconds at most for the lock of `api.mapping_versions`, which the
workers read at every step: if it times out, it has changed nothing, and the upgrade can be run
again.

Upgrade the api before using `libredi flow import` of this version against it: an api of an
earlier version gives the versions in jsonb's order, so the command, which compares them as
written, makes a new version at every import until then. The `sha256` of a version stays that of
its document with the keys sorted: two versions whose fields only moved have the same one.

### PostgreSQL itself

A new major version of PostgreSQL in `infra/postgres` cannot read the data folder of the previous
one. Such a release says so in its notes, and the upgrade is a backup with the old version, then a
restore into the new one (`scripts/backup.sh`, a fresh volume, `scripts/restore.sh`). A minor
version of PostgreSQL changes nothing on disk.

## Not yet

Published images and signed releases, an upgrade test in CI from the previous release, and
upgrades of several machines (Kubernetes) come with the release and hosting work of milestones 7
and 10.
