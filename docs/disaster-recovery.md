# Disaster recovery

When the machine is lost (a dead disk, a deleted VM, a provider gone, a machine that must be
considered compromised), Libredi comes back on a new one from what was kept off the old one. This
page says what to keep, the steps on the new machine, what is lost, and how long it takes: the
[drill](#the-drill) does it end to end and times it.

For a database or an archive lost on a machine that still works, the [restore](backup.md#restore)
alone is enough.

## What to keep off the machine

The backup does not hold everything: the settings of the installation are yours to keep, as safely
as the backups, since they hold passwords and keys.

| What | Why it is needed | When to copy it |
| --- | --- | --- |
| The backup of the night ([backup](backup.md)), several generations | The database, the archive, the SFTP gateway's database, host keys and folders | Every night, off the machine |
| `.env` | The passwords, the connectors' service secret, and the master keys of the endpoints' secrets (`LIBREDI_MASTER_KEYS`): without them, the secrets stored sealed cannot be opened, and every endpoint with one must be given it again | After every change: install, upgrade, a new master key |
| `config/` | The connectors' endpoints and the files of their secrets, the flows, the registries, the alert settings and the retention policy | After every change |
| `compose.override.yaml`, `tls-extra.caddy` | The changes of this installation, if you made some | After every change |
| The age private key of the backups | It opens them; it is never on the server | Kept where it is, with a second copy |
| The public key of the backups' signing key (`backup-signing.key.pub`) | It proves where a backup comes from | Once |
| The version installed (`cat .libredi-install`) | The backup is restored into the same version, then upgraded | After every upgrade |

Outside Libredi: access to the DNS of the domain, the cron lines of the machine (backups, their
check, `check-storage.sh`, `check-postgres.sh`), node_exporter and Prometheus if you run them, the
firewall rules, and how to reach the partners who allow your address only.

The settings can travel with the backups, encrypted to the same keys with the `age` of the
stack's PostgreSQL image (the one `backup.sh` uses), and signed with the backups' signing key,
since anyone can encrypt to a public key. After the backup, from a script that cron runs (in a
crontab line itself, `%` must be written `\%`):

```bash
cd ~/libredi && umask 077 && settings=/backups/settings-$(date +%F).tar.age
tar -czf - .env config | docker run --rm -i --network none \
  --volume /etc/libredi/backup-recipients.txt:/recipients.txt:ro --entrypoint age \
  "$(docker compose config --images postgres)" -R /recipients.txt >"$settings"
ssh-keygen -Y sign -f /etc/libredi/backup-signing.key -n libredi-settings "$settings"
```

## On the new machine

The same steps as the [installation](install.md), with the kept settings and a restore in the
middle. Docker Engine 28 or later, as for any installation.

1. **Bring** the latest backup and the signing public key to the machine. The age private key
   goes there for the time of the restore only, in memory (`/dev/shm`), never on its disk.
2. **Put the settings** in an empty folder, before anything else. Check their signature and
   decrypt them where the private key is, and send them over SSH, readable by you only:

   ```bash
   echo "libredi-backup namespaces=\"libredi-settings\" $(cut -d' ' -f1,2 backup-signing.key.pub)" >allowed_signers
   ssh-keygen -Y verify -f allowed_signers -I libredi-backup -n libredi-settings \
     -s settings-2030-10-15.tar.age.sig <settings-2030-10-15.tar.age
   age -d -i ~/libredi-backup.key settings-2030-10-15.tar.age |
     ssh new-machine 'umask 077 && mkdir -p ~/libredi && tar -xzf - --no-same-owner -C ~/libredi'
   ```

3. **Install the version of the backup**, with the same options as the first time. `install.sh`
   recognises a folder of only `.env`, `config/` and the files of the installation's own changes:
   it keeps them, and does not create an admin token, since the tokens come back with the backup.

   ```bash
   sh install.sh --version v1.0.0 --dir ~/libredi --sftp --domain edi.example.org --email ops@example.org
   ```

4. **Restore**, the services that take files stopped:

   ```bash
   cd ~/libredi
   docker compose stop api worker connectors sftp-gateway
   scripts/restore.sh /backups/libredi-2030-10-15 --signer ~/backup-signing.key.pub \
     --identity /dev/shm/libredi-backup.key --archive ./data/archive --yes
   rm /dev/shm/libredi-backup.key
   docker compose up --wait
   ```

5. **Check**: `docker compose ps`; the messages of the day before in the console, with an admin
   token of before; the SFTP gateway's host key, which partners compare with the one they know
   (`ssh-keyscan -p 2022 edi.example.org`).
6. **Before the partners and the ERP send again**, set the numbering past what was sent after the
   backup ([below](#what-is-lost)).
7. **Point the DNS** at the new machine. With `--domain`, Caddy gets a certificate once the name
   resolves to it. Tell the partners who allow your address only.
8. **Afterwards**: make a new signing key, since the old one was on the lost machine, and replace
   the old public key wherever backups are checked; take a backup at once; put the cron lines
   back. The bootstrap admin token of `.env` stays revoked: the backup recorded it so.

**If the old machine may have been compromised**, not just lost, everything it held must be taken
as known: before the partners send again, rotate the master keys of the secrets and give every
endpoint its secrets again ([operations](operations.md#the-master-key-of-the-secrets)), revoke and
recreate the API tokens, change the passwords of `.env` (`scripts/init-env.sh` fills the ones you
empty), and ask the partners for new credentials. Make a new host key for the SFTP gateway too,
and tell the partners first: they will see it change, which is the point. Make new backup keys if
the private key was ever on that machine.

## What is lost

Everything that happened after the last backup that reached another machine:

- **Files received after it.** Partners who sent over SFTP or a mailbox must send them again;
  files fetched from a remote server are fetched again if they are still there.
- **Deliveries after it.** The restored messages are in their state of the backup, and their jobs
  in the queues: the worker and the connectors carry on, so the ERP or a partner may receive a
  file a second time. A webhook carries the same idempotency key; a folder or an SFTP server
  takes the same content as delivered already, and refuses another under the same name.
- **The numbering.** The interchange counters come back as they were at the backup: an
  interchange sent after it would get its number again, and the partner would take it for a
  duplicate. Before anything is sent, ask each partner, or read in the ERP or the partner's
  acknowledgements, the last control reference it received, and move the counter past it:

  ```bash
  docker compose exec postgres psql -U libredi -d libredi -c "SELECT c.environment_id, c.partner_id, p.name, c.kind, c.prefix, c.next_value FROM api.reference_counters c JOIN api.partners p ON p.id = c.partner_id ORDER BY 1, 2;"
  docker compose exec postgres psql -U libredi -d libredi -c "UPDATE api.reference_counters SET next_value = 915 WHERE environment_id = 2 AND partner_id = 1 AND kind = 'interchange';"
  ```

- The logs of the containers, and the history of the metrics unless Prometheus ran elsewhere.

A backup every night loses up to a day. Backing up more often, or point-in-time recovery of
PostgreSQL, loses less ([backup](backup.md#not-yet)).

## The drill

`e2e/disaster-drill.sh` does all of the above on one machine, timed, with two folders for the two
machines:

```bash
flock /home/ubuntu/.cache/libredi/heavy.lock e2e/disaster-drill.sh --messages 20000
```

1. `install.sh` installs the old machine from the checkout, with the SFTP gateway.
2. It is given fictitious messages (20,000 by default), each with its file in the archive and two
   transitions, then backed up as every night, encrypted and signed with keys of the run. The
   backup, `.env`, `config/` and the admin token are copied aside.
3. The old machine is destroyed: its volumes, its images and its folder.
4. `install.sh` installs the new machine into a folder of only the kept `.env` and `config/`, and
   `restore.sh` restores the backup.
5. The database must be the same row for row (messages, transitions, audit log, archive objects,
   tokens, migrations), the archive byte for byte, the SFTP gateway's host key the same, and the
   admin token of before must open the API.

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
- **The size of the archive**: the restore grows with it. Most of the 70 s is the copy of the
  objects into the archive, still one at a time ([#503](https://github.com/imapanda/libredi/issues/503)).
  At this pace, a day of 100,000 messages of one file each takes about 6 minutes to restore, and
  a month about 3 hours. A message usually has several files in the archive (the file received,
  its documents, what it was written to): count a few times that until #503 is done
  ([storage](operations.md#storage)).
