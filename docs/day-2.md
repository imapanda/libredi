# After go-live: the changes that come back

For the person who runs an installation ([install guide](install.md)) once it carries traffic: the
tasks that come back, each as commands to copy and a way to check that it worked. Why things are
so, and what to do when something breaks, is elsewhere: [operations](operations.md), the
[runbook](runbook.md) of the alerts, [troubleshooting](troubleshooting.md). A secret that **leaked**
is another matter: [security operations](security-operations.md#when-something-leaks), at once.

| Task | How often | Stops |
| --- | --- | --- |
| [Rotate an API token](#rotate-an-api-token) | Before it expires: 90 days, unless you ask for more | Nothing |
| [Rotate the connectors' intake token](#rotate-the-connectors-intake-token) | Before it expires: a year, when made as here or in the install guide | The connectors, a few seconds |
| [Change a password or a key of a partner's server](#change-a-password-or-a-key-of-a-partners-server) | When the partner changes it | The connectors, a few seconds |
| [Rotate the sealing keys](#rotate-the-sealing-keys) | Once a year, or when someone who had `.env` leaves | The api and the connectors, a few seconds |
| [Certificates and host keys](#certificates-and-host-keys) | When an alert says so | The connectors, a few seconds |
| [Add a partner](#add-a-partner) | | The connectors, a few seconds |
| [Hold a flow, or everything](#hold-a-flow-or-everything) | When what goes out is wrong | What you choose |
| [Take back a promotion](#take-back-a-promotion) | When a change was wrong | Nothing |
| [Who changed what: the audit log](#who-changed-what-the-audit-log) | | Nothing |
| [One message: find it, get its file, send it again](#one-message-find-it-get-its-file-send-it-again) | | Nothing |
| [One file out of a backup](#one-file-out-of-a-backup) | | Nothing |

Stopping the connectors loses nothing: a file a partner uploads meanwhile waits in `in/.waiting/`,
and their [sweeper](sftp-gateway.md#files-left-in-in) takes it, deliveries wait in their queue, and
the polls go on from where they were.

The commands run on the machine, in the folder of the installation, in one shell, with an admin
token **of your own** ([sign in](install.md#sign-in)) read from a file, so that it is on no command
line (they need `jq`, and `curl` 7.76 or later):

```bash
cd ~/libredi && umask 077                                      # the files below are for you only
api=http://127.0.0.1:8080/api
read -rsp 'Your admin token: ' token && printf 'Authorization: Bearer %s\n' "$token" >.auth; unset token
get() { curl -sf -H @.auth "$api/$1"; }
send() { curl -sS --fail-with-body -X "$1" -H @.auth -H 'content-type: application/json' -d "$3" "$api/$2"; }
get auth/me | jq -c '{name, role, environments, expiresAt}'    # the token works, and until when
```

At the end: `rm .auth`.

## Rotate an API token

In the console: *API tokens*, *Replace*, which leaves 24 hours to the old one and gives the new one
as many days as it had. By command, you choose both.

The new token has the name, the role and the environments of the old one, and a secret and **an end
of its own**: `expiresInDays` from today (3650 at most), and 90 days when you do not give it, however
long the old one was made for. The old one goes on working for the hours you give (24 here, 168 at
most), so that its program takes the new one without a gap.

```bash
get tokens | jq -r '.items[] | select(.revokedAt == null) | "\(.expiresAt) \(.id) \(.role) \(.name) \(if .retiresAt then "replaced, works until \(.retiresAt)" else "" end)"' | sort
```

```bash
id=0123456789abcdef                       # the one to rotate, from the list
send POST "tokens/$id/rotation" '{"graceHours":24,"expiresInDays":90}' | jq -er .secret >new-token
```

Give `new-token` to its program or its person, by a channel you trust, then delete the file.
**Check**: run the list again: it has both, the old one *replaced* until the hours you gave are over,
as the console's *API tokens* page says too.

## Rotate the connectors' intake token

The token in `config/secrets/intake-token`, with which the connectors record every file they
receive. **When it expires, nothing comes in any more**: put its date in your calendar
(`get tokens` above shows it). With the [monitoring](monitoring.md), the alert
`LibrediApiTokenExpiring` says it 14 days before, for this token and for any other.

```bash
id=$(get tokens | jq -er '[.items[] | select(.name == "connectors intake" and .revokedAt == null
  and .retiresAt == null)][0].id')
send POST "tokens/$id/rotation" '{"graceHours":24,"expiresInDays":365}' |
  jq -er .secret >config/secrets/intake-token.new &&
  mv config/secrets/intake-token.new config/secrets/intake-token
docker compose restart connectors
docker compose logs --tail 20 connectors
```

**Check**: send one file the way a test partner does, and see its message in the console; the log
has no `error` line; `get tokens` has the new end.

**Expired or revoked**, a token cannot be rotated any more (the answer is a 409): make a new one with
the name, the role and the environments of the last. The files that came meanwhile wait where they
are, on the gateway, the partner's server or in the mailbox, and are taken within minutes (the
connectors of 1.0.0-rc.1 set them aside: [take them
back](troubleshooting.md#a-file-that-never-became-a-message)).

```bash
send POST tokens "$(get tokens | jq -ec '[.items[] | select(.name == "connectors intake")]
  | max_by(.createdAt) | {name, role, environments, expiresInDays: 365}')" |
  jq -er .secret >config/secrets/intake-token.new &&
  mv config/secrets/intake-token.new config/secrets/intake-token
docker compose restart connectors
docker compose logs --tail 20 connectors
```

## Change a password or a key of a partner's server

A secret stored in the console (`{"stored": "password"}` in the endpoint's entry of
`connectors.json`): *Endpoints*, *Secrets* of the endpoint, store the new value. A secret in a file
of `config/secrets/`: replace the file, mode 600. Either way, the connectors read it when they
start:

```bash
docker compose restart connectors
docker compose logs --tail 20 connectors
```

**Check**: *Endpoints*, *Test the connection*. Deliveries that failed with the old password are in
the dead-letter queue: [send them again](operations.md#the-dead-letter-queue).

A **partner's own key to your SFTP gateway** is its user in SFTPGo: [a leaked partner
credential](security-operations.md#a-leaked-partner-credential) has the commands, for a planned
change too.

## Rotate the sealing keys

The private keys that open the endpoints' stored secrets are in `.env`. A new one goes first, the
stored values are sealed again to it, then the old one goes. Stopped at any line, it can be taken up
again: until the last block, both keys are in `.env`, and every secret opens with one of them.

```bash
set_env() { umask 077; grep -q "^$1=" .env && KEY=$1 VALUE=$2 awk 'index($0, ENVIRON["KEY"] "=") == 1 {
  print ENVIRON["KEY"] "=" ENVIRON["VALUE"]; next } { print }' .env >.env.new && mv .env.new .env; }
keys=$(sed -n 's/^LIBREDI_SEAL_PRIVATE_KEYS=//p' .env)
set_env LIBREDI_SEAL_PRIVATE_KEYS "$(date +%Y-%m-%d-%H%M%S):$(head -c 32 /dev/urandom | base64),$keys"
public=$(docker compose run --rm --no-deps -T connectors seal-public-key | cut -d= -f2-)
[ -n "$public" ] && set_env LIBREDI_SEAL_PUBLIC_KEY "$public" &&
  docker compose up --detach --wait api connectors &&
  docker compose run --rm connectors rewrap-secrets
```

`rewrap-secrets` says how many it sealed again: run it until it says none. Copy the new private key,
the first of `LIBREDI_SEAL_PRIVATE_KEYS` in `.env`, where the old one is kept (a password manager,
and paper). **Then** remove the old one from `.env`:

```bash
set_env LIBREDI_SEAL_PRIVATE_KEYS "$(sed -n 's/^LIBREDI_SEAL_PRIVATE_KEYS=\([^,]*\).*/\1/p' .env)"
docker compose up --detach --wait connectors
```

**Check**: the connectors start (they stop on a secret that no key opens), and *Endpoints*,
*Secrets* names the new key for each. Keep the old private key with the backups made before today:
their secrets open with it only.

## Certificates and host keys

- **Your own certificate** (`--domain`) is renewed by Caddy, about a month before it ends. Check
  that it was, from any machine:

  ```bash
  echo | openssl s_client -connect edi.example.org:443 -servername edi.example.org 2>/dev/null |
    openssl x509 -noout -enddate
  ```

- **A partner's certificate or host key**: the connectors check them every 12 hours and alert
  before the end and on a change. What to do for each, and how to confirm a changed key with the
  partner first: [a certificate or a host key](operations.md#a-certificate-or-a-host-key).
- **Your gateway's host keys** never change by themselves: partners pin them. They are in the
  backups.

## Add a partner

In this order; each step is a page of its own:

1. Its specification, mapping and fixtures, on files: [onboarding a partner](partner-onboarding.md)
   1 to 6, from a [starting flow](starting-flows.md).
2. In `test`: the partner with **the identifier its interchanges give as sender**, its endpoint,
   its account on the gateway or its server in `connectors.json`:
   [another partner over SFTP](install.md#first-partner-over-sftp), or
   [email and other transports](install.md#email-and-webhooks).
3. The flow imported in `test`, a test file through it, then its promotion:
   [onboarding](partner-onboarding.md#7-put-it-in-test-and-promote-it).
4. In `production`: the same partner and endpoints, its real account, and the address of the
   partner opened in the firewall.
5. `scripts/check-go-live.sh --backups /backups`: no new problem.

## Hold a flow, or everything

No switch holds one flow alone yet
([#782](https://github.com/imapanda/libredi/issues/782)). What holds the files, and loses none:

**Everything, now.** Nothing is mapped and nothing leaves. The files that partners and the ERP send
wait where they put them, and those the api had taken wait in their queues:

```bash
docker compose stop worker connectors
```

`docker compose up --detach --wait` takes it up again where it was. The alert `LibrediServiceDown`
fires meanwhile.

**One flow: turn off the endpoint it starts from**, in the console (*Endpoints*, *Change*), or with
`PATCH /api/environments/<env>/endpoints/<id>` and `{"enabled": false}`. Its files wait where they
are (the partner's server, the mailbox, the gateway's `in/` folder, the drop folder), nothing alerts,
and they come in once the endpoint is turned on again. What was received before goes on to its end.
Every flow that starts from this endpoint waits with it, and of the files that a partner sends under
one same name, only the last is kept
([what is turned off takes no file](operations.md#what-is-turned-off-takes-no-file)).

**Do not disable the flow** to hold its files: those that arrive meanwhile fail without a flow, and
you have to replay each of them.

## Take back a promotion

Nothing keeps the flow that a promotion replaced: the audit log has the versions of its mappings, and
not its ERP format, its envelope or its endpoints
([#782](https://github.com/imapanda/libredi/issues/782)). So **keep the folder of each flow in a Git
repository of your own**, and mark the commit of each promotion. To go back, import that commit into
test and promote it, as any change
([partner onboarding](partner-onboarding.md#7-put-it-in-test-and-promote-it)):

```bash
git -C flows checkout promoted-2027-01-15 -- retailer-orders      # the mark of the last good one
LIBREDI_API_TOKEN="$(cat ~/libredi-admin-token)" pnpm --filter @libredi/cli libredi flow import \
  "$PWD/flows/retailer-orders/flow.yaml" --api http://127.0.0.1:8080/api \
  --partner 'Sample Retail' --source retailer-sftp --destination erp-orders
```

The command says which version of each mapping it took again or made. Hold the flow first when it does
harm meanwhile (above), and [send again](#one-message-find-it-get-its-file-send-it-again) what it
delivered wrong, once whoever received it knows.

## Who changed what: the audit log

The console has it (*Audit log*, for an administrator). The same by command, newest first, 100 at a
time (`nextCursor` of an answer, given as `cursor`, is the next page):

```bash
get 'audit?limit=100' |
  jq -r '.items[] | "\(.at) \(.tokenName) \(.action) \(.environment // "-") \(.targetType) \(.targetId) \(.outcome)"'
```

`action` (`endpoint.update`, `flow.promote`, `token.create`…), `environment`, `tokenId` and `via`
(`mcp`: an assistant) narrow it: `get 'audit?action=flow.promote&environment=production'`.

Entries that the worker and the database write (`retention.apply`, `message.duplicate-interchange`,
`message.sender-refused`…) are in the table only:

```bash
docker compose exec postgres psql -U libredi -d libredi -c \
  "SELECT at, actor, action, entity_type, entity_id, details FROM api.audit_log ORDER BY id DESC LIMIT 50;"
```

## One message: find it, get its file, send it again

In the console: *Messages*, with its filters, and everything below is on the message's page. By
command:

```bash
get 'messages?environment=production&q=po-0100&limit=20' |
  jq -r '.items[] | "\(.receivedAt) \(.id) \(.direction) \(.state) \(.fileName)"'
```

Its file, as it was received, checked against its SHA-256 on the way out:

```bash
id=01900000-0000-7000-8000-000000000042      # the message, from the list
get "messages/$id/content" >message.edi
```

**Send it again** is a *replay*: a new message from the same file, with the mapping versions its flow
runs now, linked to the first one. Fix what made it fail before. A message `delivered` is
delivered **again**: the ERP or the partner gets it twice, and the api answers 409 until you ask for
it (`-d '{"deliverAgain":true}'`). A `duplicate` is replayed only when somebody has seen that its
orders are new (`-d '{"newOrders":true}'`,
[interchanges received again](operations.md#interchanges-received-again)). In `production` it takes
an admin.

```bash
curl -sS --fail-with-body -X POST -H @.auth -H 'content-type: application/json' \
  -H "Idempotency-Key: replay-$id-1" -d '{}' "$api/environments/production/messages/$id/replay" |
  jq -c '{id, state, replayOf}'
```

The key makes this command, run twice, give the same replay: change it (`-2`) to replay again on
purpose, after another fix. **Check**: the new message goes to `delivered` ([a failed
message](operations.md#a-failed-message-and-replay) says what to do when it does not).

## One file out of a backup

A file that the installation no longer has (retention removed it, or its object is damaged), from a
backup, without restoring it. Where the age private key is ([the keys](backup.md#the-keys)), never on
the server, in the folder of one backup:

```bash
image=ghcr.io/imapanda/libredi-postgres:1.0.0-rc.1             # LIBREDI_VERSION of the server's .env
key=~/libredi-backup.key
unseal() { docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$PWD:/backup:ro" \
  --volume "$key:/key:ro" --entrypoint sh "$image" -c "age -d -i /key /backup/$1 | $2"; }
unseal database.dump.age 'pg_restore --data-only --schema=api --table=messages -f -' | grep 'po-0100'
```

Each line is a message, with its SHA-256 after `\\x`. Its file is the object of that name:

```bash
sha=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef                # 64 digits
unseal archive.tar.age "tar -xO objects/$(echo $sha | cut -c1-2)/$(echo $sha | cut -c3-4)/$sha" >message.edi
sha256sum message.edi                                                               # the same 64 digits
```

To process it again, give it to the endpoint it came through (the partner's `in/` folder, say), or
post it as a file of its partner
([who may send a file as a partner](development.md#who-may-send-a-file-as-a-partner)). An object that
is missing or damaged in the archive, for a message that the database still has, goes back in its
place, `data/archive/objects/ab/cd/<sha>` (mode 440, the user of the services): every read checks it.
