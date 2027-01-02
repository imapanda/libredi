# Disaster recovery

When the machine is lost (a dead disk, a deleted VM, a provider gone, a machine that must be
considered compromised), Libredi comes back on a new one from what was kept off the old one. This
page says what to keep, the steps on the new machine, what is lost, and how long it takes: the
[drill](#the-drill) does it end to end and times it.

For a database or an archive lost on a machine that still works, the [restore](backup.md#restore) is
enough. What it does to the numbering of interchanges is the same as here (step 4): it asks what to
do about it.

## What to keep off the machine

The backup does not hold everything: the settings of the installation are yours to keep, as safely
as the backups, since they hold passwords and keys.

| What | Why it is needed | When to copy it |
| --- | --- | --- |
| The backup of the night ([backup](backup.md)), several generations | The database, the archive, the SFTP gateway's database, host keys and folders, and the configuration folder but its `secrets/` | Every night, off the machine |
| `.env` | The passwords, the connectors' service secret, and the keys that seal the endpoints' secrets (`LIBREDI_SEAL_PRIVATE_KEYS`, and the api's `LIBREDI_SEAL_PUBLIC_KEY`): without the private ones, the secrets stored sealed cannot be opened, and every endpoint with one must be given it again | After every change: install, upgrade, new sealing keys |
| `config/secrets/` and `config/alertmanager/` | The files of the secrets that the endpoints name, and those of Alertmanager's receivers, which the backup leaves out unless `backup.sh --config-secrets` puts them in it | After every change |
| `compose.override.yaml`, `tls-extra.caddy` | The changes of this installation, if you made some. The override is code that Docker runs, with the rights of Docker: keep it as safely as `.env` | After every change |
| The age private key of the backups | It opens them; it is never on the server | Kept where it is, with a second copy |
| The public key of the backups' signing key (`backup-signing.key.pub`) | It proves where a backup comes from | Once |
| The version installed (`cat .libredi-install`) | The backup is restored into the same version, then upgraded | After every upgrade |

Outside Libredi: access to the DNS of the domain, the cron lines of the machine (backups, their
check, `check-storage.sh`, `check-postgres.sh`), node_exporter and Prometheus if you run them, the
firewall rules, and how to reach the partners who allow your address only.

The settings can travel with the backups, encrypted to the same keys with the `age` of the
stack's PostgreSQL image (the one `backup.sh` uses), and signed with the backups' signing key,
since anyone can encrypt to a public key. What is signed is a pair: the checksums of the backup
they go with, and of the settings, so that older settings cannot be passed off with a newer
backup. After the backup, from a script that cron runs (in a crontab line itself, `%` must be
written `\%`); each step runs only if the one before succeeded:

```bash
cd ~/libredi && umask 077 && backup=$(ls -d /backups/libredi-[0-9]*/ | tail -n 1) && backup=${backup%/} &&
  settings=$backup.settings.tar.age &&
  tar -czf "$settings.tmp" .env $(ls -d config/secrets config/alertmanager compose.override.yaml tls-extra.caddy 2>/dev/null) &&
  docker run --rm -i --network none --volume /etc/libredi/backup-recipients.txt:/recipients.txt:ro \
    --entrypoint age "$(docker compose config --images postgres)" -R /recipients.txt <"$settings.tmp" >"$settings" &&
  rm "$settings.tmp" &&
  (cd /backups && sha256sum "${backup##*/}/SHA256SUMS" "${settings##*/}") >"$settings.pair" &&
  ssh-keygen -Y sign -f /etc/libredi/backup-signing.key -n libredi-settings "$settings.pair"
```

## On the new machine

The same steps as the [installation](install.md), with the kept settings, and a restore before
anything starts that takes files or sends them. Docker Engine 28 or later, as for any
installation. Point the DNS at the new machine last: until then, partners keep sending to the old
address, and nothing reaches a database that is not restored yet.

1. **Bring** the latest backup and the signing public key to the machine. The age private key is
   kept on a workstation of yours, in a file only you can read (or protected by a passphrase). It
   goes to the new machine for the time of the restore only, in memory (`/dev/shm`), never on its
   disk.
2. **Put the settings** in an empty folder, before anything else. On the workstation, in the
   folder of the backups (or a copy of the backup's `SHA256SUMS` in a folder of its name): check
   the signature of the pair, then that both checksums hold; only then decrypt the settings and
   send them over SSH, readable by you only, with the modes of the new machine:

   ```bash
   echo "libredi-backup namespaces=\"libredi-settings\" $(cut -d' ' -f1,2 backup-signing.key.pub)" >allowed_signers
   ssh-keygen -Y verify -f allowed_signers -I libredi-backup -n libredi-settings \
     -s libredi-2030-10-15.settings.tar.age.pair.sig <libredi-2030-10-15.settings.tar.age.pair &&
     sha256sum -c libredi-2030-10-15.settings.tar.age.pair &&
     age -d -i ~/libredi-backup.key libredi-2030-10-15.settings.tar.age |
     ssh new-machine 'umask 077 && mkdir -p ~/libredi && tar -xzf - --no-same-owner --no-same-permissions -C ~/libredi'
   ```

   If any part of it fails, empty `~/libredi` on the new machine and start this step again: a
   transfer cut short leaves part of the settings.

3. **Install the version of the backup**, with the same options as the first time. `install.sh`
   recognises a folder of only `.env`, `config/` and the files of the installation's own changes:
   it keeps them, creates no admin token (the tokens come back with the backup), and starts
   **PostgreSQL only**. The other services are created, not started: nothing polls a partner or
   sends a file before the restore. A run again does the same until the restore is done.

   ```bash
   sh install.sh --version v1.0.0 --dir ~/libredi --sftp --domain edi.example.org --email ops@example.org
   ```

4. **Restore**, with the numbering moved past what may have been sent since the backup.
   `--advance-numbering <n>` adds `n` to every counter of references, of interchanges (UNB 0020)
   and of messages (UNH 0062), in the restore, before any service numbers again. Take `n` above
   what any partner was sent since the backup (a day of interchanges to your busiest partner, and
   a margin); a counter that would go past its width refuses to number, which shows rather than
   repeats. The configuration folder comes back from the backup, but its `secrets/`, kept apart.
   `restore.sh` refuses to restore such an installation without `--advance-numbering`, or
   `--no-advance` when you know that nothing was sent since the backup.

   ```bash
   cd ~/libredi
   scripts/restore.sh /backups/libredi-2030-10-15 --signer ~/backup-signing.key.pub \
     --identity /dev/shm/libredi-backup.key --archive ./data/archive --advance-numbering 1000 --yes
   rm /dev/shm/libredi-backup.key
   ```

   Where [point-in-time recovery](point-in-time-recovery.md#a-lost-machine) was on, go on from the
   backup to the last minutes now, before anything starts.

5. **Review the numbering before starting.** `restore.sh` names any counter that the advance put
   past its width (widen it, or it refuses to number), and the partners that send interchanges
   but had no counter at the backup. A partner without a counter of a kind (the list below, with
   no `next_value`) starts it again at 1: if interchanges or messages were sent to it since, give
   it a counter now, with the prefix and width agreed with it, the environment and partner taken
   from the list. Where a partner or the ERP tells you the last reference it received, set its
   counter past it, here or, once the stack runs, on the console
   ([numbers of the interchanges](console.md#numbers-of-the-interchanges)):

   ```bash
   docker compose exec postgres psql -U libredi -d libredi -c "SELECT e.key AS environment, p.environment_id, p.id AS partner_id, p.name, k.kind, c.prefix, c.width, c.next_value FROM api.partners p JOIN api.environments e ON e.id = p.environment_id CROSS JOIN (VALUES ('interchange'), ('message')) AS k(kind) LEFT JOIN api.reference_counters c ON c.partner_id = p.id AND c.environment_id = p.environment_id AND c.kind = k.kind ORDER BY 1, 3, 5;"
   docker compose exec postgres psql -U libredi -d libredi -c "INSERT INTO api.reference_counters (environment_id, partner_id, kind, next_value, prefix, width) VALUES (2, 7, 'interchange', 1000, 'IC', 6);"
   docker compose exec postgres psql -U libredi -d libredi -c "UPDATE api.reference_counters SET next_value = 1915 WHERE environment_id = 2 AND partner_id = 1 AND kind = 'interchange';"
   ```

6. **Start**, then check: `docker compose up --wait`, `docker compose ps`; the messages of the day
   before in the console, with an admin token of before; the SFTP gateway's host key, which
   partners compare with the one they know (`ssh-keyscan -p 2022 localhost`). The jobs of the
   backup run at once, numbered past the margin.
7. **Point the DNS** at the new machine, last. With `--domain`, Caddy gets a certificate once the
   name resolves to it. Tell the partners who allow your address only.
8. **Afterwards**: make a new signing key, since the old one was on the lost machine, and replace
   the old public key wherever backups are checked; take a backup at once; put the cron lines
   back. The bootstrap admin token of `.env` stays revoked: the backup recorded it so.

**If the old machine may have been compromised**, not just lost, everything it held must be taken
as known: before the partners send again, rotate the sealing keys of the secrets and give every
endpoint its secrets again ([operations](operations.md#the-sealing-keys-of-the-secrets)), revoke and
recreate the API tokens, change the passwords of `.env` (`scripts/init-env.sh` fills the ones you
empty), and ask the partners for new credentials. Make a new host key for the SFTP gateway too,
and tell the partners first: they will see it change, which is the point. Make new backup keys if
the private key was ever on that machine. The signing key was on it: a backup, or settings, that
it signed after the compromise may have begun is not to be trusted, since a restore runs the SQL of
a backup as the superuser. Restore one from before, checked with its signature.

## What is lost

Everything that happened after the last backup that reached another machine:

- **Files received after it.** Partners who sent over SFTP or a mailbox must send them again;
  files fetched from a remote server are fetched again if they are still there.
- **Deliveries after it.** The restored messages are in their state of the backup, and their jobs
  in the queues: the worker and the connectors carry on, so the ERP or a partner may receive a
  file a second time. A webhook carries the same idempotency key; a folder or an SFTP server
  takes the same content as delivered already, and refuses another under the same name.
- **Nothing of the numbering**, if the restore advanced it ([step 4](#on-the-new-machine)): the
  counters come back as they were at the backup, and a reference sent after it would be used
  again, which a partner takes for a duplicate. Advanced, some references are never used, which
  EDIFACT allows.

- The logs of the containers, and the history of the metrics unless Prometheus ran elsewhere.
- **Internal numbers** (of transitions, interchanges, entries of the audit log) come back as the
  backup left them, so the rows written after it are numbered again, differently. The messages
  keep their ids, which are not numbers counted by the database.

A backup every night loses up to a day. With [point-in-time recovery](point-in-time-recovery.md)
copied to a bucket, what is lost is the last two minutes
([a lost machine](point-in-time-recovery.md#a-lost-machine)).

## The drill

`e2e/disaster-drill.sh` does all of the above on one machine, timed, with two folders for the two
machines:

```bash
e2e/disaster-drill.sh --messages 20000
```

1. `install.sh` installs the old machine from the checkout, with the SFTP gateway.
2. It is given a flow, as an operator sets one up: a partner's folder that the connectors poll,
   the flow orders-to-csv, an ERP's folder (two folders of the run, as the partner's and the ERP's
   servers), and a counter of interchange references at `IC000901`. An order goes through it.
3. It is given fictitious messages (20,000 by default), each with its file in the archive and two
   transitions, then backed up as every night, encrypted and signed with keys of the run. The
   backup (with the configuration folder, but its `secrets/`), `.env`, `config/secrets/`,
   `compose.override.yaml` and the admin token are copied aside.
4. The old machine is destroyed: its volumes, its images and its folder.
5. `install.sh` installs the new machine into a folder of only the kept files, and only
   PostgreSQL may run then; `restore.sh` restores the backup, the configuration folder with it,
   with `--advance-numbering 100`, and the stack starts.
6. The database must be the same row for row (messages, transitions, audit log, archive objects,
   tokens, migrations), the archive byte for byte, the SFTP gateway's host key the same, the admin
   token of before must open the API, the counter must be at `IC001001`, and a new order must go
   from the partner's folder to the ERP's.

`DRILL_KEEP=1` keeps the new installation to look at. Run it on a real second machine from time to
time too, with your own backups: it is the only proof that the steps above work for you.

### Measured

On one machine (x86-64, 16 cores, other stacks running beside it), 12 December 2026, with 20,000
fictitious messages: a backup of 52 MB. Two runs, before and after the archive checks of
`backup.sh` and `restore.sh` took one `sha256sum` for all the objects instead of a few processes
for each:

| Step, in seconds | Before | After |
| --- | --- | --- |
| Back up (as every night) | 31 | 4 |
| Install the new machine (images built from a warm cache) | 26 | 26 |
| Restore the backup | 124 | 70 |
| Start the services | 8 | 8 |
| **From the new folder to the services up** | **158** | **104** |

What it does not count, and what to add to it for a real machine:

- **The people**: getting a new machine, bringing the backup and the private key to it, the DNS
  (its TTL), the partners who allow one address: they take longer than the rest.
- **The images**: a release pulls them instead of building them, a few hundred MB, which depends
  on the network.
- **The size of the archive**: the restore grows with it. These times were taken when the objects
  were copied into the archive one at a time; they are now linked into place in one pass (#525,
  [restore](backup.md#restore)), and the drill was not timed again. A message usually has several
  files in the archive (the file received, its documents, what it was written to): time a restore
  of your own backup before you rely on a figure ([storage](operations.md#storage)).
