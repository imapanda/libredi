# Security operations

For the person who runs a Libredi installation (one machine with Docker Compose, as the
[install guide](install.md) sets it up): which secrets and keys there are, where each lives and who
holds it, when to change each and with which commands, and what to do when one leaks or a partner
account is taken over. The [threat model](threat-model.md) says why the controls are there; the
[operations guide](operations.md) has the daily routine. Commands below run in the folder of the
installation (`/srv/libredi` in the examples), as the user that runs it.

## Key custody

Keep one **password manager** for the installation, shared by at most two people, and a **paper
copy in a safe** of what cannot be recreated. Nothing below is ever sent by email or chat, or put
in a ticket.

| Secret | Where it lives | Who holds it | Copy apart | If it is lost |
| --- | --- | --- | --- | --- |
| `.env` (as a whole) | The server, mode 600, owned by the user that runs the stack | The operators | Password manager: it is not in the backups | Passwords can be set again; see the keys below |
| Private sealing keys of the endpoints' secrets: `LIBREDI_SEAL_PRIVATE_KEYS` | `.env`; only the connectors read them | The operators | Password manager and paper | Every stored endpoint secret must be entered again |
| Public sealing key: `LIBREDI_SEAL_PUBLIC_KEY` | `.env`; the api seals with it, the connectors check it at start-up | Not a secret | | `connectors seal-public-key` prints it again |
| Backup private key (`libredi-backup.key`, age) | **Never on the server** | Two operators | Password manager and paper | **No backup can be restored** |
| Backup public keys (`backup-recipients.txt`) | The server, `/etc/libredi/` | Not a secret | | Copied again from the private key |
| Backup signing key (`backup-signing.key`, SSH) | The server, `/etc/libredi/` | The server only | Its public part beside the backup private key | Make a new one; older backups keep the old public key |
| API tokens | The program that uses each (an ERP integration, a person's password manager); only their SHA-256 in the database | The token's user | No: a lost token is revoked and replaced | Revoke it, create another |
| Bootstrap token `LIBREDI_ADMIN_TOKEN` | `.env`, until the first admin token is created with it (24 h at most) | The installer | No | `scripts/new-admin-token.sh` |
| Service secret `CONNECTORS_API_SECRET` | `.env`; the api and the connectors read it | The operators | Password manager | Set a new one |
| Database passwords (`POSTGRES_PASSWORD`, `LIBREDI_*_DB_PASSWORD`, `SFTPGO_DB_PASSWORD`) | `.env` | The operators | Password manager | Set new ones |
| Files of `config/secrets/` (the intake token, the SFTP gateway's hook password, the sweeper's API key, endpoint passwords given by file) | The server, mounted read-only into the services | The operators | Password manager | Make new ones, as [install](install.md) does |
| SFTP gateway admin (`SFTPGO_ADMIN_PASSWORD`) | Password manager; in `.env` only while you administer the gateway | The operators | Password manager | Reset it in SFTPGo's database |
| Partners' SSH public keys | The SFTP gateway's database (in the backups) | Not a secret; the private keys stay with each partner | | The partner sends it again |
| The gateway's SSH host keys | The `sftpgo-keys` volume (in the backups) | The server | The backups | Partners must accept the new fingerprint |
| Endpoint secrets stored in the console (`{"stored": …}`) | The database, sealed | Nobody reads them back; only the connectors open them | No: entered again from the partner | Entered again |
| TLS certificate of the domain | The `caddy-data` volume; Caddy renews it | The server | No | Caddy obtains a new one |

What is **not** a key to keep: the signatures of the published images and release files are made
without a long-lived key (cosign keyless, from the release workflow). `install.sh` checks them
([install](install.md#signatures)); [CI/CD](ci-cd.md) has the commands to do it by hand.

The private sealing keys and the backup private key are the two that matter most. With the private
sealing keys and a copy of the database (a dump, a backup and its key), every stored endpoint secret
opens. With the backup private key and a backup, the whole database and archive can be read. Keep
them apart from each other and from the backups. The api holds only the public sealing key: it
cannot open what it stores (#509).

## When to change what

| What | When | How |
| --- | --- | --- |
| API tokens | Before they expire (90 days by default); at once when a holder leaves or a secret may have leaked | Rotation with a grace period, or revocation ([API tokens](operations.md#api-tokens)) |
| The connectors' token | Before it expires (`scripts/diagnose.sh` warns 30 days before): an expired one stops the intake | `scripts/rotate.sh connectors-token` |
| Sealing keys | Once a year; at once when someone who had `.env` leaves, or the private key may have leaked | `scripts/rotate.sh sealing-keys` |
| Backup private key | When a holder leaves; once a year | `scripts/rotate.sh backup-key`, with the new public key |
| Backup signing key | When the server is rebuilt or may be compromised | [Below](#rotations) |
| `CONNECTORS_API_SECRET` | When someone who had `.env` leaves | `scripts/rotate.sh service-secret` |
| Database passwords | When someone who had `.env` leaves | `scripts/rotate.sh database-passwords` |
| Partners' SSH keys | When the partner renews its key | `scripts/sftp-gateway.sh user <username> --key <file>`, with the gateway's administrator ([install](install.md#first-partner-over-sftp), steps 2 and 5) |
| The sweeper's API key | At once when someone who could read `config/secrets/` leaves, or it may have leaked: it reads the files of every partner's `in/` | `scripts/sftp-gateway.sh sweeper --new-key`, then `docker compose restart connectors`: every earlier key of the account is deleted |
| Gateway host keys | Only when they may be compromised | `scripts/rotate.sh sftp-host-keys`, the new fingerprints to every partner first ([below](#new-host-keys-for-the-sftp-gateway)) |

`scripts/check-stack.sh`, which cron runs, names the tokens that end soon
([API tokens](operations.md#api-tokens)): rotate them before, or revoke those that nothing uses.

## Rotations

```bash
cd /srv/libredi
scripts/rotate.sh database-passwords
```

`scripts/rotate.sh` changes one secret at a time, and ends by checking that the new one works. It can
be stopped anywhere, a lost connection or a reboot included: what is under way is kept in
`.rotation/`, readable by you only, and **the same command run again goes on from there**.
`scripts/diagnose.sh` warns when one did not end. It prints no secret, and puts none on a command
line. Run it as the owner of `.env`.

One moment cannot be stopped without harm. PostgreSQL has one password for each role, so between
its new passwords and the restart of the services, some seconds later, these open no new
connection. Neither Ctrl-C nor a closed terminal stops `database-passwords` there; if the machine
itself does, run it again at once. `docker compose up` does not take its place: until the rotation
has ended, `.env` and PostgreSQL can each have another password. So an upgrade and a restore
refuse to start before, and the backup of the night, which is made all the same, says it in its
mail.

Each rotation ends by trying the old secret once, and fails if it is still taken.

| Command | What it does | Meanwhile |
| --- | --- | --- |
| `database-passwords` | New passwords for the owner, the api, the worker, the connectors and the SFTP gateway: in `.env`, then in PostgreSQL in one transaction, then the services start again, and each role logs in | The services restart: about half a minute without service. Files wait at the partners', or in the gateway's `in/` folders |
| `service-secret` | A new `CONNECTORS_API_SECRET`, with which the api and the connectors start again | Both restart |
| `connectors-token` | A new api token like the one in use (name, role, environments, duration), given to the connectors; once the api takes it from them, the old one is revoked | The connectors restart. It needs `jq`, and an admin token in a file (`--token-file`, `first-admin-token` by default) |
| `sealing-keys` | A new key pair before the one in use, every stored secret sealed again to it | The api and the connectors restart. Both keys open what is stored until `--finish` |
| `sealing-keys --finish --old-keys-kept` | Removes the old private keys from `.env`, once no stored secret needs them | The connectors restart |
| `backup-key --recipients <file> --add <file>` | One more public key for the next backups, tried before it is written | Nothing stops |
| `backup-key --recipients <file> --remove <key> --backups <folder>` | Stops encrypting to the old one, once the newest backup is encrypted to a key that stays | Nothing stops |
| `sftp-host-keys --prepare`, then `--switch` | New host keys, prepared days before they are used | The gateway restarts at the switch, and partners must take the new keys |
| `sftp-host-keys --forget-previous` | Removes the host keys before the last switch, which `--back` needs: once every partner has taken the new ones, or at once when the old ones leaked | Nothing stops |

After each, copy `.env` to your password manager again: the copy you have no longer opens the
installation.

**Old sealing keys and old backups.** A backup holds the stored secrets as they were sealed on its day.
Keep the old private sealing keys, in the password manager, for as long as you keep the backups made
before the rotation: without them, a restore of one brings back secrets that nothing opens.
`--finish` asks you to say that you did (`--old-keys-kept`).

**A new backup key**, from the start: make the key pair on another machine than the server
([backup](backup.md#the-keys)), copy its public key to the server, `--add` it, make a backup, check
that backup with the new private key where that key is (`verify-backup.sh --identity`), and only then
`--remove` the old one. Keep the old private key as long as the backups made with it.

**An api token of a program** has its own rotation, with a grace period in which both work
([API tokens](operations.md#api-tokens)). Its answer is shown once: if it is lost on the way, the old
token still works until the end of the grace period and cannot be rotated again. Create a new one
with the same role before then, and revoke the one whose secret was lost.

### A rotation that cannot end

A rotation that was under way when the database was lost has nothing to go on from, and a restore does
not start before it ends. Its file in `.rotation/` holds the old and the new secret: move it to a place
that only you read, [restore](backup.md#restore), and then:

| Its file | After the restore |
| --- | --- |
| `database-passwords` | Nothing to do, on a new volume: PostgreSQL starts with the passwords of `.env` |
| `connectors-token` | A backup made before the rotation does not know the new token. Put the old one, after `# old SECRET=`, back in the file of the connectors' token (`intake.token.file` of `connectors.json`), and restart the connectors. `scripts/diagnose.sh` says whether the api takes it: if not, the backup was made during the rotation, and knows the new one, after `SECRET=` |
| `sftp-host-keys` | When the gateway's volume was restored too, nothing is prepared in it any more: begin again with `--prepare`. Otherwise, as the others |
| `sealing-keys-finish` | What is stored is sealed to the old keys again. Put those you kept back in `LIBREDI_SEAL_PRIVATE_KEYS`, after the one in use, before you start the services |
| The others | Move the file back, and run the same command again: it goes on |

Delete the file once the services run.

### New host keys for the SFTP gateway

Every partner has pinned the fingerprint of the gateway's host key: on the day it changes, their
programs refuse to connect until they take the new one. So it is done on a date they know:

1. **Prepare**: `scripts/rotate.sh sftp-host-keys --prepare` makes the new keys and prints their
   fingerprints. The gateway still presents the old ones.
2. **Write to every partner**, by another way than SFTP (an email from the address they know, and a
   call for those who ask), two weeks before:

   > On 12 March at 10:00 (Paris time), the SFTP server edi.example.org, port 2022, changes its host
   > keys. Nothing else changes: same address, same user, same key of yours. From that time, your
   > program will say that the host key changed. Check that it shows one of these fingerprints, and
   > accept it: `SHA256:…` (ED25519), `SHA256:…` (ECDSA), `SHA256:…` (RSA). If it shows another one,
   > do not connect, and call us.

   If the old keys may have leaked, do not wait: say so, switch at once, and ask them not to connect
   before they have the new fingerprint.
3. **Switch**, on that date: `scripts/rotate.sh sftp-host-keys --switch`. It records the new
   fingerprints in `config/sftp-host-keys`, which `scripts/diagnose.sh` compares with what the gateway
   presents. If it does not end, the same command goes on with it, and `--back` undoes it.
4. **Watch who does not come back**: for a week, the partners whose last file is older than usual
   (the console, *Messages*, by partner). `--back` returns to the keys before the switch, for a partner
   that cannot change in time and is worth it.

**The backup signing key.** Make a new one on the server, give its public part to where you
restore and check backups, and make a backup at once: [backup](backup.md#the-keys).

```bash
mv /etc/libredi/backup-signing.key /etc/libredi/backup-signing.key.old
mv /etc/libredi/backup-signing.key.pub /etc/libredi/backup-signing.key.pub.old
ssh-keygen -t ed25519 -N '' -C libredi-backup -f /etc/libredi/backup-signing.key
```

## When something leaks

In every case: **cut first, look second, tell third**. Write down what you saw and did, with the
times, somewhere off the server. The audit log is the api's, on the console's *Audit log* page or
`GET /api/audit` (admin): it is kept in the database, shared by the replicas, and nothing but the
api writes to it (#484). A change that cannot be recorded there is not made, the revocation of a
token and the turning off of a partner included. When the database refuses to write (a full disk),
the api answers with an error: cut by stopping what lets them in instead
(`docker compose stop proxy` for the api and the console, `sftp-gateway` and `connectors` for the
partners), or disable the partner's gateway user.

Data-protection law may oblige you to notify a breach of personal data within a short time: involve
whoever is responsible for that in your organisation as soon as personal data may be involved.

```bash
# The audit log, newest first, a page at a time (nextCursor), as JSON lines:
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" \
  "http://127.0.0.1:8080/api/audit?limit=100" | jq -c '.items[]'
```

### A leaked API token

1. **Revoke it**, or rotate it with no grace period when a program must go on with a new secret:

   ```bash
   curl -s -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" \
     http://127.0.0.1:8080/api/tokens/<id>
   curl -s -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
     -d '{"graceHours":0}' http://127.0.0.1:8080/api/tokens/<id>/rotation
   ```

   The revocation takes effect at once on every api replica.

2. **See what it did**: every entry it made, with `tokenId`:

   ```bash
   curl -s -H "Authorization: Bearer $ADMIN_TOKEN" \
     "http://127.0.0.1:8080/api/audit?tokenId=<id>&limit=100" |
     jq -r '.items[] | "\(.at) \(.action) \(.environment) \(.targetId) \(.outcome)"'
   ```

   Look for `token.create` (tokens it made: revoke them too), `endpoint.update` and
   `endpoint-secret.set` (a destination or a credential changed: check each against what the
   partner gave you), `flow.promote`, `message.replay` and `message.receive` (files it posted).

3. **An admin token**: list every token, and revoke those nobody can account for. Check the
   endpoints of production one by one: host, user, folder.
4. **Tell** the token's user; tell partners only if a file or a destination of theirs was touched.

### A leaked partner credential

**The partner's key to the SFTP gateway** (it tells you its private key leaked, or you see logins
you do not expect):

1. Disable its user, or replace its public key with the new one it sends; either closes its open
   sessions. This takes the gateway's administrator: open its door again as the
   [install guide](install.md) says at the end of step 5 (`SFTPGO_ADMIN_PASSWORD` in `.env` and the
   gateway's part of `compose.override.yaml`), then:

   ```bash
   scripts/sftp-gateway.sh user <username> --disable
   scripts/sftp-gateway.sh user <username> --key new.pub --enable
   ```

   Then close the door again, as the install guide says.

2. List what came in under its name since the leak, and check each file with the partner:

   ```bash
   curl -s -H "Authorization: Bearer $ADMIN_TOKEN" -G http://127.0.0.1:8080/api/messages \
     --data-urlencode environment=production --data-urlencode partnerId=<id> \
     --data-urlencode receivedFrom=2026-12-01T00:00:00Z --data-urlencode limit=100 |
     jq -r '.items[] | "\(.receivedAt) \(.id) \(.state) \(.fileName)"'
   ```

   An interchange whose sender is not one of the partner's identifiers has already failed with
   `SENDER_NOT_PARTNER` ([validation errors](validation-errors.md#sender_not_partner)): check each
   with the partner, which tells an identifier to add from a file that was not its own.

**Your credential to the partner's server** (a password or key Libredi uses to reach its SFTP, FTP
or mail server): ask the partner to change it at once, then store the new one (*Secrets* panel of
the endpoint, or `PUT .../endpoints/<id>/secrets/password`), or change the file or variable that
holds it, and restart the connectors. The partner checks its own server's logs for the window.

### A leaked private sealing key

Alone, the private sealing key opens nothing. With a copy of the database (a dump, or a backup and
its private key), it opens **every stored endpoint secret**. If both may have leaked, treat every
partner credential stored in the console as leaked:

1. Change each one with its partner (above), and store the new values.
2. Rotate the sealing keys
   ([the sealing keys of the secrets](operations.md#the-sealing-keys-of-the-secrets)): a new
   private key first in `LIBREDI_SEAL_PRIVATE_KEYS`, `LIBREDI_SEAL_PUBLIC_KEY` set to what
   `docker compose run --rm --no-deps connectors seal-public-key` prints, restart the api and the
   connectors, `docker compose run --rm connectors rewrap-secrets`, then remove the old private key
   and destroy every copy of it.

The public key is not a secret: a leak of it needs nothing done.

Rotating the key alone is not enough: a copy taken before still opens with the old key.

### A leaked backup key

**The age private key**: whoever has it and a backup reads the database (configuration, messages,
token hashes, the gateway's users) and the archive (partner files). Stored endpoint secrets stay
sealed unless the private sealing key leaked too.

1. Make a new key pair on another machine than the server, put the new public key in
   `backup-recipients.txt` and remove the old one ([backup](backup.md#the-keys)).
2. Make a backup at once, and check it with the new private key (`verify-backup.sh`).
3. Decide, with whoever is responsible for the data, which old backups to keep, and where.
4. Assess what the backups held (partners, periods) and tell those concerned.

**The backup signing key**: someone could make a backup that a restore accepts. Make a new signing
key (above), make a backup at once, and treat backups from the window as untrusted unless you can
check them against checksums kept elsewhere.

### A compromised partner account

Someone sends as the partner, or the partner's own system is compromised.

1. **Stop the intake** from it. Turn the partner off, in the console or with the api
   (`PATCH /api/environments/<env>/partners/<id>` with `{"active": false}`): the api then refuses
   every file of the partner, whichever way it comes, and the connectors leave those files where they
   are ([what is turned off takes no file](operations.md#what-is-turned-off-takes-no-file)).
   To stop one way in only, disable its endpoint (`.../endpoints/<id>` with `{"enabled": false}`).
   Over the SFTP gateway, disable its gateway user too (above), which also closes its open sessions:
   nobody uploads or reads there with its credentials. To stop reaching its servers or its mailbox,
   remove the `poll` of their endpoints from `config/connectors/connectors.json` and restart the
   connectors (`docker compose restart connectors`).
2. **Stop deliveries** to it if what receives them is compromised: remove its outbound endpoints
   from `connectors.json` and restart the connectors. A delivery for an endpoint they no longer have
   goes to the dead-letter queue at once (`UNKNOWN_ENDPOINT`), from which you send it again later
   ([the dead-letter queue](operations.md#the-dead-letter-queue)).
3. **Look**: the messages received from it in the window (above), their states, the
   `SENDER_NOT_PARTNER` and `SENDER_AMBIGUOUS` failures, duplicates and replays; and in the audit
   log, what changed for that partner (`partner.update`, `endpoint.update`, `endpoint-secret.set`).
4. **Tell the partner** what you saw (times, file names and message ids), what you disabled, and
   what you need from it: a new key or password, and which files were really its own. Tell other
   partners only if their data went where it should not have.
5. **Look at what waits** before you turn the partner on again: its files of the window are still in
   the gateway's `in/` folder, in the mailbox or on its server, and come in as soon as it is turned
   on. They have no message yet, so the list of step 3 does not show them. Remove those the partner
   does not recognise.
6. **Start again** with new credentials. Decide message by message whether to process again what
   came in during the window (a replay is a new message linked to the original).

## After an incident

Note what happened, when it was found and what was done; change what let it happen; and review the
[threat model](threat-model.md) with it. Report a weakness of Libredi itself privately, as the
[security policy](../SECURITY.md) says.
