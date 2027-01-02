# Backup and restore

How to back up, check and restore what Libredi keeps on one machine: the PostgreSQL database of
the [Compose stack](install.md#the-stack-with-docker-compose) with its roles, the state of the SFTP
gateway, the configuration folder that the worker and the connectors run on, and the folder of the
archive (`@libredi/archive`). Four scripts do it. The acceptance test
of the stack (`scripts/smoke-compose.sh`) runs an encrypted backup, its check and a restore in CI,
and the [restore drill](#the-restore-drill) loses and restores a whole stack every night.

| Script | Does |
| --- | --- |
| `scripts/backup.sh` | Backs up, encrypted to your public keys |
| `scripts/verify-backup.sh` | Restores a backup into a throwaway database and checks it |
| `scripts/restore.sh` | Restores a backup into the stack |
| `scripts/check-storage.sh` | Says when the database, the archive or the backups fill up |

## The keys

Backups are encrypted with [age](https://age-encryption.org) to **public keys**: the machine that
backs up holds no secret that opens its backups. Only the holder of a private key can read them.
age runs from the PostgreSQL image of the stack (`infra/postgres`), in a container with no network:
there is nothing to install, and the version is the one CI tests.

Make a key pair once, **on another machine than the server** (your laptop, the backup host), in a
clone of Libredi (no `.env` is needed: the image is built alone, not by Compose):

```bash
docker build --quiet --tag libredi-postgres infra/postgres
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$PWD:/keys" \
  --entrypoint age-keygen libredi-postgres -o /keys/libredi-backup.key
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$PWD:/keys:ro" \
  --entrypoint age-keygen libredi-postgres -y /keys/libredi-backup.key >libredi-backup.pub
```

Without a clone, the published image of your release does the same: replace `libredi-postgres`
with `ghcr.io/imapanda/libredi-postgres:<version>` (the `LIBREDI_VERSION` of the server's `.env`).

- **`libredi-backup.pub`** (`age1...`) goes to the server, for example in
  `/etc/libredi/backup-recipients.txt`. Several lines are several keys, any of which opens the
  backup: two people, or a key in a safe beside the one in use.
- **`libredi-backup.key`** never goes to the server. Keep it in a password manager and on paper in a
  safe: **without it, no backup can be restored.** Give it to `verify-backup.sh` and
  `restore.sh` only when they run.
- **Rotation**: `scripts/rotate.sh backup-key --recipients <file> --add <new public key file>`, which
  tries the key before the night does; then a backup, checked with the new private key; then
  `--remove <old public key> --backups <folder>` ([rotations](security-operations.md#rotations)). Old
  backups still open with the old private key: keep it as long as you keep them.
- **Post-quantum keys**: since age 1.4 (the image of PostgreSQL from January 2027), `age-keygen`
  makes post-quantum keys (`age1pq1...`, a longer line), and `age` warns each time it encrypts to
  a key made before (`age1...` without `pq`), as `backup.sh` then does: a backup that such a key
  protects could be opened in the future by a quantum computer. Make a new key pair as above and
  rotate to it. Backups made with the old key still open with the old private key
  ([age and post-quantum cryptography](https://age-encryption.org/pq-warning)).

age proves who can **read** a backup, not who **wrote** it: anyone with the public key can make a
file it decrypts. A restore runs the SQL of the backup as the superuser, so a backup that someone
replaced where it is kept could take over the database. The server therefore **signs** the
checksums of each backup with an SSH key of its own, and restoring checks that signature. Make that
key once, on the server, as the user that runs the backups:

```bash
ssh-keygen -t ed25519 -N '' -C libredi-backup -f /etc/libredi/backup-signing.key
```

Copy `backup-signing.key.pub` to where you restore and check backups, beside the age private key.
The signing key stays on the server: someone who controls the server can sign, but then they hold
the database already. Keeping the backup target writable by the server only (an append-only
bucket, object lock) is a second layer.

## Back up

Run the scripts from the folder of the stack, as the user that owns the archive (`LIBREDI_UID` of
`.env`, which the services run as), so that they read and write its objects; the archive is
`LIBREDI_ARCHIVE_PATH` (`./data/archive` by default).

```bash
scripts/backup.sh --recipients /etc/libredi/backup-recipients.txt \
  --sign-key /etc/libredi/backup-signing.key \
  --out /backups/libredi-2030-10-15 --archive ./data/archive
```

The stack must be running. The script writes a new folder (by default
`libredi-backup-<date>` in the current folder), readable by its owner only; it refuses one that
exists, and removes what it wrote if it fails half-way:

| File | Content |
| --- | --- |
| `database.dump.age` | `pg_dump` of the database, in its custom format (compressed, restored object by object), with the owner of each object |
| `roles.sql.age` | The roles of the database (the groups of the services and their login roles, with their password verifiers, not the superuser of `.env`), which `pg_dump` leaves out: a backup restores into a new PostgreSQL. Saved: login, inherit, connection limit, password and memberships; other attributes (`CREATEDB`, `VALID UNTIL`), which Libredi's roles do not use, are not, nor is `ALTER ROLE ... SET`, which `migrate` sets again at the next start |
| `sftpgo.dump.age`, `sftpgo-keys.tar.age`, `sftpgo-folders.tar.age` | The SFTP gateway, when the stack has one (profile `sftp`): its database (the partners' users, their keys, the upload rule); its host keys, which partners pin (a server restored with new host keys would be refused by every partner); and the folders of its files, without the files, because SFTPGo refuses a partner whose home folder is missing |
| `config.tar.age` | The configuration folder (`LIBREDI_CONFIG_PATH`, `./config` by default, or `--config`): `connectors.json` with every endpoint and the SFTP gateway's users, the registries and the alert settings that the worker reads (the flows are in the database, #452). Without `secrets/` and `alertmanager/`, which hold passwords and keys (below), unless `--config-secrets`. `--no-config` leaves the folder out |
| `archive.tar.age` | The objects of the archive, when `--archive` is given. Each object is named by the SHA-256 of its bytes: the script checks every one first and refuses to back up a damaged archive |
| `backup.txt` | When, the version of PostgreSQL, the latest migration, the number of objects, the public keys it is encrypted to, and the fingerprint of the key that signed it |
| `SHA256SUMS` | The checksums of the files above as written, so a backup is checked without its key |
| `SHA256SUMS.sig` | The signature of the checksums, with `--sign-key` |

`--plaintext` writes `database.dump`, `roles.sql`, `config.tar` and `archive-objects/` unencrypted
instead, for a test or a target that is encrypted by other means; the scripts accept both. Mind
that `roles.sql` then holds the password verifiers of the login roles in the clear.

- **Consistency.** `pg_dump` takes a consistent snapshot of the database while it runs. The archive
  is copied after it: an object archived in between is in the copy without a record yet, which is
  harmless (objects are never changed or reused). An object needed by the database is not
  missing, as files are archived before their records are written, as the
  [architecture](architecture.md#reliability-model) requires, unless the retention removes it while
  a long backup runs: `verify-backup.sh` tells of it, and a [restore](#restore) asks.
- **`.env`** holds the database password and the private sealing keys of the secrets. It is not
  in the backup: keep a copy of it apart, as safely as the private key. So are, by default, **`secrets/`
  and `alertmanager/` of the configuration folder**: the passwords and private keys that the
  endpoints name by file, and those of Alertmanager's receivers. Keep them with `.env`, or add
  `--config-secrets` to put them in the encrypted backup (never in a `--plaintext` one), if the
  holders of the backup key may also hold the partners' credentials
  ([what to keep off the machine](disaster-recovery.md#what-to-keep-off-the-machine)).
- **Who runs it.** The configuration folder belongs to `LIBREDI_UID`, and its files may be
  readable by that user only: run the backup as that user, or as root, or it stops and says which
  file it could not read. Keep every password and key in `secrets/` (or `alertmanager/`): only those
  two folders are left out, a credential written in a flow file is not. When `LIBREDI_CONFIG_PATH`
  names a folder that does not exist, the backup stops rather than leave it out.
- **Linux.** The scripts use GNU tools (`stat -c`, `date -d`, `find`), as on the Linux machine the
  stack runs on.
- **S3 archives** are not copied by the script: use the versioning or replication of the bucket, and
  tell `verify-backup.sh` so with `--no-archive`.
- **Off the machine.** Copy the folder to another machine or a bucket (it is encrypted, so any
  storage will do) and keep several generations, for example 7 daily and 4 weekly.

**A gateway that was tried, then given up**: when its volumes are gone and its database is not, every
backup is made and says what it lacks, and `verify-backup.sh` refuses it as long as that database has
partners' accounts. Drop it, if you do not run the gateway any more:

```bash
docker compose exec postgres dropdb --username=libredi sftpgo
```

### At volume

The database of 332,000 messages, 1.7 GB with its indexes, measured with the limits of
`compose.yaml` ([how](performance.md#the-database-at-a-year-of-production-2027-01-01)): the dump
is 274 MB and takes 26 seconds; its restore takes 183 seconds, and 77 (one run each) when
PostgreSQL has 256 MB instead of 64 to build indexes (`maintenance_work_mem`). A year of 2.2
million messages is 9 GB, and nothing there was measured: count on times at least in proportion.

- **The dump reads the tables whole, in one transaction.** The services go on meanwhile, but
  PostgreSQL cannot forget the jobs done since it began, and each worker that takes a job reads past
  them: back up at a quiet hour.
- **The restore is one transaction too**, and more than half of it builds the indexes and checks the
  foreign keys.

## Verify

```bash
scripts/verify-backup.sh /backups/libredi-2030-10-15 --signer ~/backup-signing.key.pub \
  --identity ~/libredi-backup.key --max-age 8
```

A backup that was never restored is a hope. `verify-backup.sh` restores one into a throwaway
PostgreSQL of the same image, with no network, removed at the end, and checks:

1. the signature, with `--signer` (without it, it says that where the backup comes from is not
   checked); the checksums of the files, and that the folder holds no file they do not list; then
   that age decrypts each of them (a cut file fails);
2. the roles, then the database, restored in one transaction that stops at the first error;
3. that every archive object has the hash it is named by, that none of those `backup.txt` counts was
   lost on the way, and that every object the database refers to (`api.archive_objects`) is in the
   backup. A backup made without `--archive` fails here, unless `--no-archive` says that the archive
   is kept another way; the last line then says that it was not checked;
4. that the configuration folder unpacks to files and folders only; it says how many flow folders
   it has, whether `connectors.json` is there, and whether its secrets are.

It prints what the backup holds (latest migration, messages by state, archive objects, jobs in the
queues, the configuration) and exits 1 on any failure. It does not touch the stack, which need not
run: run it where the private key is, such as the machine the backups are copied to. `--max-age`
refuses a backup made more than that many days ago: a check of every week would otherwise find the
same one for ever once the copies stop arriving. Without it, one older than 8 days is said.

It first copies the files of the backup, but the archive, to a folder that only you can write in, and
checks and restores that copy: nobody can change a file between the two. That folder is in `$TMPDIR`
(`/var/tmp` by default), and needs their size: set it to a larger disk for a large database. With
`--metrics`, it writes the time of the last good check, and when that backup was made, for the
alerts below. A run killed before
its end leaves its container: `docker rm -f $(docker ps -aq --filter label=org.libredi.verify-backup)`.

## Restore

```bash
docker compose stop api worker connectors sftp-gateway
scripts/restore.sh /backups/libredi-2030-10-15 --signer ~/backup-signing.key.pub \
  --identity ~/libredi-backup.key --archive ./data/archive --keep-numbering --yes
docker compose up --wait
```

**Say what becomes of the numbering.** The backup takes the counters of interchanges and messages
(UNB 0020, UNH 0062) back to when it was made. What partners were sent since would be numbered
again, and a partner takes a reference used twice for a duplicate and drops the new one. So the
script asks for one of these, and applies it before any service numbers again:

| Option | When |
| --- | --- |
| `--keep-numbering` | The database in use is the one that numbered what was sent since: data deleted by mistake, a [rollback](upgrades.md#rolling-back). Each counter goes on from there. Refused when that database is behind the backup: it is another one, of a new machine for example |
| `--advance-numbering <n>` | That database is lost or damaged: each counter moves `n` past the backup's, more than any partner was sent since ([disaster recovery](disaster-recovery.md#on-the-new-machine), step 4) |
| `--no-advance` | Nothing was sent to a partner since the backup |

The jobs that waited in the queues when the backup was made are back too, and run again at the
start: a message that was delivered since is delivered again, under a new reference. Tell the
partners and the ERP of the period, or look at the messages in flight before you start the worker.

1. **Everything is checked first**, on a copy of the files that only you can write, which is what
   is restored then (in `$TMPDIR`, `/var/tmp` by default: it needs their size): the signature
   (`--signer`; `--unsigned` restores an unsigned backup, such as one older than signatures,
   knowingly), the checksums, and that the folder holds no file they do not list (the signature
   covers that list: a file added beside it is refused, not restored), then every file is
   decrypted once, and every object of the archive is unpacked beside the archive, by the `tar` of
   a container that sees nothing else, and checked: only folders and objects at their place, each
   with the hash it is named by. The wrong key, or a damaged or forged backup, is refused before
   anything changes. (A dump of Libredi's database that was cut or damaged already when the backup
   was made passes the checksums: it is refused here or at step 4, which then changes no data.)
   - **Every object the database of the backup refers to** must be in the backup, or intact in the
     folder of `--archive` already. Otherwise the restore is refused and names the missing ones:
     their messages could be neither read, sent again nor replayed. Put them back from another
     backup, or give `--allow-missing-objects` to restore the rest without them (the way too for
     files that the retention removed while the backup ran). `verify-backup.sh` tells of them
     first. Without `--archive`, the script says that nothing checks them.
2. **Without `--yes`**, the script stops there and says what it would do.
3. **The roles** that are missing are created; a role that exists is not changed.
4. **The database is replaced** by the one of the backup. It is restored into an empty database
   beside the one in use, with its owners, then takes its place, with the SFTP gateway's, in one
   transaction: until then nothing is changed, whatever fails (the roles that were missing stay
   created), and nothing of the one in use is mixed with the backup's. No service may be connected
   meanwhile; the script says which is. The gateway's host keys then replace those of its volume,
   and its folders are made again. Its volumes must exist (start the gateway once on a new machine)
   and not be in use.

   **What was in use is set aside**, not deleted: `libredi_before_<time>` (and
   `sftpgo_before_<time>`), on the same server. What came in since the backup can be read there
   (`docker compose exec postgres psql -U libredi -d libredi_before_<time>`). It takes its room on
   the disk until you drop it, with the command that the script prints. Backups leave it out.

   When a later step fails (the gateway's volumes, the configuration, the archive), fix the cause
   and run the same command again, with the same numbering option: it goes on after the databases,
   which are in place, and names the ones set aside again.
5. **The configuration folder** gets back the files of the backup, with their modes, which
   replace those of the folder; the others (the `secrets/` you put back, a flow added since) are
   left. Restored as root, the files it wrote are given to the owner of the folder, `LIBREDI_UID`,
   whom the services run as; the folder keeps its own owner and mode. What it held before is kept
   beside it, in `config.before-restore-<date>.tar` (mode 600: it holds the secrets too; remove it
   once the restore is checked). The script says which secret files `connectors.json` names that
   are not in `secrets/`: put them back, or the connectors do not start. A folder that holds
   symbolic links is refused, as are `/` and the folder of Libredi. `--config` names another
   folder, `--no-config` leaves it as it is. Run as root, the age key (`--identity`) must be
   readable by root: the container that decrypts has no capability to read another user's file.
6. **The archive gets back the objects it lacks**, and the ones whose bytes no longer match their
   name. The objects it has are checked in one pass; the others are hard-linked into place from a
   staging folder beside the archive, in one pass too: a link appears whole, so no service reads
   half an object, and 20,000 objects take seconds rather than minutes. A damaged one is linked
   under a temporary name and renamed over it; where `objects/` is a file system of its own, which
   a link cannot cross, each is copied under a temporary name and renamed. The others are left
   alone: an object never changes. If one cannot be written, the script says so and fails: run it
   again once the cause is fixed.

**What the backup brings back that you had taken away.** A token revoked since the backup, an SFTP user
you disabled or whose key you changed, a secret of an endpoint stored again: the restored databases
hold them as they were that day, and they give access again. At its end, the script compares with the
databases it set aside and names each of them, with what to do. On a new machine there is nothing to
compare with: it lists all that gives access, and you look for what you had revoked since the date of
the backup. Do it before the services start; for a token:

```bash
docker compose exec postgres psql --username=libredi --dbname=libredi \
  --command="UPDATE api.tokens SET revoked_at = now() WHERE id = '<id>'"
```

After a restore, once the stack has started, run `scripts/diagnose.sh`
([diagnose an installation](operations.md#diagnose-an-installation)): among others, it checks that the
SFTP gateway presents the host keys that partners pin, and that every endpoint has its secrets back.

Once the stack runs again, `scripts/check-archive.sh` says whether every file the database refers to
is in the archive, whatever the backup held ([the check of the
archive](operations.md#the-check-of-the-archive)).

To restore on a new machine, follow [disaster recovery](disaster-recovery.md#on-the-new-machine),
timed by its drill: put the kept `.env`, the `secrets/` (and `alertmanager/`) of the configuration
folder and the installation's own files in an empty folder; `scripts/install.sh` installs there and
starts PostgreSQL only, with the other containers created for their volumes; restore with
`--advance-numbering`, then `docker compose up --wait`. Not the whole stack before the restore:
its connectors would take partners' files into a database that the restore replaces.

### When the disk has no room for both

The restored databases are written beside those in use. The script stops before it changes anything
when the disk has less room than it needs: an estimate, from the size of those in use and of the dumps
(three times them, since they are compressed), and 1 GiB for the journal. `--skip-room-check` goes on
all the same. Grow the volume, or drop a database set aside by an
earlier restore. Failing that, once `verify-backup.sh` has shown that the backup restores, give up the
database in use, for good, and restore into a new one:

```bash
docker compose down                           # keeps the volumes
docker volume ls | grep postgres-data         # <project>_postgres-data, libredi_ by default
docker volume rm libredi_postgres-data        # the database, and the SFTP gateway's: the backup holds both
docker compose up --detach --wait postgres    # an empty database, and nothing that takes files
```

Then `restore.sh` as above, with `--advance-numbering <n>`: the counters went with the database.

Backups made before the roles were saved (no `roles.sql`) restore on a cluster that has the roles
already, such as the one they came from. Backups made before the configuration folder was saved
(no `config.tar`) leave it as it is: put it back by hand.

## Schedule

From the crontab of the user that runs the stack, with the folder of the stack as working
directory. cron mails what a job prints (set `MAILTO`), and every script is quiet unless something
is wrong or done:

```cron
MAILTO=ops@example.org
# Every night: back up, remove the old ones, then copy off the machine with your usual tool.
15 2 * * * cd /srv/libredi && scripts/backup.sh --recipients /etc/libredi/backup-recipients.txt --sign-key /etc/libredi/backup-signing.key --out /backups/libredi-$(date +\%F) --archive ./data/archive --metrics /var/lib/node_exporter/textfile >/dev/null; scripts/prune-backups.sh --backups /backups --yes >/dev/null
# Every 10 minutes: how full the volumes are.
*/10 * * * * cd /srv/libredi && scripts/check-storage.sh --archive ./data/archive --backups /backups --metrics /var/lib/node_exporter/textfile
```

And, every week, **on the machine that holds the private key** (with a clone of Libredi for the
scripts and the image), check the latest copy:

```cron
30 6 * * 1 cd /srv/libredi && scripts/verify-backup.sh "$(ls -d /backups/libredi-* | tail -n 1)" --signer /etc/libredi/backup-signing.key.pub --identity /root/libredi-backup.key --max-age 8 --metrics /var/lib/node_exporter/textfile >/dev/null
```

Its `--metrics` folder must be one that Prometheus scrapes: run node_exporter there too and add
that machine to the targets of the job `libredi-host`, or `LibrediBackupNotVerified` never
clears.

**Old backups.** Each one holds the whole archive, so a folder that nothing empties fills its disk,
and there is no backup the night after. `scripts/prune-backups.sh` removes those of more than 30 days
(`--keep-days`), and never the ones you would need:

- nothing goes unless the newest is at most 2 days old (`--max-age`) and whole, its checksums read
  again: when backups stop, the old ones are all there is;
- the 7 newest stay whatever their age (`--keep-last`), the last of each month for as many months as
  `--keep-months` says, and the newest that has something the later ones lack, such as the archive when
  `--archive` went missing from the line of cron;
- it warns when the newest has less than half of the files of the archive that the one before has: a
  folder that was mounted empty looks like that, and the backups that have them go in a month;
- it goes by the date that a backup gives, and leaves every folder that `backup.sh` did not make or
  did not end.

Without `--yes`, it says what would go and why each of the others stays. The disk must hold a
month of backups and one more, which is made before the oldest goes: keep fewer days when it does
not. Nothing older than that is kept without `--keep-months`. The script knows nothing of the
copies off the machine: give them a retention of their own, with your copy tool or with this
script where they are kept (`--max-age 8` where one arrives each week), longer than the time it
takes you to see that a backup is wrong.

## Alerts

Two ways, which work together:

- **cron's mail**: `check-storage.sh` prints a warning past 80 % and a critical line past 90 % of
  space or of files (inodes: the archive is one file per object), and exits 1; `backup.sh` and
  `verify-backup.sh` print why they failed. `--warn` and `--critical` change the thresholds of the
  script; those of the rules below are in `alerts.yml`, change both together.
- **Prometheus**: with `--metrics`, the scripts write their figures for the textfile collector of
  [node_exporter](https://github.com/prometheus/node_exporter)
  (`--collector.textfile.directory`), which the job `libredi-host` of
  [`prometheus.yml`](../infra/observability/prometheus/prometheus.yml) scrapes (its target is
  `node-exporter:9100`, that of [`compose.monitoring.yaml`](monitoring.md); put the address of your
  own if you run one elsewhere). The rules of
  [`alerts.yml`](../infra/observability/prometheus/alerts.yml), tested by
  [`alerts.test.yml`](../infra/observability/prometheus/alerts.test.yml):

| Alert | When |
| --- | --- |
| `LibrediStorageFilling` (warning) | A volume (`database`, `archive`, `backups`) is more than 80 % full for 15 minutes |
| `LibrediStorageAlmostFull` (critical) | More than 90 % full for 5 minutes |
| `LibrediStorageOutOfFiles` (warning) | More than 80 % of its files (inodes) used |
| `LibrediStorageFillsWithinThreeDays` (warning) | A volume more than half full fills within three days at the pace of the last six hours and of the last day (not the backups, whose free space falls every night) |
| `LibrediStorageNotChecked` (warning) | `check-storage.sh` has not measured every volume for 30 minutes, or never while node_exporter is scraped |
| `LibrediBackupMissing` (critical) | No backup has succeeded for 26 hours, or none ever while node_exporter is scraped |
| `LibrediBackupNotVerified` (warning) | No backup has been checked by `verify-backup.sh` for 8 days |
| `LibrediVerifiedBackupOld` (warning) | The last backup it checked was made more than 9 days ago: no newer one arrives there |
| `LibrediHostMetricsDown` (warning) | Prometheus cannot reach node_exporter |

The alerts of messages and endpoints (`@libredi/alerts`) are sent by the services themselves; the
storage and backups are watched from the machine, which alone sees its disks and the backup
target, so their alerts go through cron or Prometheus.

## The archive and the database at rest

Libredi does not encrypt the files of its archive or its database itself: the archive is
content-addressed and checked by SHA-256 on every read, and the key of an application-level
encryption would sit on the same machine as the data, so it would protect against nothing that
disk encryption does not. Encrypt the storage instead (neither protects against someone who can
read the running machine; that is what the backups' encryption is for, once they leave it):

- **On one machine**, encrypt the volumes that hold the database, the archive and the queues: the
  encrypted block storage of your cloud provider (on by default at most of them), or LUKS on your
  own server. A stolen disk or snapshot is then unreadable, with one key that is not on the disk.
- **An S3 archive**: turn on the bucket's default encryption (SSE-S3, or SSE-KMS with your own
  key, to audit its use). AWS encrypts every new object with SSE-S3 by default; check it on other
  S3-compatible stores.
- **Backups** are encrypted by `backup.sh` above, wherever they are copied.

## The restore drill

`E2E_DRILL=1 scripts/e2e-compose.sh` runs the end-to-end test of the stack (an order over SFTP to
the ERP, a despatch back with its CONTRL), then loses everything and restores it
([`e2e/restore-drill.sh`](../e2e/restore-drill.sh)):

1. The services stop; `backup.sh` takes an encrypted, signed backup with keys of the run, and
   `verify-backup.sh` checks it.
2. Every volume of the stack is destroyed (database, SFTP gateway), the archive emptied, and the
   configuration folder too but for its `secrets/`, as `init-env.sh` leaves it on a new machine.
3. As on a new machine: the database alone starts, and the SFTP gateway once; `restore.sh` brings
   the backup back.
4. The messages, their transitions, the audit log, the archive objects, the numbering, the queues
   and the migrations must be the same row for row, and the archive and configuration files byte
   for byte.
5. The stack works again: the worker loads the registries of the restored folder; the partner sends
   a new order with a client that refuses any host key but the one it saw before, and it reaches
   the ERP; the next despatch is interchange `IC000902`, not a second `IC000901`.

It runs every night in CI ([end to end](ci-cd.md#end-to-end)), and on a pull request that changes
the backup scripts or the drill. Do the same with your own backups, on another machine, from time
to time: the drill is the procedure of this page, written down.

## Not yet

Point-in-time recovery (continuous archiving of PostgreSQL), the files partners leave in the SFTP
gateway before Libredi takes them (its `sftpgo-data` volume: they are in the archive once taken),
and an archive kept in a Docker volume rather than a folder of the host. A hosted PostgreSQL has its
own backups.
