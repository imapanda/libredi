# Backup and restore

How to back up and restore what Libredi keeps today on one machine: the PostgreSQL database of the
[Compose stack](install.md#the-stack-with-docker-compose), and the folder of a filesystem archive
when you have one (`@libredi/archive`, in review in #229). Two scripts do it; the
acceptance test of the stack (`scripts/smoke-compose.sh`) runs a backup and a restore in CI.

## Back up

```bash
scripts/backup.sh --out /backups/libredi-2030-10-15 --archive /var/lib/libredi/archive
```

The stack must be running. The script writes a new folder (by default
`libredi-backup-<date>` in the current folder) and refuses one that exists:

| File | Content |
| --- | --- |
| `database.dump` | `pg_dump` of the database, in its custom format (compressed, restored object by object), read back with `pg_restore --list` before the script ends |
| `SHA256SUMS` | The checksum of the dump |
| `archive-objects/` | A copy of the objects of the archive, when `--archive` is given. Each object is named by the SHA-256 of its bytes, so the script checks every copy and refuses to finish if one is damaged |
| `backup.txt` | When, the version of PostgreSQL, the number of objects |

The folder is created readable by its owner only (`umask 077`): it holds every partner file and
the whole configuration. Copy it off the machine, ideally encrypted, and keep several generations.

- **Consistency.** `pg_dump` takes a consistent snapshot of the database while it runs. The archive
  is copied after it: an object archived in between is in the copy without a record yet, which is
  harmless (objects are never changed or reused). An object needed by the database is never
  missing, as long as files are archived before their records are written, as the
  [architecture](architecture.md#reliability-model) requires.
- **`.env`** holds the database password. It is not in the backup: keep a copy of it apart.
- **S3 archives** are not copied by the script: use the versioning or replication of the bucket.

## Restore

```bash
scripts/restore.sh /backups/libredi-2030-10-15 --archive /var/lib/libredi/archive --yes
```

1. **Everything is checked first**: the checksum of the dump, and the hash of every object of the
   backup. A damaged backup is refused before anything changes.
2. **Without `--yes`**, the script stops there and says what it would do.
3. **The database is replaced** by the one of the backup, in a single transaction
   (`pg_restore --clean --single-transaction --exit-on-error`): if anything fails, the database is
   left as it was.
4. **The archive gets back the objects it lacks**, and the ones whose bytes no longer match their
   name. The others are left alone: an object never changes.

Stop the services that write (`docker compose stop api worker connectors`) before restoring, and
start them again after. To restore on a new machine: install Libredi, put back `.env`, start the
stack once (`docker compose up --wait`), then restore.

## Test your backups

A backup that was never restored is a hope. The CI restores one on every change to the stack;
do the same with yours from time to time, on another machine or in another Compose project
(`COMPOSE_PROJECT_NAME=libredi-restore-test`), and check that the messages and files you expect
are there.

## Not yet

Scheduled backups, retention of backups, encryption and point-in-time recovery (continuous
archiving of PostgreSQL) are for the operations work of milestone 7. A hosted PostgreSQL has its
own backups.
