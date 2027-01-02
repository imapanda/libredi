# Point-in-time recovery

The [backups](backup.md) bring back last night. What came in since is lost, which for an EDI gateway
is a day of orders. Point-in-time recovery (PITR) closes that gap: PostgreSQL writes everything it
does to its write-ahead log (the WAL) before anything else, this log is archived as it is written,
and a recovery replays it up to the second you choose.

It is **optional**, and it does not replace the backups, which also hold the archive of files, the
configuration folder and the SFTP gateway's host keys. An installation that does not turn it on
changes in nothing.

## What you get

| What happened | What is lost | How to come back |
| --- | --- | --- |
| A mistake: partners, flows or messages deleted or changed, a mapping overwritten | What people changed after the second you choose. What the gateway received, sent and numbered since [is kept](#what-a-recovery-keeps) | [`--to`](#recover), from the repository on the machine |
| The disk of the database | At most the last minute | [`--latest`](#recover), from the repository, which is on another disk |
| The machine | At most the last two minutes, with a [bucket](#off-the-machine) | The last backup, then [`--latest`](#a-lost-machine) from the bucket |

These are measured, on the [figures](#measured) below; they hold while the three cron lines run and
[the check](#is-it-working) is quiet.

## How it works

```text
 PostgreSQL ──(a file of the log, closed every minute at the latest)──► compressed, encrypted with age
                                                                              │
 pg_basebackup, every night ──────────────────────────────────────────►  the repository, LIBREDI_PITR_PATH,
                                                                         on another disk than the database
 the archive of files ──(pitr-copy.sh, every minute: the new ones)────►       │
                                                                     signed lists, then an S3 bucket
```

- **The log**: PostgreSQL's own `archive_command` runs `scripts/pitr-wal.sh` in its container for
  each 16 MB file of the log, full or closed early. It is compressed (a quiet minute is 2 to 3 KB),
  encrypted with [age](https://age-encryption.org) to the **public keys of the backups**, and on the
  disk of the repository before PostgreSQL may forget it. The machine holds no key that reads it.
- **Base backups**: a recovery starts from a copy of the files of the database, which
  `scripts/pitr-base.sh` makes with `pg_basebackup` while the gateway works, and replays the log
  from there.
- **The repository** has one folder per database, named by its system identifier: a new database, or
  a major version of PostgreSQL, starts a folder of its own and never mixes its log with another's.
- **Signatures**: age says who can read a file, not who wrote it, and replaying a log does what it
  says as the superuser. So the base backups are signed with the key that
  [signs the backups](backup.md#the-keys), and every minute `scripts/pitr-copy.sh` signs a list of
  the new files. A recovery replays only what the signer's key vouches for, checks each file as it
  reads it, and says when a signed file is missing. The folder itself is trusted as the machine is:
  whoever can write in it is taken for PostgreSQL. So it is a disk of this machine, or a network
  folder that only this machine can write in; the bucket is where others may write. And a signature
  says that this server wrote a file, not that the server was sound when it did: after an intrusion,
  recover to before it.
- **In clear in the repository**: names and dates, positions in the log, the hash of each file before
  it was encrypted. Nothing of the database: these are signed, not secret.

## Turn it on

1. **A folder on another disk** than Docker's volumes (`df` tells), which belongs to the user of
   `.env` (`LIBREDI_UID`), its group writing in it:

   ```bash
   install -d -m 2770 /mnt/pitr/libredi
   ```

2. **The settings**, in `.env`, with the recipients file the backups use already; `COMPOSE_FILE` is
   the line `install.sh` wrote, with `compose.pitr.yaml` added:

   ```bash
   COMPOSE_FILE=compose.yaml:compose.images.yaml:compose.pitr.yaml:compose.override.yaml
   LIBREDI_PITR_PATH=/mnt/pitr/libredi
   LIBREDI_PITR_RECIPIENTS=/etc/libredi/backup-recipients.txt
   ```

   PostgreSQL reads the recipients file as a user of its own: it must be readable by all
   (`chmod 644`; it holds public keys only). To change it later: [a new key](#a-new-key).

3. **Restart PostgreSQL** (a few seconds: the services reconnect), and take the first base backup.
   Without one, the log restores nothing:

   ```bash
   docker compose up --detach --wait
   scripts/pitr-base.sh --sign-key /etc/libredi/backup-signing.key
   scripts/pitr-check.sh --verbose
   ```

4. **The cron lines**, of the same user, beside those of the [backups](backup.md#schedule):

   ```cron
   # Every minute: is it working? Then the new files signed, with those of the archive.
   * * * * * cd /srv/libredi && scripts/pitr-check.sh --metrics ./data/metrics
   * * * * * cd /srv/libredi && scripts/pitr-copy.sh --sign-key /etc/libredi/backup-signing.key --archive ./data/archive --metrics ./data/metrics
   # Every night: a base backup, a week of them kept.
   45 2 * * * cd /srv/libredi && scripts/pitr-base.sh --sign-key /etc/libredi/backup-signing.key --keep 7 --metrics ./data/metrics >/dev/null
   ```

Keep the nightly `backup.sh --archive`: the files the gateway received before the last two days are
in it only.

Then [rehearse](#rehearse) a recovery, now and every month.

To turn it off, take `compose.pitr.yaml` out of `COMPOSE_FILE` and the lines out of the crontab, then
`docker compose up --detach --wait`, and remove the figures, which would alert for ever:
`rm data/metrics/libredi_pitr*.prom`. The repository stays until you remove it.

### A new key

The container of PostgreSQL has the recipients file as it was when the container was made. After a
change of that file (a [rotation of the backup keys](backup.md#the-keys)), make the container again,
then take a base backup, which the new key opens with all that follows:

```bash
docker compose up --detach --wait --force-recreate --no-deps postgres
scripts/pitr-base.sh --sign-key /etc/libredi/backup-signing.key
```

`scripts/pitr-check.sh` and `LibrediPitrKeysReplaced` say when it was forgotten. Keep the old private
key as long as the base backups made before: it alone opens them and their log.

## Off the machine

With the repository on the machine alone, a fire takes both. `scripts/pitr-copy.sh --bucket <file>`
copies what is new to an S3-compatible bucket every minute, encrypted as it is, with
[rclone](https://rclone.org) in a container of its own. The file is readable by its owner only
(`chmod 600`), and its keys are those of the bucket:

```bash
LIBREDI_PITR_BUCKET=my-bucket/libredi
RCLONE_CONFIG_PITR_TYPE=s3
RCLONE_CONFIG_PITR_PROVIDER=Other
RCLONE_CONFIG_PITR_ENDPOINT=https://s3.example.org
RCLONE_CONFIG_PITR_REGION=eu-west-3
RCLONE_CONFIG_PITR_ACCESS_KEY_ID=...
RCLONE_CONFIG_PITR_SECRET_ACCESS_KEY=...
```

- **Nothing in the bucket is changed or removed** by Libredi. Give its credentials the right to
  list, read and write, not to delete: someone who takes the machine cannot then take its past.
  Object lock is a second layer.
- **A lifecycle rule** of the bucket removes what is old, by the age of the objects. Keep a day more
  than the base backups of the machine (8 days with `--keep 7`), or longer. The few small files that
  every later recovery needs, whatever their age, are written again every day.
- A run that fails (the network, the bucket) exits 1 and says why, and the next one goes on from
  there. A list of files goes to the bucket after the files it names.

## Is it working

`scripts/pitr-check.sh` is quiet while all is well. It says, and cron mails:

- when the archived log is more than 5 minutes old;
- when a part of it was given up, or a file of it is missing since the last base backup;
- when that base backup is more than 26 hours old;
- when the repository is more than 85 % full, or on the same disk as the database.

Each run also closes the file of the log that is open. This is what keeps the promise of a
minute: after a start, PostgreSQL 18 does not look at its `archive_timeout` for up to 5 minutes.

With `--metrics`, [Prometheus](monitoring.md) watches the same figures
([runbook](runbook.md#point-in-time-recovery)):

| Alert | When |
| --- | --- |
| `LibrediPitrLogNotArchived` (warning) | The archived log is more than 5 minutes old, for 5 minutes |
| `LibrediPitrLogGivenUp` (critical) | A part of the log was given up (below), or is missing |
| `LibrediPitrBaseMissing` (warning) | No base backup for 26 hours |
| `LibrediPitrNotCopied` (warning) | `pitr-copy.sh` has not succeeded for 15 minutes |
| `LibrediPitrRepositoryFilling` (warning) | The repository is more than 85 % full |
| `LibrediPitrKeysReplaced` (warning) | The recipients file changed, and PostgreSQL has the old one ([a new key](#a-new-key)) |
| `LibrediPitrNotRehearsed` (warning) | No recovery has been [rehearsed](#rehearse) for 35 days, or none ever |
| `LibrediPitrNotChecked` (warning) | `pitr-check.sh` has not run for 10 minutes, or PostgreSQL does not answer it |

### Rehearse

The check sees that the log arrives and that none of it is missing. It holds no key, so it cannot tell
that a recovery works. Once a month, where the private key is (with a clone of Libredi, as for
`verify-backup.sh`), fetch the repository from the bucket and recover it for nothing:

```bash
mkdir -m 2770 ~/rehearsal
scripts/pitr-copy.sh --fetch ~/rehearsal --bucket ~/pitr-bucket.env
LIBREDI_PITR_PATH=~/rehearsal scripts/pitr-restore.sh --rehearse \
  --signer ~/backup-signing.key.pub --identity ~/libredi-backup.key --metrics /var/lib/node_exporter/textfile
rm -r ~/rehearsal
```

It does what a recovery does, in a container of its own with no network: the signatures, the base
backup, the whole log since, then every row read once. It says the time of the last transaction, the
number of messages and how long it took, and throws it all away. It touches nothing of a stack and
needs none: without the image of the stack, it builds it. On the server itself, with the key in
`/dev/shm`, it works without the fetch: at a quiet hour, as it reads every row from the same disk. It
refuses to begin when that would leave the disk less than 2 GB and 5 % free. It fails when the log ends
more than a day ago.

`--metrics` writes for the `node_exporter` of the machine where it runs, which Prometheus must scrape
too, as for [`verify-backup.sh`](backup.md#verify). Otherwise, copy the file to the folder of the
server, or silence `LibrediPitrNotRehearsed` and keep the date yourself.

### When the repository is full or gone

1. **The gateway goes on.** PostgreSQL keeps the log on its own disk and tries again; orders are
   taken and sent as before. Once the repository is back, all that waited is archived and nothing is
   missing.
2. **You are told** within 10 minutes (`LibrediPitrLogNotArchived`), and the log that waits is in
   `libredi_pitr_waiting_bytes`. There it is not compressed: 16 MB a minute at least, about 1 GB an
   hour, however quiet the gateway is.
3. **If it lasts, and the disk of the database has less than 10 % free**, each file of the log that
   has waited for more than 5 minutes is **given up** rather than left to fill it, which would stop
   the gateway (at once under a third of that). The gap is written down, `pitr-check.sh`
   and `LibrediPitrLogGivenUp` say so, and a recovery can no longer go past it. Make room, then run
   `scripts/pitr-base.sh`: recovery works again from that moment.

After a reboot without the disk of the repository, it is the same: PostgreSQL starts, and cannot
archive. Once the disk is mounted again, give it back to the container, which still has the empty folder:
`docker compose up --detach --wait --force-recreate --no-deps postgres`.

The third step is a choice: an optional protection must not stop the gateway it protects. Where
losing the last minutes is worse than stopping, set `LIBREDI_PITR_MIN_FREE_PERCENT=0` in `.env`:
nothing is ever given up, and PostgreSQL stops when its disk is full, with everything it committed.

### The size of the repository

A base backup is the database compressed, a fifth to a tenth of its size. The log depends on the
traffic: `du -sh` of the repository after a day gives yours. Idle, it is a few MB a day. `--keep`
removes the base backups past the number you give, then the log older than the oldest one kept.

### Base backups

One a night bounds the time of a recovery: it replays a day of log at most. `pg_basebackup` copies
while the gateway works, at a low priority, and answers once the log it needs is archived. When a file
of the log has waited for 10 minutes (the repository is full or gone), the run is given up, and the
repository is as it was before.

## Recover

Stop the services that use the database. PostgreSQL itself stays up if it still answers: the script
archives the very last of its log, then stops it.

```bash
docker compose stop api worker connectors sftp-gateway
```

**To undo a mistake**, give the second before it, with its zone. What was configured after it is rolled
back; what the gateway did with partners since [is kept](#what-a-recovery-keeps):

```bash
scripts/pitr-restore.sh --to '2030-10-15 14:05:00+02:00' \
  --signer ~/backup-signing.key.pub --sign-key /etc/libredi/backup-signing.key \
  --identity /dev/shm/libredi-backup.key --yes
```

**When the database is lost**, go to the end of the log:

```bash
docker compose up --detach --wait postgres
scripts/pitr-restore.sh --latest --advance-numbering 100 \
  --signer ~/backup-signing.key.pub --sign-key /etc/libredi/backup-signing.key \
  --identity /dev/shm/libredi-backup.key --yes
```

`--sign-key` signs the last minute of the log, which cron had not signed yet: give it on the machine
that wrote the log, not on a new one, where what the old machine signed is all there is.

- **Without `--yes`**, everything that can be checked is, the script says from which base backup and
  through how many files of the log it would go, and nothing changes.
- **Nothing is deleted.** The recovery is made in a folder beside the data in use, and takes its
  place only when it reached the time asked for and its counters are moved. The data of before is
  kept in the volume (`…before-pitr-<date>`); the script says where, and how large. Remove it once
  the gateway works: until then it takes its room. The volume needs the size of the database
  free, and twice that with `--to` when the data that was in use is lost.
- **The time it ends at** is printed: the last transaction the recovered database holds. Compare it
  with what you expect. The check writes one every minute, so it is a minute before the time you
  asked for at most; further away, the script warns.
- **The numbering.** A partner drops an interchange whose reference it has seen. With `--to`, the
  counters go on from the last reference given. What is not known must be said: after the end of the
  log (`--latest`, or the disk of the database lost), `--advance-numbering <n>` moves every counter
  past what any partner was sent in the last minutes; `--no-advance` says that nothing was sent.
- **The private key** is read once, and kept in the memory of the container that recovers, which has
  no network but the database's. Bring it in `/dev/shm`, and remove it afterwards.
- **A time the log does not reach** is refused, with the last time it has. So is the end of a log
  that has a hole: it would otherwise stop there as if it were the end.
- **Files that do not pass** are never used in silence: a base backup that is damaged or not signed
  is named, and the one before it is taken; a file of the log that is changed, not signed or missing
  stops the recovery, and the database stays as it was.
- **A wrong choice can be undone.** A recovery starts a new history of the database (a timeline), and
  what was written in the one it left stays in the repository as long as the base backups. Recover
  again: `--to` takes the history that was in use at the time you give, so any time brings back what
  people saw then. `--timeline` names another one.

### What a recovery keeps

A recovery undoes what people did to Libredi, not what Libredi did with its partners. An invoice that
was sent at 14:10 was sent, whatever the database holds after going back to 14:05; forgetting it would
send it a second time, under another reference. So `--to` carries over, from the data that was in use
(or, when its disk is lost, from the log replayed to its end):

| Kept as it is now | As it was at the time recovered |
| --- | --- |
| The messages received since, and those of before that moved on: their state, history, interchanges, outputs, deliveries and acknowledgements | The partners, endpoints, flows, mappings, alert settings |
| Their jobs: what waits goes on, what is done is not done again | The API tokens made since: they are gone, but for one that replaced another (a rotation) or that a file of `config/secrets` holds (the connectors') |
| The counters of references | Everything of PostgreSQL that is not Libredi's messages, the SFTP gateway's users included |
| A token revoked, a file under legal hold: they stay so. A revocation made since always wins over one planned before | What was deleted since: it is back. So is a hold lifted since |
| The passwords of the database: those of `.env` | |
| The entries of the audit log | |

- **A change made by hand in the database** (a state written with SQL) is a mistake to undo: only the
  moves that the gateway recorded are carried over.
- **A message that was deleted and is back** goes on if its job still waits. If its job is gone, its
  next step may have been done before the deletion: it is `failed`, with the code `RECOVERED`, and
  waits for a person, who replays it or leaves it.
- **It is all or nothing**: one transaction, before the recovered database takes its place.
- **Not across an upgrade** that changed the tables, nor across a backup that was restored since
  (`restore.sh`): give a time after it. `--forget` carries nothing over, and the gateway sends again
  what it sent since: for a copy, or a test installation.

### After a recovery

The script writes a report, `recovery-<date>.txt`, beside `.env`. Read it before you start the
services:

1. **What was rolled back**, from the audit log: who changed what since. Do again what you want to
   keep, first of all what closed a door:
   - a partner or an endpoint that was turned off since is **on again**;
   - a user, an administrator or an API key of the SFTP gateway that was turned off, removed or
     replaced since **opens again as before**: the report names them, under what needs a person;
   - the secret of an endpoint that was replaced since is the one of before. If it is sealed to a key
     that is no longer in `.env`, the connectors do not start: store the secret again, or give back
     the key for the time of it;
   - an API client that was given a token since needs another one.
2. **What needs a person**: messages whose partner was made since, and is gone; messages that are back
   and may have been processed; a file that was deleted, and sent again since; the users of the SFTP
   gateway that were changed.
3. **[Files that no message names](#files-that-no-message-names)**.

Then start them, and take a new base backup at once, so that the next recovery is short:

```bash
docker compose up --detach --wait
scripts/pitr-base.sh --sign-key /etc/libredi/backup-signing.key
```

### Files that no message names

The gateway writes a file to the archive before it records the message. When the end of the log is
lost with the machine, the files of its last minute are in the archive (or in the bucket, up to the
last copy) and the database does not know them. The report lists them, with the sender, the recipient
and the reference of those that are interchanges. The others are what Libredi made from them.

Look for the reference in the console. If it is not there and the sender is a partner, take the file
in again, as that partner's; a file that was received after all is recorded as a duplicate, and not
processed:

```bash
curl --fail-with-body -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/octet-stream' \
  --data-binary @data/archive/objects/c0/1b/c01bd47e274cb7b2... \
  'http://127.0.0.1:8080/api/messages?environment=production&partnerId=7&fileName=recovered.edi'
```

An interchange whose sender is you was sent, or about to be: look at its reference with the partner
before you send the document again, and set the counter past it.

### A lost machine

The repository has the database, and the files received in the last days. The configuration folder,
the SFTP gateway's host keys and the older files come from the last [backup](backup.md). So follow
[disaster recovery](disaster-recovery.md#on-the-new-machine), with these changes:

1. Before `install.sh`, make the folder of `LIBREDI_PITR_PATH` (the kept `.env` names it) as in
   [Turn it on](#turn-it-on).
2. After `restore.sh`, before anything starts, fetch the repository and go on from the backup to the
   end of the log, with the files the archive lacks:

   ```bash
   scripts/pitr-copy.sh --fetch /mnt/pitr/libredi --bucket config/secrets/pitr-bucket.env
   scripts/pitr-restore.sh --latest --advance-numbering 100 --archive ./data/archive \
     --signer ~/backup-signing.key.pub --identity /dev/shm/libredi-backup.key --yes
   ```

If the files cannot be put back in the archive (a full disk, its rights), the database is recovered
all the same and the script says so: see to it, then run `scripts/pitr-restore.sh --only-archive
--archive ./data/archive` with the same keys.

Two minutes of traffic are missing at most: 100 is far above what one partner is sent in that time.
Keep `pitr-bucket.env` with `.env`, off the machine.

## Measured

`scripts/test-pitr.sh` runs all of this against a real PostgreSQL: a mistake undone to the second, a
volume destroyed while it is written to, a repository that refuses files, one that is given up, files
that were changed, a machine with nothing but the bucket. Every recovery must bring back exactly the
rows of its time.

Measured on 1 January 2027 on a machine of 16 cores under heavy load from other work, PostgreSQL with
the 2 processors of the stack: take them as what to expect at worst, and time your own.

| What | Figure |
| --- | --- |
| The end of the recovery before the loss of the volume, with a check every 3 s, seven runs | 1.2 to 5.7 s: the interval, and up to 3 s to archive |
| So with cron, every minute | 65 s at most for the disk of the database |
| A base backup of a database of 976 MB | 12 s, 46 MB once compressed (its rows are repetitive) |
| 420 MB of log, written by 41,000 transactions in a minute | 36 MB in the repository; the archiver kept up with it |
| The check, and the signing of a minute | 1.0 s and 0.3 s |
| Finding the new files of an archive of 524,288 files | 0.1 s: only its 65,536 folders are looked at, however many files they hold (1 s if each file were) |
| The recovery of that database: 976 MB unpacked and checked, 420 MB of log replayed | 52 s |
| Carrying over what came after: 100,000 messages received since and 50,000 that had gone on, in a database of 400,000 | 75 s, every one there |

And the drill, `e2e/pitr-drill.sh`, on a whole installation, on 2 January 2027: an order arrives every
second, cron runs every minute, and the machine is lost at any moment.

| What | Figure |
| --- | --- |
| A flow deleted by mistake, and back, the services up | 33 s; 3 orders and 3 despatches over the recovery, each delivered once |
| The machine lost: how far before the loss the recovery ends | 66 s: 87 orders recovered of the 145 that had arrived, each with its file and delivered once |
| From an empty folder on the new machine to the services up | 85 s: install 20 (images already built), nightly backup 15, fetch 1, recovery 26, start 19 |

So count about a minute for 1 GB of database and 500 MB of log, and another for every 100,000 messages
to carry over. The people take longer than it does.

## Limits

- **The whole PostgreSQL goes back**, the SFTP gateway's database with Libredi's. To look at a past
  state without going back to it, recover on another machine.
- **An S3 archive** of files is not copied by `pitr-copy.sh`: use the versioning of its bucket.
- **Keep the version of PostgreSQL**: a base backup opens with the same major version only. An upgrade
  of PostgreSQL starts a new folder in the repository; take a base backup right after it.
- **Two minutes, not zero.** Losing nothing at all when a machine burns needs a second PostgreSQL that
  confirms every transaction (synchronous replication): out of the scope of one machine.
