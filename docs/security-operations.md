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
| Bootstrap token `LIBREDI_ADMIN_TOKEN` | `.env`, until the first admin token is created with it (24 h at most) | The installer | No | `scripts/new-admin-token.sh`, then `docker compose up --detach api` |
| Service secret `CONNECTORS_API_SECRET` | `.env`; the api and the connectors read it | The operators | Password manager | Set a new one |
| Database passwords (`POSTGRES_PASSWORD`, `LIBREDI_*_DB_PASSWORD`, `SFTPGO_DB_PASSWORD`) | `.env` | The operators | Password manager | Set new ones |
| Files of `config/secrets/` (the intake token, the SFTP gateway's hook password, the sweeper's API key, endpoint passwords given by file) | The server, mounted read-only into the services | The operators | Password manager | Make new ones, as [install](install.md) does |
| SFTP gateway admin (`SFTPGO_ADMIN_PASSWORD`) | Password manager; in `.env` only while you administer the gateway | The operators | Password manager | Reset it in SFTPGo's database |
| Partners' SSH public keys | The SFTP gateway's database (in the backups) | Not a secret; the private keys stay with each partner | | The partner sends it again |
| The gateway's SSH host keys | The `sftpgo-keys` volume (in the backups) | The server | The backups | Partners must accept the new fingerprint |
| Endpoint secrets stored in the console (`{"stored": …}`) | The database, sealed | Nobody reads them back; only the connectors open them | No: entered again from the partner | Entered again |
| TLS certificate of the domain | The `caddy-data` volume; Caddy renews it | The server | No | Caddy obtains a new one |

What is **not** a key to keep: the signatures of the published images and release files are made
without a long-lived key (cosign keyless, from the release workflow); you check them with the
commands of the [release checklist](release-checklist.md) and [CI/CD](ci-cd.md).

The private sealing keys and the backup private key are the two that matter most. With the private
sealing keys and a copy of the database (a dump, a backup and its key), every stored endpoint secret
opens. With the backup private key and a backup, the whole database and archive can be read. Keep
them apart from each other and from the backups. The api holds only the public sealing key: it
cannot open what it stores (#509).

## When to change what

| What | When | How |
| --- | --- | --- |
| API tokens | Before they expire (90 days by default); at once when a holder leaves or a secret may have leaked | Rotation with a grace period, or revocation ([API tokens](operations.md#api-tokens)) |
| Sealing keys | Once a year; at once when someone who had `.env` leaves, or the private key may have leaked | New private key first, the api's public key to match, restart, `rewrap-secrets`, then remove the old key ([the sealing keys of the secrets](operations.md#the-sealing-keys-of-the-secrets)) |
| Backup private key | When a holder leaves; once a year | Add the new public key to `backup-recipients.txt`, keep the old private key while backups made with it are kept ([backup](backup.md#the-keys)) |
| Backup signing key | When the server is rebuilt or may be compromised | Below |
| `CONNECTORS_API_SECRET`, database passwords | When someone who had `.env` leaves | Below (the owner's and the gateway's in the database first) |
| Partners' SSH keys | When the partner renews its key | Replace the user's `public_keys` in the gateway |
| Gateway host keys | Only when they may be compromised | New keys, and the new fingerprint to every partner first |

Every week, list the tokens that expire within 30 days ([API tokens](operations.md#api-tokens) has
the command) and rotate them.

**The service secret and the database passwords.** Set a new value in `.env` and restart: the
`migrate` service sets the services' login passwords again at every start, and the api and the
connectors read `CONNECTORS_API_SECRET` together.

```bash
cd /srv/libredi
umask 077
new=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
# Edit .env with your editor and put $new in CONNECTORS_API_SECRET (or LIBREDI_API_DB_PASSWORD…).
docker compose up --detach --wait
```

The owner's `POSTGRES_PASSWORD` and the gateway's `SFTPGO_DB_PASSWORD` are set in the database
when it is created, not at each start: change each in the database first, then in `.env`.

```bash
docker compose exec postgres psql -U libredi -d libredi -c '\password libredi'
docker compose exec postgres psql -U libredi -d libredi -c '\password sftpgo'
# then the same values in POSTGRES_PASSWORD and SFTPGO_DB_PASSWORD of .env, and:
docker compose up --detach --wait
```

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
`GET /api/audit` (admin): it is kept in the database, shared by the replicas, and lists what the
api recorded (#484). The worker and the database write entries of their own in the same table
(`retention.apply`, `message.legal-hold`, `message.duplicate-interchange`), which only a query
of `api.audit_log` shows. Data-protection law may oblige you to notify a breach of personal data
within a short time: involve whoever is responsible for that in your organisation as soon as
personal data may be involved.

The commands below read your admin token from `.auth`, a file only you can read (`rm .auth` at the
end): on a command line, every user of the machine would see it.

```bash
(umask 077; rm -f .auth; read -rsp 'Admin token: ' t; printf 'Authorization: Bearer %s\n' "$t" >.auth)
# The audit log, newest first, a page at a time (nextCursor), as JSON lines:
curl -s -H @.auth \
  "http://127.0.0.1:8080/api/audit?limit=100" | jq -c '.items[]'
```

### A leaked API token

1. **Revoke it**, or rotate it with no grace period when a program must go on with a new secret (the
   new one lasts `expiresInDays`, 90 when it is not given; the connectors' own takes 365):

   ```bash
   curl -s -X DELETE -H @.auth \
     http://127.0.0.1:8080/api/tokens/<id>
   curl -s -H @.auth -H 'content-type: application/json' \
     -d '{"graceHours":0,"expiresInDays":90}' http://127.0.0.1:8080/api/tokens/<id>/rotation
   ```

   The revocation takes effect at once on every api replica.

2. **See what it did**: every entry it made, with `tokenId`:

   ```bash
   curl -s -H @.auth \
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

1. Disable its user, or replace its public key with the new one it sends. This takes an SFTPGo
   admin token: open the administrator's door again as the [install guide](install.md) says at the
   end of step 5 (`SFTPGO_ADMIN_PASSWORD` in `.env` and the gateway's part of
   `compose.override.yaml`), and get a token as its step 4 does (it expires: get a new one when a
   call answers 401). SFTPGo's `PUT` replaces the whole user, so read it, change it and write it
   back:

   ```bash
   sftpgo=http://127.0.0.1:8090/api/v2
   user() { curl -sf -H @.sftpgo-auth "$sftpgo/users/$1"; }
   put() { curl -sf -X PUT -H @.sftpgo-auth -H 'content-type: application/json' -d @- \
     "$sftpgo/users/$1"; }
   user <username> | jq '.status = 0' | put <username>                       # disabled
   user <username> | jq --arg key "$(cat new.pub)" '.status = 1 | .public_keys = [$key]' |
     put <username>                                                           # new key
   ```

   Then close the door again, as the install guide says.

2. List what came in under its name since the leak, and check each file with the partner:

   ```bash
   curl -s -H @.auth -G http://127.0.0.1:8080/api/messages \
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
sealed unless the private sealing key leaked too. The backup also holds the gateway's private
SSH host keys (make new ones, and tell the partners first), the password verifiers of the
database roles (set new passwords, above), and, in a backup made with `--config-secrets`, the
files of `config/secrets/` and `config/alertmanager/`: change those too.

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

1. **Stop the intake** from it. Over the SFTP gateway, disable its gateway user (above), and the
   endpoint of the api its uploads are recorded through, when `sftpGateway.endpoints` of
   `connectors.json` gives its user one (below). Without `endpoints`, every user goes through the
   one endpoint `sftp-gateway`: disabling it stops them all. From its servers or mailbox, remove the
   `poll` of the endpoints that reach them from `config/connectors/connectors.json` and restart the
   connectors (`docker compose restart connectors`), and disable those endpoints in the api
   (`PATCH /api/environments/<env>/endpoints/<id>` with `{"enabled": false}`, or the console),
   which then refuses a polled file that names them.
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
5. **Start again** with new credentials. Decide message by message whether to process again what
   came in during the window (a replay is a new message linked to the original).

## After an incident

Note what happened, when it was found and what was done; change what let it happen; and review the
[threat model](threat-model.md) with it. Report a weakness of Libredi itself privately, as the
[security policy](../SECURITY.md) says.
