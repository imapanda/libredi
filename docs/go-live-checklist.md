# Go-live checklist

What must hold before real partner traffic reaches a Libredi installation: the partners' files,
the ERP's, the acknowledgements. After the [shadow pilot](pilot-exit-criteria.md), on the machine
that will carry the traffic, installed with the [install guide](install.md).

Most items are checked by one command, on the machine itself, from the folder of the installation:

```bash
scripts/check-go-live.sh --backups /backups
```

It runs [`scripts/check-stack.sh`](operations.md#is-my-install-healthy), then checks each item
below, and prints `ok`, `note` or `PROBLEM` for each, then the items that only a person can
confirm, as boxes to tick. It changes nothing (its queries are read-only), and prints names,
identifiers (a partner's, a sender's) and counts: never a secret, nor what a file holds. It exits 1
while a problem remains.

**Go live** when it ends with `OK: no problem found`, every box is ticked, and the record of the
go-live is written ([below](#the-record-of-the-go-live)).

| # | Item | What the command checks | By hand |
| --- | --- | --- | --- |
| 1 | [The stack](#1-the-stack) | `check-stack.sh`: services, database, queues, messages, scheduler, alerts that fire, backups; then that shadow mode is off | |
| 2 | [DNS, HTTPS and published ports](#2-dns-https-and-published-ports) | The domain of `.env` resolves, answers over HTTPS with a trusted certificate, sends HSTS, sends HTTP to HTTPS; no other port published on every address | A front of your own, without `--domain`; the cloud's firewall |
| 3 | [Keys kept apart](#3-keys-kept-apart) | The sealing key pair of the endpoints' secrets set (a leftover `LIBREDI_MASTER_KEYS` is a note); `.env` and the token and secret files readable by their owner only; no age private key in the installation, `/etc/libredi`, your home folder or the backups; the newest backup encrypted and signed | Where the sealing keys, the age private key and the signing key's public half are kept |
| 4 | [Backups](#4-backups) | A backup within 26 hours, scheduled; one restored as a check within 8 days, when its figure is on the machine | A restore checked where the private key is |
| 5 | [Alerts](#5-alerts) | Channels for production, not the example's; alerts delivered; none that failed in 7 days | One alert received on each channel |
| 6 | [Partners, flows and tokens](#6-partners-flows-and-tokens) | Every partner's identifiers (`SENDER_NOT_PARTNER`); flows enabled in production; no flow folders left in `.env`; the files of each partner that is live recorded in production; tokens that expire within 30 days, long-lived admin tokens, the first admin token still active | |
| 7 | [SFTP gateway](#7-sftp-gateway) | Each user: keys only, a session limit, no file of `in/` overwritten; the rules of this version; the sweeper set, with its key and its account, and what its last sweep met; the admin API on the machine only, and closed | Host key fingerprints given |
| 8 | [Retention](#8-retention) | `LIBREDI_RETENTION_APPLY` of `.env`, when set | What is kept, and for how long, agreed |
| 9 | [Upgrades and access](#9-upgrades-and-access) | Installed with `install.sh`; token files the install left (`first-admin-token`, `.auth`, and the `.sftpgo-auth` of earlier guides) | An upgrade from the previous release tried on a copy |

## 1. The stack

Every service running and healthy, the migrations applied, the queues drained, no failed or stuck
message, the alert sweeps on time, no alert that fires, a recent backup: what
[`scripts/check-stack.sh`](operations.md#is-my-install-healthy) checks every day. Its lines are
shown under this item, and its problems count here, except the failed or stuck messages of
`test`, which are notes: trying files that fail is what test is for. Fix them first: the other
items assume a healthy stack.

[Shadow mode](pilot.md#shadow-mode) must be off, in `COMPOSE_FILE` and in `connectors.json`: a
machine that ran the pilot with it shows every message `delivered`, and sends none.

Every container runs as `compose.yaml` sets it: not root, read-only, without capabilities, within
limits ([how the containers run](operations.md#how-the-containers-run)). CI checks `compose.yaml`
only: read your `compose.override.yaml` for a `user`, `read_only`, `cap_add` or mount it changes.

## 2. DNS, HTTPS and published ports

With `install.sh --domain` (`LIBREDI_DOMAIN` in `.env`), the command checks from the machine that
the name resolves, that `https://<domain>/api/healthz` answers with a certificate the machine
trusts (Let's Encrypt's), that HSTS is sent, and that `http://<domain>/` is redirected to HTTPS
(port 80 also serves Let's Encrypt's challenge). See [DNS and HTTPS](install.md#dns-and-https) and
[before exposing the stack](operations.md#before-exposing-the-stack), which also has the checks of
the TLS versions.

A machine that cannot reach its own public address (some networks do not loop back) fails here
while the outside succeeds: run the `curl` of [before exposing the
stack](operations.md#before-exposing-the-stack) from another machine, and tick it by hand. Without
`--domain`, a front of your own (a tunnel, a reverse proxy) publishes the stack: its HTTPS is
yours to check, as a box to tick, with the client's address it passes in `X-Forwarded-For`.

**Published ports**: Docker publishes a port past the host's own firewall (ufw, iptables). On
every address, only HTTPS (`proxy-tls`, 80 and 443) and the SFTP gateway's port are for the
outside; any other service published there is a problem, to bind to `127.0.0.1` in `.env`. The
SFTP port is a note: open it to the partners' addresses only, in the cloud's firewall (security
group), which is a box to tick.

## 3. Keys kept apart

Three keys must survive the loss of the machine, and the first two must not be on it:

| Key | Where it lives | Without it |
| --- | --- | --- |
| The **private sealing keys** of the endpoints' secrets, `LIBREDI_SEAL_PRIVATE_KEYS` of `.env` | `.env`, and a copy apart from the machine and from its backups (a password manager) | The stored passwords, keys and webhook secrets of the endpoints cannot be opened: enter them all again ([sealing keys](operations.md#the-sealing-keys-of-the-secrets)) |
| The **age private key** of the backups | Never on the machine: a password manager, and on paper in a safe | No backup can be restored ([the keys](backup.md#the-keys)) |
| The **signing key** of the backups, `backup-signing.key` | On the machine; its public half, `backup-signing.key.pub`, beside the age private key | A restore cannot tell a backup of yours from a forged one |

The command checks that both halves of the sealing key pair are set (`LIBREDI_MASTER_KEYS`, no
longer read, left in `.env` is a note: destroy it once every secret stored with it is stored again),
that `.env` and the files of tokens and secrets (`config/secrets/`, `first-admin-token`, `.auth`,
`.sftpgo-auth`) are readable by their owner only (mode 600), that no small file of the installation,
of `/etc/libredi`, of your home folder (three levels down) or of the backups folder holds an age
private key (it names the file, never what it holds), and, with `--backups`, that the newest backup
is encrypted (`--recipients`) and signed (`--sign-key`), as its `backup.txt` says:
`verify-backup.sh` is what checks the signature. Where the copies are kept is a box to tick. Keep
the sealing keys and the age private key in two entries of the password manager, each shared only
with who needs it: together they open the backups and the secrets in them. The signing key stays on
the machine by design: whoever controls the machine can sign a backup, but then holds the database
already. Every other secret of the installation, where it lives and who holds it: [key
custody](security-operations.md#key-custody).

## 4. Backups

A backup every night, copied off the machine, and one of them **restored** as a check: a backup
never restored is a hope. The command finds the last backup (from `--backups`, or the figures of
`backup.sh --metrics`), checks that the crontab of the user runs `backup.sh`, and finds the last
check of a backup when `verify-backup.sh --metrics` writes its figure on this machine. The check
runs where the private key is, another machine than this one: then it is a box to tick, after
running there

```bash
scripts/verify-backup.sh /backups/libredi-2030-10-15 --signer backup-signing.key.pub \
  --identity libredi-backup.key
```

and scheduling it every week ([schedule](backup.md#schedule), [verify](backup.md#verify)).

Know, too, how this machine is rebuilt from its backups: [disaster recovery](disaster-recovery.md)
says what to keep off the machine and the steps on a new one, drilled and timed.

## 5. Alerts

Someone must hear of a failed message, the day it fails. The settings of `production` are in one
of two places ([alerts](operations.md#alerts)): saved on the console's *Alerts* page
(`api.alert_settings`), which then takes the place of the file's entry, even with no channel; or
else in `config/alerts/alerts.json`. The command checks the one the worker uses: channels for
`production`, and none left at the example's addresses. In the database it counts the alerts
delivered and those of the last 7 days that were not (`worker.alert_sends`): an alert that was not
delivered is a problem of its channel's endpoint.

**One alert, end to end, on each channel**, before real traffic; whether it reached every channel
is the box to tick. With settings saved on the console, *Send a test alert* on the *Alerts* page of
`production`: within a minute the worker sends it to each channel and logs `test alert sent` (a
test alert is not counted in `worker.alert_sends`). With the file, give `test` the same channels in
`alerts.json`, restart the worker (`docker compose up --detach worker`), and make one message of
`test` fail, for example a file that is not EDIFACT sent the way the test partner's files come.
Within two minutes each channel receives the alert, and the command then counts it as delivered.
Take the channels of `test` out again if you want no alert from test.

With the [monitoring overlay](monitoring.md) (`compose.monitoring.yaml`), `check-stack.sh`
checks that its receivers are not the example's, and a box asks for a test alert received by each
receiver ([testing the receivers](monitoring.md#testing-the-receivers)) and for the heartbeat seen
from outside. Without it, nothing tells you when the machine itself stops: a box asks for a watch
from outside, the overlay's [dead man's switch](monitoring.md#the-dead-mans-switch) or one of your
own.

## 6. Partners, flows and tokens

- **Each partner's identifiers**: an inbound file whose sender (UNB) is not one of the identifiers
  of the partner of its endpoint is refused (`SENDER_NOT_PARTNER`). The command runs
  [`scripts/upgrade-checks/senders.sql`](../scripts/upgrade-checks/senders.sql), read-only: a
  partner of production without identifiers, or a sender of the last 90 days that is none of them,
  is a problem; in test, a note.
- **The flows of production**: the worker runs the flows that the api stores in production, which
  reach it by promotion only ([partner onboarding](partner-onboarding.md)). The worker no longer
  reads flow folders: `LIBREDI_FLOW_FOLDERS` or `LIBREDI_FLOWS_DIR` left in `.env` is a note,
  their flows to import first ([upgrades](upgrades.md#flows-from-files-to-the-database-452)).
  The command counts the flows enabled in production: none is a problem.
- **The numbers of the interchanges**: a partner that received interchanges from another EDI
  provider refuses a number that it has already. Set its next number in production before the first
  interchange leaves, after the provider's last one ([numbers of the
  interchanges](console.md#numbers-of-the-interchanges)): a box to tick, as only you know what the
  provider sent. The command names the partners of production that nobody set a number for, whose
  first interchange would be number 1, as notes: set 1 for one that received none. A partner whose
  next number no longer fits is a problem: nothing leaves for it.
- **Where the files go**: each endpoint that polls, and each user of the SFTP gateway, records its
  files in an environment: its own (`environment`, `sftpGateway.environments`), or else
  `intake.environment` ([connectors](connectors.md#environments)). The command lists them by
  environment. A partner with a flow enabled in production whose files all go to test is a problem:
  they would never reach the ERP. So is a source whose partner belongs to the other environment: the
  api refuses its files. Leave `intake.environment` at `test`, and name `production` for what is live:
  a partner added later then starts in test.
- **Tokens** ([API tokens](operations.md#api-tokens)): one that expires within 30 days is a note
  (when the connectors' intake token expires, the files wait at their source, and
  `LibrediIntakeRefused` fires); so is an admin token that lasts
  more than 90 days, or never expires, since the console and the MCP server are reachable on the
  domain: admin tokens for people are better short; and so is the first admin token of
  `install.sh` while it is active.

## 7. SFTP gateway

When the stack runs the gateway (`install.sh --sftp`), the command reads its users (SFTPGo's
database, read-only):

- **Keys only**: a user that can log in with a password is a problem: a password can be guessed,
  a key cannot; partners log in with their public key
  ([first partner over SFTP](install.md#first-partner-over-sftp)). A user with a password logs in
  with it over SFTP unless `filters.denied_login_methods` denies `keyboard-interactive`, which asks
  for the same password, as well as `password-over-SSH` (or `password`): checked on SFTPGo v2.7.6. A
  partner that truly cannot stays a problem here: write the exception and its reason in the
  record of the go-live.
- **A session limit**: `max_sessions` of each user (2 is enough for most partners); none is a
  problem. A user without `filters.allowed_ip` is a note: set the partner's addresses when it
  gives them. A user allowed `*`, `delete`, `create_symlinks`, `chmod`, `chown` or `chtimes` is a
  note: no more than the partner needs
  ([partners kept apart](sftp-gateway.md#partners-kept-apart)).
- **No file replaced**: a user that may `overwrite` in `in/` is a problem: its next file of the same
  name replaces one that nobody took yet, and that order is lost (#661). `scripts/sftp-gateway.sh
  user <name>` gives the user its permissions again. A user that may make folders in `in/` is a note:
  nothing looks for files there.
- **The rules** of the gateway are in SFTPGo's database, which an upgrade does not change: when they
  are not those of this version, it is a problem, and `scripts/sftp-gateway.sh rules` updates them.
- **The disk**: a user without a quota, or that may send files of any size, and files of
  `in/.processed/` that nothing deletes are notes; a quota with nothing that deletes them is a
  problem, since it ends full ([the gateway's disk](sftp-gateway.md#the-gateways-disk)).
- **The sweeper** (`sftpGateway.sweep` of `connectors.json`) sends again a file whose call of the
  upload hook failed; without it, such a file waits unseen, while the partner believes it delivered.
  Missing is a problem, as are its API key missing from `config/secrets/`, its
  [account](sftp-gateway.md#the-sweepers-account) missing from the gateway, and a user whose home
  folder is not where the account looks. Without an account, which is a note, the sweeper acts as
  each user, and a user that does not let it in is a problem: without `filters.allow_api_key_auth`,
  denying the login method `password` (which SFTPGo applies to API keys too), or without `list`,
  `download`, `rename_files` (or `rename`) and `create_dirs` on `/in`. The command also asks the
  connectors how their last sweep went: a user it could not look at is a problem. The sweeper looks
  at the users of `sftpGateway.partners`, `sftpGateway.endpoints` and `sweep.users`: an active user
  of the gateway that is in none of them is a problem too.
- **The web admin** of SFTPGo is off: on, it is a problem, since a gateway without an administrator
  gives the account to whoever asks first. The names of the administrators are a box to tick: one
  that is not yours has the gateway ([the administrator](sftp-gateway.md#the-administrator)).
- **The admin API** stays on `127.0.0.1`: published elsewhere, it is a problem, checked even when
  PostgreSQL does not answer. Close it when you are done, as the install guide says:
  `SFTPGO_ADMIN_PASSWORD` still in `.env` is a note.

Settings that a user takes from an SFTPGo group are not read: give them to the user. The
fingerprint of the host key given to each partner is a box to tick, and so is the firewall in
front of the port (item 2, [network exposure](sftp-gateway.md#network-exposure)).

## 8. Retention

Libredi keeps every message and every file until a retention policy runs
([what is kept](operations.md#what-is-kept-and-for-how-long)). How long the business must keep
them, and how long it may, is a decision to take with the business before real data comes in, and
a box to tick. The command shows `LIBREDI_RETENTION_APPLY` of
`.env` once it is set.

## 9. Upgrades and access

- **Upgrades**: installed with `install.sh`, the machine upgrades with
  `install.sh --upgrade` ([upgrades](install.md#upgrades)). Before real traffic, try an upgrade
  from the previous release on a copy of the machine (a restored backup on another one), with its
  way back: a box to tick.
- **The first admin token**, which `install.sh` wrote to `first-admin-token`: once an admin has a
  token of their own (console, *API tokens*), revoke it there and remove the file
  ([sign in](install.md#sign-in)). The command notes the file while it is there, and the token
  while it is active; likewise `.auth`, which the install guide's commands write, and
  `.sftpgo-auth`, which those of earlier versions wrote. `LIBREDI_ADMIN_TOKEN`, the bootstrap token
  of `.env`, stops working once an admin token exists: still set, it is a note, to empty
  ([key custody](security-operations.md#key-custody)).
- **The images**: run by the digests whose signatures `install.sh` checked
  ([signatures](install.md#signatures)). The command reads the digests in `.env`: an image without
  one, after `--skip-signatures` or an install by an earlier `install.sh`, is a problem to fix.

## The record of the go-live

Kept by the founder, apart from the repository and from the machine (it may name partners): the
date and time, the version (`.libredi-install`), the output of `scripts/check-go-live.sh`, each
box ticked, by whom, and each exception with its reason. Real partner names and data never go into
an issue or a pull request.
