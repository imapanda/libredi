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
| A later version | An earlier one (rollback) | Not by running migrations backwards: restore the backup taken before the upgrade into a fresh database of the earlier version ([rolling back](#rolling-back)) |

A release can end a supported path only in a major version (or a minor one before 1.0), and its
notes say which version to upgrade through first.

## Running an upgrade

The old version keeps running while the new one is fetched and built; the flows stop from the
backup to the start, so that the backup is the last state of the old version. From the folder of
the stack:

1. **Read the release notes** of every version between yours and the new one.
2. **Get the new version**: `git fetch --tags && git checkout v<version>`, then
   `scripts/init-env.sh`, which adds to `.env` the settings the new version needs and never
   changes one that is set (until it has run, `docker compose` refuses to start).
3. **Build its images**: `docker compose build` (they will come from the registry once releases
   publish them). Nothing restarts yet.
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
5. **Start**: `docker compose up --wait`. The one-shot `migrate` service runs first: it applies the
   missing migrations in order, each in one transaction, under an advisory lock, then sets the
   login roles; the services start once it has succeeded, and take the jobs that waited in the
   queues ([contracts between services](#contracts-between-services)). `--wait` returns once every
   service is healthy.
6. **Check**: `docker compose ps`, `docker compose logs migrate`, the health routes, and a test
   message through a test flow.

A failed migration leaves nothing behind: its transaction is rolled back, `migrate` exits with an
error that `docker compose logs migrate` shows, and the services do not start. Fix the cause and
start again, or roll back.

## Rolling back

Migrations never run backwards: going back to the earlier version is a restore of the backup taken
before the upgrade, into a **fresh** database of the earlier version. Restoring over the upgraded
database would remove only what the backup holds: a table that a newer migration added would stay,
and the next upgrade would fail on it.

First prove that the backup restores (`scripts/verify-backup.sh`, where the private key is): the
next steps remove the database volume, which holds the SFTP gateway's database too.

```bash
docker compose down                          # keeps the volumes
git checkout v<earlier version>
docker compose build
docker volume ls | grep postgres-data         # <project>_postgres-data, libredi_ by default
docker volume rm libredi_postgres-data        # the database only: the backup holds it
docker compose up --detach --wait postgres    # an empty database, and nothing that takes files
docker compose run --rm migrate               # the schema and roles of the earlier version
scripts/restore.sh /backups/libredi-before-v<version> --signer ~/backup-signing.key.pub \
  --identity ~/libredi-backup.key --archive ./data/archive --yes
docker compose up --wait
```

- **What is lost**: the messages received and the changes made since the upgrade. Their files stay
  in the archive (a restore never removes an object), but the database no longer knows them: ask
  the partners to send them again, or take them again from the ERP.
- **To which versions**: back to a version whose PostgreSQL image has age, that is one with these
  scripts (1.0.0-rc.1 and later).
- The SFTP gateway's host keys and folders are in volumes of their own, kept; its database is
  restored with the rest.

## The upgrade drill

[`scripts/upgrade-drill.sh`](../scripts/upgrade-drill.sh) runs the procedure above for real, with
fictitious data:

1. It installs the earlier version (`UPGRADE_FROM`; by default the latest release tag, or the
   commit `6175c0b` until there is one) in a worktree, and runs that version's own end-to-end
   test, which leaves its stack up with the messages of an order and a despatch.
2. Its worker stops and the partner uploads one more order: its job waits in the queue.
3. It builds the images of the checkout, backs up the running stack (encrypted and signed), and
   starts the checkout on the same volumes and archive.
4. It checks that every migration of the checkout is applied; that the messages, transitions,
   audit log, archive objects and numbering of before are unchanged, row for row; that every
   archive file of before is there, byte for byte; that the SFTP gateway kept its host key; that
   the order that waited is delivered by the new worker; and that the queues end empty.

It takes about 20 minutes (two versions are built). CI runs it every week and on every pull
request that adds a migration ([CI](ci-cd.md#upgrade-drill)).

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
  apply every migration to an empty database; the [upgrade drill](#the-upgrade-drill) upgrades
  the previous release, with its data, to the pull request, in CI on every pull request that adds
  a migration.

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

### PostgreSQL itself

A new major version of PostgreSQL in `infra/postgres` cannot read the data folder of the previous
one. Such a release says so in its notes, and the upgrade is a backup with the old version, then a
restore into the new one (`scripts/backup.sh`, a fresh volume, `scripts/restore.sh`). A minor
version of PostgreSQL changes nothing on disk.

## Not yet

Published images and signed releases, and upgrades of several machines (Kubernetes), come with
the release and hosting work of milestones 7 and 10; a rollback drill (back to the previous
release, from its backup) with the next release.
