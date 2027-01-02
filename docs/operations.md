# Operations

For the person who runs Libredi during the pilot: what to check every day, and what to do when
something goes wrong, with the exact commands, for the release candidate v1.0.0-rc.1
([production readiness](production-readiness.md)). Commands run from the folder of the Compose
stack (the clone, or the folder of `scripts/install.sh`). Who holds each key, when to change it,
and what to do when a token, a credential or a key leaks:
[security operations](security-operations.md).

> **Where the stack stands on `main` (12 December 2026).** Files are received, archived, processed
> by the worker and delivered by the connectors, with their CONTRL; the console, the API, the MCP
> server and the command line work. The worker tells people of a failed, stuck or unacknowledged
> message by email or webhook ([alerts](#alerts)). Backups are encrypted, signed and checked, and a
> restore drill runs every night in CI ([backups](#backups-and-restore)); `check-storage.sh` and
> `check-postgres.sh` watch the disk, PostgreSQL and the queues. Retention runs every hour (#496),
> and Alertmanager with a dead man's switch is an optional overlay (#498). The upgrade from the
> previous release is drilled every week ([upgrades](upgrades.md#the-upgrade-drill)).

## Every day

Five minutes, in this order. Each step links to what to do when it is not clean.
`scripts/check-stack.sh --backups /backups` answers most of it at once, and says what needs a
person ([is my install healthy](#is-my-install-healthy)); from cron every 15 minutes, it mails
only the problems.

1. **No alert is open.** The emails and webhooks of the worker: failed, stuck, unacknowledged
   messages ([alerts](#alerts)). With Prometheus, its alerts too: services, queues, dead letters,
   storage, backups, PostgreSQL ([dashboards and alerts](#dashboards-and-alerts)). No alert at all
   for days is suspicious too: check that the worker says `alert settings loaded` at start.
2. **The services are up**: `docker compose ps`, every service `healthy`
   ([health](#health-of-the-services-and-their-logs)).
3. **No message waits for a person**: in the console, *Messages*, the state `failed`
   ([a failed message](#a-failed-message-and-replay)).
4. **Nothing is stuck in the queues**, dead letters included:

   ```bash
   scripts/check-postgres.sh --verbose
   ```

   It says, and exits 1, when a queue does not drain or a dead-letter queue is not empty
   ([a queue that does not drain](#a-queue-that-does-not-drain),
   [the dead-letter queue](#the-dead-letter-queue)).
5. **The backup of the night is there**, and copied off the machine with the kept settings; no
   disk is filling up (`scripts/check-storage.sh --verbose`; [backups](#backups-and-restore),
   [storage](#storage)).
6. **During the pilot, the comparison of the day** is clean
   ([comparing](#comparing-with-the-provider-during-the-pilot)).

**Every week**: check the latest backup with `verify-backup.sh`, where the private key is
(`LibrediBackupNotVerified` reminds you after 8 days); read what retention reports
(`docker compose logs worker | grep retention`); look at the audit log of the
week in the console for changes nobody announced.

**Every quarter**, or before the pilot moves to production: restore the latest backup on another
machine, as in a disaster ([disaster recovery](disaster-recovery.md#the-drill)), and time it; check
the expiry of the certificates ([a certificate](#a-certificate-or-a-host-key)) and of the API
tokens ([tokens](#api-tokens)); read the release notes, and [upgrade](#upgrades).

## When something goes wrong

| What you see | First command | Where |
| --- | --- | --- |
| Something is wrong, and you do not know what | `scripts/diagnose.sh` | [Diagnose an installation](#diagnose-an-installation) |
| An alert email or webhook: a message failed | The console, the message's problem panel | [A failed message](#a-failed-message-and-replay) |
| An alert: a message is stuck | `scripts/check-postgres.sh --verbose`, then `docker compose ps worker` | [A queue that does not drain](#a-queue-that-does-not-drain) |
| An alert: no acknowledgement from a partner | The message in the console: what was sent, and when | [Alerts](#alerts): ask the partner whether it received the file |
| A service is not `healthy` | `docker compose logs --tail 50 <service>` | [Health](#health-of-the-services-and-their-logs), [troubleshooting](troubleshooting.md#the-compose-stack) |
| Jobs in a dead-letter queue | `scripts/check-postgres.sh --verbose` | [The dead-letter queue](#the-dead-letter-queue) |
| A partner says it receives nothing, or the ERP does | `docker compose logs connectors \| grep '"level":"error"'` | [The dead-letter queue](#the-dead-letter-queue), [connectors](connectors.md) |
| A partner refuses the SFTP host key, or a certificate | `ssh-keyscan -p 2022 <host>` | [A certificate or a host key](#a-certificate-or-a-host-key) |
| PostgreSQL does not answer | `docker compose ps postgres`, `docker compose logs --tail 50 postgres` | [PostgreSQL](#postgresql), [storage](#storage) |
| A disk is filling up | `scripts/check-storage.sh --verbose`, `docker system df` | [Storage](#storage) |
| No backup last night | The cron mail, `ls /backups` | [Backups](backup.md#schedule) |
| The database or the archive is lost or damaged | Stop the services that take files | [Backups and restore](#backups-and-restore) |
| The machine is lost | Get a new one | [Disaster recovery](disaster-recovery.md) |
| A secret, a token or a key leaked | Rotate it at once | [API tokens](#api-tokens), [the sealing keys](#the-sealing-keys-of-the-secrets), [backup keys](backup.md#the-keys) |

## Is my install healthy?

```bash
scripts/check-stack.sh --backups /backups
```

One command, which changes nothing, for what needs a person now. For each part, a line `ok`,
`note` or `PROBLEM` with what to look at:

| Part | A problem when |
| --- | --- |
| Services | A service of the stack is not started, or a replica is not running and healthy; one runs with a profile that `.env` does not name; `migrate` did not exit 0 |
| Database | PostgreSQL does not answer, or no migration was applied |
| Queues | A job that can be taken has waited more than 10 minutes (one that waits for its retry does not count), or a dead letter waits |
| Messages | A message is `failed` and was not replayed, or has been in a step for more than an hour, by environment |
| Scheduler | A schedule of the worker (the alert sweeps) is 5 minutes late: no in-app alert goes out |
| API tokens | A token made for more than 30 days ends within a week, or ended in the last one (within 30 days: a note); or no admin token is left |
| Alerts | With `compose.monitoring.yaml` (`docs/monitoring.md`): an alert of Prometheus fires (the watchdog apart) |
| Backups | No backup in 26 hours, or no check of one in 8 days, from the figures that `backup.sh` and `verify-backup.sh` write with `--metrics` (`LIBREDI_METRICS_PATH`, `./data/metrics` by default), or the newest folder of `--backups` |

`--services "api worker ..."` checks only those, for a stack that runs some of them on purpose.
Each call to Docker or PostgreSQL gives up after 20 seconds (`CHECK_STACK_TIMEOUT`), so that a
wedged database is reported instead of hanging cron. It exits 1 when something needs a person.
With `--quiet` it prints only the problems, and nothing when all is well, so that cron mails only
what matters:

```cron
MAILTO=ops@example.org
*/15 * * * * cd /srv/libredi && scripts/check-stack.sh --quiet --backups /backups
```

That needs a mail transfer agent on the machine, and tells you nothing when the machine itself is
down: the monitoring overlay (`compose.monitoring.yaml`, `docs/monitoring.md`) does both, with a
heartbeat seen from outside. It works on the stack of its own folder,
with its `.env` (`COMPOSE_FILE` included), and prints counts, and names of queues and tokens, never
a secret or a document value.

## Diagnose an installation

```bash
scripts/diagnose.sh --backups /backups
```

Everything a command can check on the machine itself: run it at the end of an install, an upgrade
or a restore, when something is wrong and you do not know what, and before asking for help. It runs
`check-stack.sh` (above), [`check-postgres.sh`](#postgresql) and [`check-storage.sh`](#storage), then
checks what they do not. It connects to the partners' servers and takes longer than
`check-stack.sh`: seconds when all is well, and up to three minutes when hundreds of partners do not
answer (each has 9 seconds, 32 at a time). Keep `check-stack.sh` for cron.

One line for each check: `pass`, `warn` or `fail`, what was checked, what was found and, after an
arrow, what to do:

```text
pass  images: every container runs the image of Libredi 1.0.0
warn  settings: the settings changed since these services started: api -> docker compose up --detach --wait
fail  endpoint production/acme-sftp: The server refused the credentials (authentication, AUTHENTICATION_FAILED) -> check the user and the secret with the partner, then store the new one and restart the connectors

1 failed, 1 warnings, 24 passed
```

| Check | It fails (or warns) when |
| --- | --- |
| `installation` | The last `install.sh` did not end, or the files and the images of `.env` are two versions |
| `images` | A container runs another image than the one the settings name (an image pulled since: a warning) |
| `settings`, `restarts` | Warnings: `.env` or the Compose files changed since a container started; a container stopped by itself three times or more, or for lack of memory |
| `rotation` | A warning: a rotation of `scripts/rotate.sh` was stopped before its end. Running it again finishes it |
| `networks` | A container is not on a network it needs (on one it should not be on: a warning). The networks keep the services apart: the translator must not reach PostgreSQL |
| `services`, `database`, `queues`, `messages`, `scheduler`, `tokens`, `alerts`, `backups` | What `check-stack.sh` reports. A message that `failed` is a warning here: it waits for a person, and the installation works |
| `postgresql`, `storage` | A volume past 90 %, or that cannot be measured; connections, transactions, transaction ids and WAL past their bounds, and a volume past 80 %, are warnings |
| `recovery` | Only where point-in-time recovery is on: the log of the database is not archived, or has a hole, or has no recent base backup (warnings): `scripts/pitr-check.sh` says the same |
| `migrations` | A migration of this version is not applied, was applied with another text, or the database has one of a newer version |
| `databases set aside` | A warning: a restore left the databases it replaced, or did not end. They take disk until you drop them |
| `role api`, `role worker`, `role connectors` | The role of a service cannot log in with the password the service runs with, or lost its rights: a service keeps its open connections for a while after its password stopped working |
| `role owner`, `role sftp-gateway` | `POSTGRES_PASSWORD` or `SFTPGO_DB_PASSWORD` of `.env` is not the one of the database: the next start of the stack, or of the gateway, would fail |
| `clocks` | A container's clock is more than 2 seconds from the machine's (the machine's clock not synchronised: a warning) |
| `proxy`, `https` | A route does not answer; the certificate of `LIBREDI_DOMAIN` is refused, or has less than a tenth of its life left (a quarter: a warning; Caddy renews at a third) |
| `sftp` | The gateway does not answer on its port, or does not present a host key of `config/sftp-host-keys`, [which you record once](install.md#first-partner-over-sftp) (no record: a warning) |
| `endpoint <environment>/<name>` | The connectors cannot use one of their endpoints: name, connection, certificate or host key, login, folder. They test each with its own secrets and from their own network, and send nothing. A mailbox without `authServId`, which is not polled, fails; a certificate that ends within 30 days is a warning. The endpoints of AS2 are not tested: [`LibrediAs2EndpointNotReady`](runbook.md#libredias2endpointnotready) tells of them |
| `endpoint intake/<environment>` | The api refuses the connectors' token, or it may not act on an environment whose files they take in (it ends within 30 days: a warning); or the api has no endpoint of the name those files come through, and refuses them |
| `connectors` | They do not start, with each thing of their configuration that keeps them from it ([`check-config`](connectors.md#checking-a-configuration)): a secret that cannot be read, or that is sealed to a key `.env` no longer has; they gave up on an endpoint after an error that they do not try again, and no file is taken from it until they restart; or `connectors.json` changed since they started (a warning) |
| `alert channels` | The alerts of an environment go through an endpoint that the connectors do not have (no channel at all: a warning) |

It exits 1 when a check failed, 0 otherwise, 2 on a wrong option. A check that could not be made says
so, as a warning or a failure, never as a pass; a call to Docker or PostgreSQL gives up after 20
seconds (`CHECK_STACK_TIMEOUT`). `--quiet` prints only the warnings and the failures,
`--skip-endpoints` connects to no partner, and `--json` writes one document for a program:
`schemaVersion` (1), `at`, `version` (`LIBREDI_VERSION`), `status`, `counts`, and `checks`, each with
`check`, `status`, `message` and `next` (null when there is nothing to do). It changes nothing, and
prints names, versions, states and counts, never a secret. Those names are the ones of your
endpoints, partners, hosts and folders: to share it, make a support bundle, which gives each a
pseudonym, or replace them first.

## A support bundle

```bash
scripts/support-bundle.sh --backups /backups
```

When you ask someone for help, one archive with what they need: the
[diagnosis](#diagnose-an-installation), the versions, the state of the containers, their recent logs
(the last 24 hours, 5,000 lines of each service at most: `--since`, `--tail`), the configuration,
and counts of the database (messages by state, queues, sizes of the tables). Nothing is sent: it
writes two files, readable by you only.

- **`libredi-support-<time>.tar.gz`**: the bundle. Read it (`tar -xzf`), then send it.
- **`libredi-support-<time>.names`**: who each pseudonym of the bundle is (`[partner-3]`). It names
  your partners: keep it, and send it to nobody. When the person who helps asks about
  `[endpoint-2]`, look it up there.

What is removed, and how:

| What | How |
| --- | --- |
| Every value of a secret setting (`.env`, the environment of the containers) and of a secret file (`config/secrets/`, `first-admin-token`, Alertmanager's) | Found wherever it is, also written in base64, in hexadecimal or in an address, and replaced by `[secret]`. `.env` shows each setting, and the value of those that hold a number or a choice only (`LIBREDI_PORT`, the limits) |
| The names of partners, their identifiers, endpoints, flows, mappings, tokens, hosts, accounts and the gateway's users | One pseudonym each, the same in every file, so that a line of a log still goes with its endpoint in the configuration. A name is found with or without its accents, and as a file or a host writes it (`acme-corp`) |
| Webhook addresses, other addresses, emails, public IP addresses, numbers of 8 digits and more (a GLN, a SIRET) | By their shape, whoever they belong to. The path of a webhook is taken for a secret |
| Documents | No message or file is read. A log line keeps the fields of a list (the time, the code, the state, the ids...); any other field and the text of an error are removed, and so is a line of PostgreSQL that is not one of a list of sentences |
| Tokens, keys, certificates, anything that looks random | By their shape, even when the installation does not know them |

Then the files are read once more: if one still holds a known value, or something with the shape of
a secret or of a document, the command says where, writes no bundle and exits 1. The ids of
messages stay (they follow a message from service to service), and so do times, counts and the
names of the containers. The rules are in
[`packages/support-bundle`](../packages/support-bundle/README.md), and run in the image of the api,
in a container without a network: the machine needs nothing more.

It is made even when the stack is down, as long as Docker answers and the image of the api is
there. Without the database, the names of the partners are not known, and a name that a sentence
quotes can stay: the bundle says so, and you read it with that in mind before you send it. Otherwise,
send what `scripts/diagnose.sh` prints, which you read first.

## Before exposing the stack

On `main` since #396. The stack listens on `127.0.0.1` until you publish it, with the `tls`
profile or a front of your own ([install](install.md#dns-and-https)). Before
partners or the Internet reach it, check these, on the machine itself; before real partner traffic,
the whole [go-live checklist](go-live-checklist.md) (`scripts/check-go-live.sh`):

```bash
scripts/check-proxy.sh       # the limits below, on the proxy image this checkout builds
curl -sI https://edi.example.org/api/healthz | grep -i strict-transport   # max-age=31536000
curl -s -o /dev/null -w '%{http_code}\n' http://edi.example.org/          # 308, to HTTPS
openssl s_client -connect edi.example.org:443 -servername edi.example.org </dev/null \
  2>/dev/null | openssl x509 -noout -issuer -enddate                       # Let's Encrypt, valid
openssl s_client -connect edi.example.org:443 -tls1_1 </dev/null           # must fail
```

- **TLS**: Caddy's defaults, which Libredi does not change: TLS 1.2 and 1.3 only, modern cipher
  suites, certificates renewed well before they expire. An external test of the server (SSL Labs'
  for example) should show the same.
- **HSTS** is sent by the `tls` profile for a real domain, for a year (`LIBREDI_HSTS_MAX_AGE`),
  never for `localhost`, and without `includeSubDomains` or `preload`: the other names of your
  domain are not Libredi's to decide. Once a browser has seen it, it refuses plain HTTP for that
  name until `max-age` runs out: send `LIBREDI_HSTS_MAX_AGE=0` for a while before you give a domain
  up.
- **Who the client is.** The proxy counts requests by client address, and passes that address,
  alone, to the api in `X-Forwarded-For`. The `tls` profile takes the address of the connection.
  The plain proxy is behind your own front (a tunnel, a reverse proxy): it believes the
  `X-Forwarded-For` of the proxies in `LIBREDI_TRUSTED_PROXIES` (by default the private ranges,
  which include a front on the same machine), read from the right, so a client cannot pick its
  address by writing the header itself. **Your front must add the client's address to
  `X-Forwarded-For`** (Cloudflare Tunnel, nginx with `$proxy_add_x_forwarded_for` and Caddy do):
  one that passes the client's header on untouched lets the client choose its address, and one
  that sends none makes every client count as the front. If the front is not on this machine,
  list its addresses in `LIBREDI_TRUSTED_PROXIES`. Check it: `docker compose logs proxy` shows
  the address of each refused request (`key`), which must be the client's.
- **IPv6 clients of the `tls` profile**: Docker hides their address unless it routes IPv6 itself
  (`ip6tables`); without that, every IPv6 client counts as one, the gateway of the Compose network.
  Check the `key` of a refusal, or publish the profile on IPv4 only.
- **Security headers** on every answer: `X-Content-Type-Options`, `Referrer-Policy`,
  `X-Frame-Options`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`,
  `Permissions-Policy`, no `Server`; a `Content-Security-Policy` that lets nothing run on the JSON
  of the api and of the MCP server, while the console keeps its own.

The limits, each set in `.env` (empty: the default). A refused request gets a problem document
(`application/problem+json`), like the api's own errors.

| Setting | Default | What it limits |
| --- | --- | --- |
| `LIBREDI_PROXY_RATE_EVENTS`, `_WINDOW` | `100`, `5s` | Requests per client address at the proxy (IPv6: per /56), every path; then 429 with `Retry-After` |
| `LIBREDI_PROXY_CONNECTIONS_PER_ADDRESS` | `200` | Connections open at once from one address (IPv6: per /56), on the `tls` profile; the next one is closed |
| `LIBREDI_PROXY_CONNECTIONS` | `2000` | Connections open at once in all, on each proxy: about 40 KiB each before a request is in, of its 256 MiB |
| `LIBREDI_PROXY_HEADER_TIMEOUT` | `10s` | Sending the headers (slowloris) |
| `LIBREDI_PROXY_BODY_TIMEOUT` | `30s` | Sending the whole request: 50 MiB needs about 14 Mbit/s |
| `LIBREDI_PROXY_WRITE_TIMEOUT` | `3m` | Answering, including a client that reads slowly |
| `LIBREDI_PROXY_IDLE_TIMEOUT` | `2m` | An idle keep-alive connection |
| `LIBREDI_PROXY_API_MAX_BODY` | `50MiB` | A body for `/api` (413 beyond); `/mcp` takes 1.5 MiB (a sample of 1 MiB as base64), the console 64 KiB |
| `LIBREDI_API_REQUESTS_PER_MINUTE` | `1200` | Requests to the api per client address, failed ones included. The address is the one the proxy or the MCP server forwards (`X-Forwarded-For`), believed only from them: `LIBREDI_TRUSTED_FORWARDERS` of the api, `proxy,proxy-tls,mcp` in `compose.yaml` |
| `LIBREDI_API_REQUESTS_PER_MINUTE_PER_TOKEN` | `1200` | Requests per API token, whichever addresses they come from |
| `LIBREDI_API_SERVICE_REQUESTS_PER_MINUTE` | `12000` | In place of the two above, the files the connectors hand over (`POST /messages/archived`, from the private network): those of every partner together, with one token |
| `LIBREDI_API_HEADERS_TIMEOUT_MS` | `10000` | Sending the headers to the api |
| `LIBREDI_API_REQUEST_TIMEOUT_MS` | `30000` | Sending the whole request to the api: raise with the proxy's body timeout |
| `LIBREDI_API_KEEP_ALIVE_TIMEOUT_MS` | `5000` | An idle connection to the api; keep it above 3 s, the proxy's own |
| `LIBREDI_API_ROUTE_TIMEOUT_MS` | `30000` | Answering, once the request is in: 503 beyond (120 s for a promotion and a mapping run); also the longest SQL statement |
| `LIBREDI_API_DOWNLOAD_TIMEOUT_MS` | `180000` | Sending a file (a download): the connection is cut beyond. Raise with the proxy's write timeout |
| `LIBREDI_API_DATABASE_CONNECTIONS` | `10` | PostgreSQL connections of each api replica, at most ([connections](#connections)) |
| `LIBREDI_API_INTAKE_AT_ONCE` | `6` | Files that come in, recorded at once by an api replica; 503 beyond ([overload](#when-more-comes-than-a-replica-can-handle)). When empty, six tenths of its PostgreSQL connections; always less than them |
| `LIBREDI_API_FILES_AT_ONCE` | `16` | Files sent at once by an api replica (downloads), 8 of them for one token |
| `LIBREDI_API_REQUESTS_AT_ONCE` | `32` | Other requests handled at once by an api replica: the console, the ERP, the MCP server |
| `LIBREDI_API_MAX_WAIT_MS` | `2000` | Waiting for one of these places, before a 503; 10000 at most |
| `LIBREDI_MCP_REQUESTS_AT_ONCE` | `16` | Requests handled at once by a replica of the MCP server |
| `LIBREDI_MCP_MAX_WAIT_MS` | `2000` | Waiting for one of these places, before a 503; 10000 at most |

A token is limited only once the api has checked it, never at the proxy: a limit there would count
by a header anyone can make up, and every made-up token would take memory. Each address the proxy
counts takes about 2.5 KiB for ten seconds (more with a larger `LIBREDI_PROXY_RATE_EVENTS`): its
256 MiB hold tens of thousands of addresses at once. The proxy logs each refusal
(`docker compose logs proxy | grep "rate limit exceeded"`, with the address as `key`; the log is
rotated at 5 files of 10 MB), and the api
each route that ran out of time (`"msg":"route timed out"`, with the route). A route that ran out of
time is not cancelled: a change it asked for may still complete, so check before retrying it.

A browser opens one connection, or six over HTTP/1.1, and a program as many as it sends requests at
once: 200 leave room for an office behind one address. Behind the plain proxy, the connections come
from your front, so it is the front that limits those of each client. Where Docker hides the address
of the clients of the `tls` profile (IPv6 clients above, rootless Docker), they share one limit: set
`LIBREDI_PROXY_CONNECTIONS_PER_ADDRESS=0`, which is none, if `client` in the line below is not the
address of a client. A proxy that closes connections says so, with the address and how many, in one
line every 10 seconds at most: `docker compose logs proxy-tls | grep "too many connections"`. To
raise `LIBREDI_PROXY_CONNECTIONS`, raise the memory of the proxies in `compose.override.yaml` too.

## How the containers run

Every container of `compose.yaml` runs the same way, and `packages/contracts/src/compose.test.ts`
fails in CI for one that does not:

| | What | Why |
| --- | --- | --- |
| User | Not root: your `LIBREDI_UID` for the services that share the archive, `node`, `postgres`, `sftpgo`, 65532 for the proxy | A flaw of a service does not hold root in its container |
| File system | Read-only, with `/tmp` (and PostgreSQL's socket folder, the proxy's state) in memory, mounted `noexec,nosuid,nodev`; data only in named volumes and the archive | The files of the image cannot be changed. The data volumes (`postgres-data`, `caddy-data`, `sftpgo-keys`, `sftpgo-data`) and the archive are writable and not `noexec`, so a flaw can leave a file there |
| Capabilities | None (`cap_drop: [ALL]`), and `no-new-privileges` | The proxies open ports 80 and 443 through `net.ipv4.ip_unprivileged_port_start`, a setting of their own network namespace only |
| System calls | Docker's default seccomp profile (unless the daemon sets another), AppArmor where the host has it (SELinux hosts use their own policy); no host namespace | |
| Limits | Memory (and as much swap), CPU, processes | One service cannot take the machine |
| Health | A health check, in `compose.yaml` or in the image | `docker compose up --wait` and `ps` say what is wrong |

Docker 20.10 and later already set `ip_unprivileged_port_start=0` in the network namespace of a
container; `compose.yaml` sets it on the proxies anyway, so that it holds on any engine.

The test also refuses a bind mount of anything but a file of the repository, the configuration
folder, the extra file of the `tls` proxy and the archive (so no system path of the host and no
Docker socket), a host folder a service may write to other than the archive, devices, and settings
of the kernel outside the container's network namespace. It checks what `compose.yaml` says: a
variable of `.env` that points the configuration folder elsewhere is yours to keep out of system
paths.

Exceptions, each with its reason in the test: the one-shot `migrate` has no health check, and the
`tls` proxy runs as root, without any capability. Its volume of certificates was written by root
by the releases before: running it as a user means giving the volume to that user first, an upgrade
step of its own.

## Networks

Each service of `compose.yaml` is on the networks it needs, and two of them only can open a
connection to the Internet: the connectors, and the proxy of the `tls` profile.

| Network | On it | Out to the Internet |
| --- | --- | --- |
| `edge-http` | `proxy`, for its port on `127.0.0.1` | No |
| `edge-tls` | `proxy-tls`, for the ports 80 and 443 | Yes, for the certificates of Let's Encrypt |
| `edge-sftp` | `sftp-gateway`, for its port | No |
| `egress` | `connectors`: partners' servers, mail relays, webhooks, the alerts | Yes, checked ([connectors](connectors.md)) |
| `app` | `proxy`, `proxy-tls`, `api`, `mcp`, `web` | Internal |
| `data` | `postgres`, `migrate`, `api`, `worker`, `connectors` | Internal |
| `sftp` | `sftp-gateway`, `postgres`, `connectors` | Internal |
| `translate` | `worker`, `translator` | Internal |

[`compose.monitoring.yaml`](monitoring.md) adds `monitoring` and `metrics-mcp`, internal, and
`alerting`, from which Alertmanager alone goes out. [`compose.as2.yaml`](as2-gateway.md) adds `as2`,
internal: the AS2 gateway, the proxies and the connectors. With `compose.shadow.yaml`
([pilot](pilot.md)), `egress` is internal too.

- **Internal** networks have no route out, resolve no outside name, and the machine has no address on
  them (Docker's `isolated` gateway mode): their containers reach no service of the machine, and a
  process of the machine reaches PostgreSQL through `docker compose exec` only. Docker publishes no
  port on them, and says nothing of a `ports:` that it ignores.
- **`edge-http` and `edge-sftp`** publish a port, so they are not internal, but they do not
  masquerade the addresses of their containers: a connection opened from one leaves the machine with
  a private source address, and no answer comes back from the Internet. That holds on a cloud
  network and on a machine with a public address; behind a router that rewrites any source address
  (the NAT of some hypervisors), add a rule that drops what those networks open (Docker's
  `DOCKER-USER` chain). Their services resolve no outside name (`dns: 127.0.0.1`). They do reach the
  services that the machine listens with on all its addresses (its SSH port, say).
- **To give a service another way**, add a network in `compose.override.yaml`. A port of the
  api for a tool on the machine, and a collector of traces outside it:

  ```yaml
  networks:
    api-port:
      driver_opts:
        com.docker.network.bridge.enable_ip_masquerade: "false"   # no way out
    traces: {}                                                    # reaches the Internet
  services:
    api:
      networks: [api-port]
      dns: 127.0.0.1                                              # no outside name either
      ports: ["127.0.0.1:8081:8080"]
    worker:
      networks: [traces]
      environment:
        OTEL_EXPORTER_OTLP_ENDPOINT: https://collector.example.org
  ```

`packages/contracts/src/compose-networks.test.ts` fails in CI for a network or a service that is not
in its table, and `scripts/smoke-compose.sh` tries the connections, allowed and refused.

## What a partner may send

On `main` since #398. Every file of a partner (its SFTP account, a server or a mailbox polled for
it, `POST /messages` with its id) ends at the api's intake, which refuses one that would go over
what that partner may send. Each partner has the same limits; a file of the ERP is not limited
here. Every inbound file has a partner: the endpoint it came through names it, or the caller does
([who may send a file as a partner](development.md#who-may-send-a-file-as-a-partner)).

| Setting in `.env` | Default | Limit |
| --- | --- | --- |
| `LIBREDI_PARTNER_MAX_FILE_BYTES` | 50 MiB | Size of one file; 413, for good |
| `LIBREDI_PARTNER_FILES_PER_MINUTE` | 120 | Files of a partner in the last minute, duplicates included; 429 |
| `LIBREDI_PARTNER_FILES_PER_DAY` | 20000 | Files of a partner in the day (UTC), duplicates included; 429 |
| `LIBREDI_PARTNER_BYTES_PER_DAY` | 10 GiB | Bytes a partner archived in the day (UTC), with the file's own, even a duplicate's; 429 |

- **An endpoint may take a different size**: `"maxFileBytes": 2097152` in its settings (the
  console's endpoint form, or the api), smaller or larger than the partner's default, up to what
  its transport carries: 50 MiB for `POST /messages` and the SFTP gateway's hook, 64 MiB for the
  connectors' archive. Not over AS2, whose [limit](as2-gateway.md#limits) is one for all. For a remote
  server, set the endpoint's `maxSize` in the connectors' configuration too: a larger file is then not
  even downloaded.
- **429 is a wait, not a loss**: the answer says when to retry (`Retry-After`: a minute, or the
  next day UTC). The connectors keep the file, on the partner's server, in the mailbox or in the
  SFTP gateway's `in/` folder, and send it again later. Once you raise a daily limit, restart them
  too (`docker compose restart connectors`): they wait as long as they were told, until the next
  day, before they ask again.
- **413 is for good**: the connectors set the file aside, code `REFUSED`, until a person releases
  it or it changes ([files that keep failing](connectors.md#files-that-keep-failing)); the SFTP
  gateway's upload goes to `in/.rejected/`. Tell the partner, or raise the limit of the endpoint,
  then have the file sent again. The bytes of a refused file may stay in the archive, referred to
  by nothing.
- **Where to see it**: the audit log (console, *Audit*; action `message.refused`, with the code and
  the endpoint), and the api's log
  (`docker compose logs api | grep "file refused: a limit of its partner"`), once per partner and
  reason a minute, so that a partner at its limit does not fill them. The codes are
  `FILE_TOO_LARGE`, `PARTNER_RATE_REACHED`, `PARTNER_DAILY_FILES_REACHED` and
  `PARTNER_DAILY_BYTES_REACHED`.
- The counts come from the messages recorded, by the time the database recorded them, whatever time
  a connector gives. The database keeps what each partner sent today in a row of
  `api.partner_days`, so that a file costs the same whether it is the first of its day or the
  twenty-thousandth. On the day of the upgrade that adds it, the files recorded before the upgrade
  are not counted. The files of one
  partner are recorded one at a time (a lock per partner, in the transaction that records the
  file), so files that arrive at the same moment cannot all take the last place. A file that
  waits more than 5 seconds for the others gets 503 with `Retry-After: 1`, and is sent again.
  In one replica of the api the files of a partner wait without a connection to the database
  ([fairness](scaling.md#one-partner-does-not-hold-back-the-others)); a replica receives 4 files at
  once through `POST /messages`, 2 of them from one token, and the connectors' files as many as they
  send. A
  file already in the archive is checked against its size and its partner's limits before the
  archive is read. Limits of one partner other than the default wait for a column of their own.
- **To be told when a limit is reached**: with `METRICS_PORT` on the api, the counter
  `libredi_partner_files_refused_total` (labels `environment` and `code`) counts every refusal, a
  file that the connectors try again each time: a Prometheus rule on its increase says so. The audit
  log says which partner.

## What is turned off takes no file

An administrator turns a partner off in the console, or with
`PATCH /api/environments/<env>/partners/<id>` and `{"active": false}`, and an endpoint with
`.../endpoints/<id>` and `{"enabled": false}`. From then on the api's intake refuses its files with
409 (`ENDPOINT_DISABLED`, `PARTNER_INACTIVE`) and records nothing of them: a file that came through
the endpoint, a file through any endpoint of the partner, and a file sent with `POST /messages` as
that partner, or by the ERP for it when the request names the partner. The connectors leave such a
file where it is, on the partner's server, in the mailbox or in the gateway's `in/` folder, and try
again at a later poll, so that it comes in once the endpoint or the partner is turned on again. The
refusal is noted once an hour in the audit log (`message.refused`, with its code) and in the api's
log.

**A partner that sends every file under the same name** (`orders.edi`) replaces the one that waits:
only the last comes in. Before you turn such a partner or its endpoint off for more than one of its
sendings, ask it to hold its files, or to name each one differently.

A promotion says what is turned off in production (`warnings` of its report), and does not copy
there a partner that is turned off in test.

**The partner of an endpoint** says whose files come through it. It can be corrected
(`PATCH /api/environments/<env>/endpoints/<id>` with `{"partnerId": "<id>"}`) until the first file,
and again once retention has removed every message of the endpoint.

What came in before stays, goes on, and can be replayed: to stop what goes **out** to a partner,
disable its flows (`PATCH /api/environments/<env>/flows/<id>` with `{"enabled": false}`, in
production too: each message then fails with the reason until it is replayed) or remove its outbound
endpoints from the connectors
([a compromised partner account](security-operations.md#a-compromised-partner-account)).

A flow that shares the ERP's endpoint with another enabled one, as an earlier version let it, is not
stopped alone (409, `SOURCE_TAKEN`): the other would take its files, and send them to the other
partner. Disable the other first when it never ran, or turn the endpoint off: nothing comes in
through it until each flow has an endpoint of its own.

## When more comes than a replica can handle

On `main` since #888. A replica past its capacity goes on doing as much as it can, and refuses
the rest at once rather than start everything and finish nothing. In the api, each kind of request
has places of its own, so that a flood of one does not stop the others:

| Requests | At once | Wait for a place | Why this many |
| --- | --- | --- | --- |
| Files that come in, once received (`POST /messages`, and the connectors' `POST /messages/archived`) | 6 | 24, for 2 s at most | Each takes a PostgreSQL connection: 6 of the 10 leave 4 to the console while partners flood |
| Files sent (a message's file or its outputs) | 16 | 64, for 2 s | Each keeps its place until its client has read it: a few parts of 1 MiB in memory, and a file of the archive open |
| Everything else | 32 | 128, for 2 s | More than the connections, since many of them wait for something else (a connection test, a promotion) |
| `healthz`, `readyz` | No limit | | They must answer when nothing else does |

The MCP server handles 16 requests at once (64 wait, 2 s), half of what the api gives the console
and it together. The translator has its own limit (`TRANSLATOR_MAX_IN_FLIGHT`, 8 documents for each
worker of its pool). The connectors run 4 connection tests at once, and receive 8 files at once
from the SFTP gateway.

- **What a refused client gets**: 503, `Retry-After` from 1 to 5 seconds (at random, so that the
  clients refused together do not come back together), and a problem document with the code
  `OVERLOADED`. Nothing was done: the same request can be sent again as it is. Other codes of a 503:
  `SHUTTING_DOWN` (the replica is stopping; another one answers), `PARTNER_BUSY` (the files of one
  partner wait for each other) and `ROUTE_TIMEOUT` (the operation took too long and **may still
  complete**: check before sending it again).
- **No file is lost.** The connectors keep a file the api refused, where they found it, and send it
  again at the next poll or after `Retry-After`.
- **A place stands for work, not for a client.** While a client sends its body, or reads an answer
  that is ready, its request has no place: clients on a slow line, or that are slow on purpose, do
  not stop the others. A file that waits for another of its partner, as one at a time is recorded
  ([the limits of the api's intake](scaling.md)), has none either: the places are for the files that
  can be recorded now. The files of `POST /messages` go to the archive as they come, never whole in
  memory, and have a limit of their own: 4 received at once by a replica, 2 from a token. And a place
  is held until the work ends, not until the client leaves: clients that give up and try again do not
  pile up queries in PostgreSQL.
- **Who is cut off**: past 64 clients that send or read without a place, the slowest one, by what
  its connection carries, if it has taken more than a second; the slowest of those that have been
  reading a file for more than 30 seconds, when another request is refused for its place; any answer
  that is not over 5 min 30 s after its request had a place; a client still sending a body a second
  after its request was answered (a file refused, a token unknown); one that sends a request before
  the last one is answered (HTTP/1.1 pipelining, which no proxy does); and a new connection past the
  4,000 a service may have.
- **How to see it**: `libredi_http_requests_refused_total`, `libredi_http_places_taken` against
  `libredi_http_places`, `libredi_http_place_wait_seconds` and `libredi_http_clients_cut_total`
  ([metrics](observability.md#metrics)). Refusals count as 503 in `libredi_http_requests_total`.
- **What to do.** A short burst needs nothing: the clients come back. When it lasts, find which kind
  is refused (`class`): `intake` with PostgreSQL busy is the disk or the processor of the machine;
  with PostgreSQL idle, give the api more connections (`LIBREDI_API_DATABASE_CONNECTIONS`, within
  [their budget](#connections)), and the intake follows, or add a replica. More places than the
  machine can serve make every request slower, and none more served.
- **Try it**: `scripts/overload-drill.sh`, from a clone of the repository, gives an api ten times the
  files it has places for, on a PostgreSQL of its own, and counts: none lost, none recorded that was
  refused, the console still answered, and the memory within that of the container.
- **What it does not do**: share the places of a kind between tokens. A token that asks for a lot of
  slow work at once takes the places of the others, within its requests a minute: revoke it
  ([API tokens](#api-tokens)).

### When a call to the api fails

What the clients of Libredi do, and what yours should do, an ERP that sends its files to
`POST /messages` for example. The console, the MCP server and the command line share one client
(`packages/api-client`); the connectors follow the same rules
(`services/connectors/internal/intake`).

| The call ended with | Was anything done? | Make it again? |
| --- | --- | --- |
| 503 with the code `OVERLOADED`, `SHUTTING_DOWN` or `PARTNER_BUSY`, or 429 with `Retry-After` | No | Yes, whatever the call, no sooner than `Retry-After` |
| No connection, a connection cut, 502, any other 503 | Perhaps | Only a read, or a call with its `Idempotency-Key`: the same key, and nothing is done twice |
| No answer in time, 504, 503 with the code `ROUTE_TIMEOUT` | Perhaps, and it may still be running | No: look at what became of it, or send it later with the same `Idempotency-Key` |
| Any other 4xx, 500 | What the answer says | No: the answer would be the same |

- **A few times, and not together.** The clients of Libredi make a call three times at most, wait up
  to 250 ms, then up to 500 ms, at random, on top of `Retry-After`, and give up when the api asks for
  more than 5 seconds. That covers a replica that restarts; a longer outage is for whoever called: the
  connectors keep the file for the next poll, the console reads the page again every 15 seconds.
- **One limit for the whole call**, whatever the number of times: 10 seconds, 35 for a tool of the
  MCP server, 60 in the connectors, and more for the few calls of the console that run a check.
- **An `Idempotency-Key` costs nothing**: the client chooses one when the operation takes it and the
  caller gave none. Choose yours from what you send (the number of the order, not the time), so that
  a program that restarts sends the same one.
- **Compare the code, not the words.** `code` in the problem document is stable; `detail` is for a
  person.
- **An api that keeps failing is left alone**: after 10 failures in a row (a call made three times
  counts for three), the MCP server and the connectors stop calling it for 5 seconds, then twice as
  long each time, a minute at most, and try one call to see whether it is back. Meanwhile an
  assistant is told when to come back, and the files stay where they are.
  `libredi_circuit_open{dependency="api"}` is 1, and the log says `the api keeps failing`, then `the
  api answers again`. Nothing is to be done but to repair the api.

### Limits and several replicas

Some limits are counted in PostgreSQL, and hold whatever the number of replicas. The others are
counted by each replica, in its memory. The proxy gives each replica its turn, so with `R` replicas
a client gets `R` times those, and never less than one of them:

| Limit | Counted by | In all, with `R` replicas of the api |
| --- | --- | --- |
| What a partner may send: files a minute, files and bytes a day | PostgreSQL | The setting |
| Requests per client address at the proxy | The proxy, which is one | The setting |
| Requests a minute per client address and per token, uploads, bulk replays and mapping runs a minute per token | Each replica | `R` times the setting; the first 429 comes between the setting and that |
| Requests and files handled at once | Each replica | `R` times the setting, which is what a replica is for |

To keep the total when you add replicas, divide the settings of the third line by `R`. Each replica
counts at most 5,000 addresses, and as many tokens, for each limit: past them it forgets the one it
has not seen for the longest, so a flood of addresses costs no more memory than that. A replica that
restarts counts from zero.

## Health of the services and their logs

On `main`.

```bash
docker compose ps                                   # every service: running and healthy
curl -s http://127.0.0.1:8080/api/healthz          # {"status":"ok","service":"api"}
curl -s http://127.0.0.1:8080/api/readyz           # 503 while the database cannot be used
docker compose logs --since 1h api                  # the last hour of one service
docker compose logs -f worker connectors            # follow several
```

- **`healthz`** says the process answers; **`readyz`** says it can work: it has started, it is not
  stopping, and what it needs answers (the api, the worker and the connectors: a statement on their
  own connections to the database; the translator: its archive folder and its workers). Every
  service has both, and the health check of its container asks the second: a service that
  `docker compose ps` calls healthy can do its work. The proxy routes only `/api`, `/mcp` and the
  console: the others are seen through `docker compose ps`.
- **Logs are JSON lines**, one per event, with `level`, `msg` and `service`, and a request id on
  every request. Errors are at `level: "error"`. To find the lines of one request or message:

  ```bash
  docker compose logs --no-log-prefix api | grep '"level":"error"'
  docker compose logs --no-log-prefix api connectors | grep 01900000-0000-7000-8000-000000000042
  ```

- **Logs are customer data** ([ADR 14](adr/0014-what-errors-logs-and-alerts-quote.md)): they name
  partners and messages. An error is logged by its name, code and position; its text, which can
  quote the file, is in the console. Compose keeps at most five files of 20 MB per container (of
  10 MB for the proxies); ship them elsewhere only to a place kept as safely, and no longer than
  the messages.
  `LOG_LEVEL=debug` adds the text of errors: turn it on to find a bug, and off after.

- Since #277, every line of every service that handles a message carries its
  `messageId` and the trace id (`traceparent`) that follows it across services, so one `grep`
  gives the whole path of a message.
- A service that stays `unhealthy`: [troubleshooting](troubleshooting.md#the-compose-stack).

## Stopping and starting

On `main` since #895. Restarting a service, or the whole stack, loses nothing, and does nothing
twice but for one case, which its receiver can tell (below). `docker compose restart worker`,
`docker compose up -d` after a change, `docker compose stop` and a reboot all send `SIGTERM`, and
each service then:

1. says it is not ready, accepts no connection and takes no more work;
2. ends what it has in hand, for 12 seconds at most: the requests it is answering, a file it is
   receiving, the jobs it has begun. The jobs it had read and not begun go back to their queue;
3. hands back what is not over: a job is undone and goes back at once, for another replica or for
   the next start, without counting as an attempt; a request gets a 503 with the code `INTERRUPTED`.
   **A delivery whose file has left** (the request of a webhook, the end of a mail, the rename on a
   server) has 4 seconds more to hear from its destination;
4. closes its connections and exits with 0, within 18 seconds. Docker kills a service after 20
   (`stop_grace_period`): what it had in hand then comes back when its lease ends, a minute at most.

**When the destination has not answered by then**, nobody knows whether it has the file, and what
follows depends on whether it can tell a file it had already:

- **a webhook** is called again, with the same `Idempotency-Key`: a receiver that may take more than
  a few seconds has to check that key, and answer 200 to one it has had, or it takes the file twice;
- **a file on a server** is looked for under its name, and not sent again when it is there;
- **a mail** is not sent again: its message fails with the code `UNCONFIRMED`, for a person to ask the
  recipient ([mails](connectors.md#files-out)).

An exit code other than 0 is a failure, never a slow stop: `docker compose ps -a` shows it, and the
last lines of the log say why.

**Starting**, the api, the worker and the connectors wait for their database rather than being
restarted in a loop: `waiting for the database to start` in the log, every 30 seconds, for 5 minutes.
A wrong password is said at once. The order in which the containers start does not matter.

**Without an interruption**: with two replicas of a service
(`docker compose up -d --scale api=2 --scale worker=2`), restart them one at a time
(`docker restart -t 20 libredi-api-1`, wait until `docker compose ps` says it is healthy, then the
second): the proxy sends the requests to the one that answers. With one replica, requests wait or
fail for the few seconds of its restart; files wait where they are, and are taken after it.

## Dashboards and alerts

On `main`: metrics (#277) and the dashboards, alert rules and Prometheus configuration (#276), in
`infra/observability`. `compose.monitoring.yaml` runs Prometheus, Alertmanager (email, webhook)
and a heartbeat for a dead man's switch on the same machine: [monitoring](monitoring.md). Grafana
is yours to add. Without the overlay:

1. Set `METRICS_PORT=9464` on the services (an override file of `compose.yaml`); the port stays on
   the internal network.
2. Run Prometheus on the same network with `infra/observability/prometheus/prometheus.yml` and
   `alerts.yml`; it finds every replica through the DNS of Compose.
3. In Grafana, add that Prometheus, then import the three dashboards of
   `infra/observability/grafana` (services, messages, and storage, backups and PostgreSQL).
4. For the last one, and the alerts on storage, backups and PostgreSQL: run node_exporter on the
   machine with its textfile collector, and the scripts from cron with `--metrics`
   ([backup alerts](backup.md#alerts), [PostgreSQL](#postgresql)).

Every alert has an entry in the [runbook](runbook.md), which its `runbook_url` links.

| Alert | What it means | What to do |
| --- | --- | --- |
| `LibrediServiceDown` (critical) | No replica of a service has answered for 2 minutes, or none runs | `docker compose ps`, `docker compose logs <service>`; restart it with `docker compose up --detach <service>`. If it fails again at start, the reason is in the last log lines |
| `LibrediReplicaNotAnswering` | A replica of a service has not answered for 10 minutes, while another one does | `docker compose ps <service>`, the logs of the one that hangs, then `docker restart` it |
| `LibrediServiceRestarting` | A service keeps crashing and starting again, though it answers in between | The last lines of its logs before each start; `OOMKilled` in `docker inspect` |
| `LibrediQueueStuck` (critical) | A job has been ready for more than 10 minutes and nobody took it | [A queue that does not drain](#a-queue-that-does-not-drain) |
| `LibrediMessagesFailed` | Messages of the last 9 days are `failed`, were not replayed, and nobody acknowledged their alert | [A failed message](#a-failed-message-and-replay): replay it, or acknowledge its alert (console, *Alerts*) when nothing is left to do |
| `LibrediMessagesStuck` | A message has been in a step of processing for an hour: the alert names the step (received, parsed, validated, mapped) | The service of that step is down or its queue does not drain: see the alerts above, and the message's history in the console |
| `LibrediJobsFailing` | More than 10 % of the jobs of a queue are retried or dead-lettered | The worker's logs, by message id: a partner server down (retries will pass), or a bug (they will not) |
| `LibrediJobsDeadLettered` | Jobs failed on their last attempt | [The dead-letter queue](#the-dead-letter-queue) |
| `LibrediMessagesWaiting` (critical) | Messages wait for the translator or the archive, which cannot be used | [Failure modes](failure-modes.md#the-worker): nothing is lost; end the outage |
| `LibrediDependencyUnavailable` (critical) | A service keeps failing its calls to another one, and leaves it alone for a while | The logs of both, by the name of the dependency |
| `LibrediAcknowledgementsOverdue` | An interchange delivered to a partner has waited more than a day for its CONTRL | Check with the partner that it received the file; resend if needed. The message stays `delivered`. A partner that never sends a CONTRL keeps this alert on: raise the delay in `alerts.yml`, or silence it for that environment |
| `LibrediMessageFiguresStale` | The api has not counted the messages for 10 minutes: the two alerts above are blind | The api's logs (`cannot count the messages for the metrics`) and its `/readyz` |
| `LibrediServerErrors` | A service answers more than 5 % of its requests with an error | Its logs, by request id |
| `LibrediApiTokenExpiring` | An API token expires within 14 days, or expired in the last 7 | [Rotate it](#api-tokens), or revoke it if nothing uses it |
| `LibrediEndpointDisabled` (critical) | The connectors left an endpoint off: its configuration cannot be used, or its server refuses the login, or has another host key | The line `endpoint disabled` or `polling paused` of the connectors' log says why, such as a mailbox without `authServId` ([connectors](connectors.md#files-in)); fix it and restart them |
| `LibrediEndpointNotPolled` | No poll of an endpoint has gone through for an hour: what its partner sends does not come in | The connectors' log (`poll failed`), the test of the endpoint in the console; call the partner |
| `LibrediEndpointFilesFailing` | An endpoint answers, but a file fails at every poll for three hours | The connectors' log (`poll failed`): the code of the error |
| `LibrediSftpGatewayFailing` (critical) | Our SFTP gateway has given no folder to the connectors for 30 minutes | `docker compose ps sftp-gateway`, then the connectors' log (`scan failed`) |
| `LibrediSftpGatewayFilesLeft` | Files have been in an `in/` folder of the gateway for a day, or its sweeps fail for a user | The connectors' log (`sftp-gateway-sweep`) ([files left in `in`](sftp-gateway.md#files-left-in-in)) |
| `LibrediDeliveriesFailing` | Every attempt to deliver to an endpoint failed in the last three hours | The connectors' log; call the partner, then send again the letters of [the dead-letter queue](#the-dead-letter-queue) |
| `LibrediFilesSetAside` | Files were set aside in the last day: too large, refused, failed too often, or a mail without a file | [Files that keep failing](connectors.md#files-that-keep-failing) |
| `LibrediMailsRefused` | Mails in the name of an allowed sender had no valid DMARC or DKIM | The error mailbox; ask the partner, by another channel, whether it sent them |
| `LibrediCertificateExpiring` | The certificate of an endpoint expires within 10 days | Tell the partner ([a certificate or a host key](#a-certificate-or-a-host-key)) |
| `LibrediEndpointUntrusted` (critical) | The host key or the certificate of an endpoint is refused | [A certificate or a host key](#a-certificate-or-a-host-key) |
| `LibrediIntakeRefused` (critical) | The api refuses the connectors, not the files: their token expired or was revoked, or the configuration names an endpoint or a partner the api does not have. The files wait at their source | [LibrediIntakeRefused](runbook.md#librediintakerefused) |
| `LibrediSftpGatewayUsersNotSwept` | The connectors' sweeper cannot look at some users of the SFTP gateway: an upload whose hook call failed waits in their `in/` | [LibrediSftpGatewayUsersNotSwept](runbook.md#libredisftpgatewayusersnotswept) |
| `LibrediAlertSweepStopped` | The worker has not looked for messages that need a person for 10 minutes: no in-app alert goes | The worker's logs (scheduler, queue `worker_schedules`) |
| `LibrediAlertsNotDelivered` | In-app alerts were refused by their mail relay or webhook, or not handed to the connectors | The logs of the worker and the connectors; the endpoint of the channel |
| `LibrediRulesFailing` | Prometheus cannot evaluate some rules: their alerts may be blind | `docker compose logs prometheus`; `scripts/check-observability.sh` for a rule you changed |
| `LibrediWatchdog` (none) | Always firing: the heartbeat of the [dead man's switch](monitoring.md#the-dead-mans-switch) | Nothing: route it to the heartbeat, never to a person |

The storage and backups have alerts of their own (`LibrediStorageFilling`,
`LibrediBackupMissing`...), fed by the scripts through node_exporter: [storage](#storage) and
[backup alerts](backup.md#alerts).

Thresholds are starting points: tune them in `alerts.yml` to your traffic. Prometheus is optional;
the emails and webhooks below are not.

## Alerts

On `main` (#420): the worker tells people when a message needs one, by email and by signed webhook,
**once per incident and channel**, whatever the number of worker replicas. Without settings it
tells no one; without a file it says so at start (`no alert settings` in
`docker compose logs worker`).

| Alert | When |
| --- | --- |
| `failed` | A message is `failed` |
| `stuck` | A message has stayed in `received`, `parsed`, `validated` or `mapped` for `stuckAfterMinutes` |
| `acknowledgement-not-delivered` | The connectors gave up delivering the CONTRL of a message received: the message goes on, but the partner does not know. Told with the failed messages (`failed`); [what to do](runbook.md#in-app-acknowledgement-not-delivered) |
| `missing-acknowledgement` | An outbound message has been `delivered` to its partner for `acknowledgementWithinMinutes` and no CONTRL or MDN acknowledged it (an inbound message, delivered to the ERP, waits for none). Only an interchange that asked for a CONTRL waits for one: set `acknowledgementRequest` in the envelope of the flows whose partners send them |

**Set them up** per environment, in either place:

- **Through the API** (#548): an administrator saves an environment's settings, the same entry as
  in the file below, on the console's *Alerts* page or with
  `PUT /api/environments/{environment}/alert-settings`; `GET` reads them back with `savedAt`.
  They are kept in the database (`api.alert_settings`, migration 0030), and **every sweep reads
  them**: a change applies within a minute, without a restart, and they take the place of the
  file's entry for that environment: saved with no channel, they turn its alerts off, whatever
  the file says. Saving is in the audit log (`alert-settings.save`).
- **In the file** `alerts/alerts.json` of the configuration folder (`./config` by default), from
  [`alerts.example.json`](../services/worker/alerts.example.json), then restart the worker
  (`docker compose up --detach worker`). An environment with settings saved through the API does
  not use its entry.

`consoleUrl` is where the links of the alerts go: `https`, or `http` to the machine itself
(`localhost`, `127.0.0.1`, `[::1]`), without credentials, as for webhooks. Their readers sign in
there. Saving anything else is refused (400), also when only another setting changes. In the file,
or saved before this rule (#634), it is still used, since a link is worth less than the alert; the
worker says so at start for the file (`consoleUrl must use https` in `docker compose logs worker`).

```bash
curl --fail-with-body -X PUT -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' https://edi.example.org/api/environments/production/alert-settings \
  -d '{"failed": true, "stuckAfterMinutes": 60, "acknowledgementWithinMinutes": 1440,
       "consoleUrl": "https://edi.example.org",
       "channels": [{"type": "email", "to": ["edi-team@example.org"], "endpoint": "alerts-mail"}]}'
```

The file:

```json
{
  "consoleUrl": "https://edi.example.org",
  "environments": {
    "production": {
      "failed": true, "stuckAfterMinutes": 60, "acknowledgementWithinMinutes": 1440,
      "channels": [
        { "type": "email", "to": ["edi-team@example.org"], "endpoint": "alerts-mail" },
        { "type": "webhook", "url": "https://hooks.example.org/libredi", "endpoint": "alerts-hook" }
      ]
    }
  }
}
```

- **Each channel names an outbound endpoint of the connectors** (`connectors/connectors.json`):
  an `smtp` endpoint for an email, a `webhook` endpoint for a webhook. The endpoint holds the
  server, its credentials, the recipients (`to` of the SMTP endpoint: list the same addresses in
  the channel) and the secret that signs the webhook ([connectors](connectors.md#endpoints)). Only
  the connectors reach the Internet.
- `null` turns an alert off (`"stuckAfterMinutes": null`); a missing setting takes its default
  (failed: true, stuck after 60 minutes, no acknowledgement alert). `"failed": false`, saved in the
  console or through the API, also silences the Prometheus alert
  [LibrediMessagesFailed](runbook.md#libredimessagesfailed) in that environment: nobody is told of
  a failed message any more. The worker refuses to start on
  a file it cannot use, and says every problem at once. The API refuses settings the same way
  (400, every problem); a saved row the worker cannot use (edited by hand) is logged at each sweep
  (`the alert settings saved through the api cannot be used`), and the file's entry is used.
- **How it runs**: every replica of the worker looks every 30 seconds for the schedules that are
  due (`worker.schedules`); each minute gives one sweep per environment, which one replica takes
  (queue `worker_schedules`), one at a time per environment. The sweep looks at the messages
  received in the last 9 days, sends at most 100 incidents (the others the next minute, oldest
  ids first), and records each alert in `worker.alert_sends`, in the same transaction as the job
  that carries it to the connectors.
- **An alert that could not be delivered** (the SMTP server refused it, the webhook answered an
  error) is sent again 5 minutes later, up to 6 attempts while the incident lasts; the worker logs
  `an alert was not delivered`, then, at the last, an error that it gave the alert up: check the
  endpoint of the channel. Each alert carries the incident's id (`Libredi-Event-Id`,
  `Idempotency-Key`), so a receiver can drop a repeat. A channel is known by its recipients or its
  URL: changing only its `endpoint` sends nothing again.
- **Check** what was sent:

  ```bash
  docker compose logs worker | grep -E '"alerts sent"|not delivered|no alert settings'
  docker compose exec postgres psql -U libredi -d libredi -c "SELECT status, count(*), max(at) FROM worker.alert_sends GROUP BY status;"
  ```

The console's *Alerts* page lists the incidents that wait now (found as the sweeps find them, with
the thresholds saved through the API, or else the defaults: failed, or in a step for 60 minutes,
no acknowledgement check) and their acknowledgements (`api.alert_acknowledgements`).
Acknowledging does not stop the worker's alerts: it tells the team that someone is on it. A failed
message whose alert is acknowledged no longer counts in `LibrediMessagesFailed`. The page
shows and changes the settings saved through the API, and says where the alerts are set; it does
not read or write the file.

**A test alert** (*Send a test alert*, or
`POST /api/environments/{environment}/alert-settings/test`) goes to each channel saved through the
API: the request is recorded (`api.alert_tests`), and the next sweep of the environment takes it,
once, and sends an alert of kind `test` through the connectors, like any alert.

- **The worker logs** `test alert sent`. For a channel it could not send to, it logs `a test alert
  could not be sent to a channel`, and `test alert not sent to any channel` when none received
  it. A delivery that fails later is logged as `an alert was not delivered, and is not sent again`.
- **Without saved settings with a channel**, the API answers 409: it cannot tell the channels of
  the file.
- **One request waits at most per environment**: another is 409 until a sweep takes it. A request
  waits while the environment alerts from the file or has no channel. After 10 minutes, no sweep
  is going to take it: a new request replaces it, and the worker drops it rather than send a test
  nobody is waiting for.

The certificate and host key alerts of the connectors (#329) are in their logs and in the gauge
`libredi_connector_certificate_expiry_timestamp_seconds` ([below](#a-certificate-or-a-host-key)), not
in these emails yet.

## A queue that does not drain

On `main`: the queues `messages`, `worker_events` and `worker_schedules` of the worker, and
`connectors_deliver` of the connectors ([architecture](architecture.md) says who reads each).
`scripts/check-postgres.sh` says when a job of one has been ready for more than 10 minutes, and
`LibrediQueueStuck` alerts on it ([PostgreSQL](#postgresql)).

```bash
scripts/check-postgres.sh --verbose
docker compose exec postgres psql -U libredi -d libredi -c "SELECT queue_name, queue_length, oldest_msg_age_sec FROM pgmq.metrics_all();"
```

`oldest_msg_age_sec` is since the oldest job was sent: a job tried again while a partner's server is
down is old too. The alert and the script count since a job was ready to be taken.

**Whose jobs wait?** The consumers take turns between partners, and between endpoints, so one that
has thousands waiting does not hold back the others (#811). This lists the ten with the most, as
`<environment>/<partner id>` in `messages` and `<environment>/<endpoint>` in `connectors_deliver`:

```bash
docker compose exec postgres psql -U libredi -d libredi -c "SELECT headers->>'x-pgmq-group' AS whose, count(*) AS jobs, min(vt) AS first_ready FROM pgmq.q_messages GROUP BY 1 ORDER BY 2 DESC LIMIT 10;"
```

| The queue | Likely cause | What to do |
| --- | --- | --- |
| `messages` grows | No worker runs, or the workers cannot keep up | `docker compose ps worker`; add replicas: `docker compose up --detach --scale worker=4` |
| `connectors_deliver` grows | No connector runs, or a destination does not answer (retries) | `docker compose logs connectors`: an endpoint that refuses or times out |
| `worker_events` grows | The worker does not read results | As for `messages` |
| `worker_schedules` grows | The worker's sweeps (alerts, retention) fail or no worker runs | `docker compose logs worker \| grep -E 'sweep\|retention'`; one job a minute per environment is normal while it waits |
| One job is read again and again | A job that outlasts its lease, or a poison job | It reaches the dead-letter queue after its last attempt, and a poison job at once (#312, in `@libredi/queue`) |

The same query lists the dead-letter queues (`messages_dlq`, `worker_events_dlq`,
`worker_schedules_dlq`, `connectors_deliver_dlq`): **a `_dlq` whose `queue_length` is not 0 is
the one to look at** ([below](#the-dead-letter-queue)).

A replica can be killed at any time: an abandoned job comes back once its lease expires, and its
step is idempotent.

## The dead-letter queue

Each queue has one, where a job goes after its last attempt or when it cannot be read. A letter is
`{id, message, reason, attempts}`: the id of the job in its queue, the job itself, why it failed
and how many times it was tried. Its `id` is a string, in the connectors (Go) as in the worker
(TypeScript), as #312 decides. The connectors write `connectors_deliver_dlq`, and the worker
`messages_dlq`, `worker_events_dlq` and `worker_schedules_dlq` (migrations `0011` and `0016`).

**See what there is**, however many: how many letters, whose they are, the kind of their error,
and what can be done with them.

```bash
scripts/dead-letters.sh list connectors_deliver
```

| `fate` | The letter | What to do |
| --- | --- | --- |
| `waits` | Its job was not done. A CONTRL for a partner waits whatever became of the message it answers | Fix the cause, then `send` |
| `alert` | An alert that was not sent | Nothing: the worker sends it again by itself while its incident lasts |
| `unsure` | A mail whose server did not say whether it took it (`UNCONFIRMED`) | Ask its recipient. If it did not come, send that letter: `send connectors_deliver --letter <msg_id> --yes`. If it did, remove it: `purge connectors_deliver --letter <msg_id> --yes` |
| `replay` | A step of the worker whose message is `failed` | [Replay the message](#a-letter-of-the-workers-pipeline-messages_dlq) |
| `replayed` | Its message was replayed since, or the same file by another replay | Nothing: sending it too would deliver the file twice |
| `done` | Its message was delivered or acknowledged, or refused by the partner (`CONTRL_REJECTED`), who has the file then; or it is a duplicate, or past its retention | Nothing |
| `scheduled` | A sweep of the alerts or of the retention | Nothing to send: the next one does its work. Why it failed is in its reason |
| `unreadable` | It names no message | Find who sent it, below |

**Read one** whole, with the text of its error, which can quote the partner's file (the table of a
pgmq queue is `pgmq.q_<queue>`):

```bash
docker compose exec postgres psql -U libredi -d libredi -c "SELECT msg_id, enqueued_at, message->>'reason' AS reason, message->>'attempts' AS attempts FROM pgmq.q_connectors_deliver_dlq ORDER BY msg_id LIMIT 20;"
docker compose exec postgres psql -U libredi -d libredi -c "SELECT jsonb_pretty(message) FROM pgmq.q_connectors_deliver_dlq WHERE msg_id = 42;"
```

**Fix the cause first**: the reason says what failed (a refused password, a host key that
changed, a folder that does not exist). Sending the job again before that only fills the queue
again.

**A job that breaks its schema** goes to the dead-letter queue at once, never tried and never
acted on (#401): every consumer checks the job it reads against the JSON Schemas of
`contracts/jobs` (the envelope, then the payload of its type and version) before anything else.
The reason says where and which rule, never a value of the job:

| Consumer | Reason |
| --- | --- |
| connectors (`connectors_deliver`) | `invalid transport.deliver job: the payload is not valid: /payload/fileName: pattern` |
| worker (`messages`, `worker_events`) | `InvalidJobError: the job envelope is not valid: /messageId must match format "uuid"` |

Such a job was written by something other than the service that owns the queue, or by an older
or newer release: find the sender before anything else, and do not send the letter again as it
is. The connectors send the worker no result for a job whose envelope breaks its schema (its
message id cannot be trusted); for a valid envelope with a payload that does not, the message
goes to `failed` with the code `INVALID_JOB`.

> **The state of the message follows a delivery sent again.** When a delivery fails for good,
> the connectors report it and the worker moves the message to `failed`. Once the cause is fixed,
> send the letter again, below: when the connectors deliver the file, the worker moves the message
> **`failed` → `delivered`**, and the audit log records it (`message.late-delivery`, ADR 12). Do
> not also replay the message: a replay is a new message, with a new delivery of its own, and the
> ERP would receive the file twice. Replay only to run the message again with other mapping
> versions ([below](#a-failed-message-and-replay)).

**Send them again**, one first to see that the cause is fixed, then the rest:

```bash
scripts/dead-letters.sh send connectors_deliver --limit 1 --yes
scripts/dead-letters.sh send connectors_deliver --group production/erp-orders --per-minute 600 --yes
```

- Only the letters that wait go: never one whose message was delivered or replayed since. A mail that
  may have arrived, or an alert, goes only when you name its letter.
- The CONTRL of a message received goes the same way, whatever the state of its message, which does
  not wait for it: never replay the message for it, since a replay answers the partner nothing more
  (#606). The name of its file ends in `.contrl.edi`. The history of the message then says that it is
  on its way, and its alert ends. The api sends one again too
  (`POST /environments/{environment}/messages/{id}/acknowledgements/{sha256}/resend`, #684).
- They go by thousands, each thousand in one transaction: a letter is either back in the queue or
  still dead, and a command that was stopped can be run again.
- Their attempts are counted from 1 again. The endpoints are served in turn, so 100,000 deliveries
  for one do not hold back the others. `--per-minute` spares a server that has just come back; each
  run counts from its own start, so two at once send twice as fast.
- It takes the letters there are when it starts, not those that fail again meanwhile.
- Without `--yes`, it shows which would go and changes nothing.
- Do not replay a message whose letter you sent again: nothing can tell that the file is on its way.

**Remove those nobody needs**, by their age in days:

```bash
scripts/dead-letters.sh purge connectors_deliver --older-than 90 --yes
```

It removes what is `replayed`, `done`, `scheduled`, `alert` or `unreadable`: look at what it shows
without `--yes`, as an alert that was never sent is among them. It never removes a letter whose job
is still to be done, or may be (`unsure`), nor one that keeps the error of a message that is still
`failed`. One that you settled with the partner, and that nobody is to send, goes by its name:
`purge connectors_deliver --letter <msg_id> --yes`. Nothing removes dead letters by itself.

The audit log has an entry for each batch sent or removed (`dead-letters.send`,
`dead-letters.purge`): the queue, how many letters, the first and the last, and the database role.

What a delivery sent twice does depends on the endpoint:

- **A webhook**: the call carries a key of the delivery as `Idempotency-Key` (the SHA-256 of the
  message id, the endpoint, the file name and the file's SHA-256), so an ERP that checks it
  imports the file once. Two files of one message have two keys.
- **A drop folder or an SFTP server**: there is no key. The connector compares by SHA-256: a file
  already there with the same content counts as delivered, and a different file under the same
  name is refused (`CONFLICT`) rather than overwritten.
- **A mail**: the recipient gets a second mail, with the same Message-ID, which few mail servers drop.
  When the delivery failed with `UNCONFIRMED`, the mail may have gone: ask the recipient first, and
  send the letter again only if it did not come. If it came, there is nothing to send: the message
  stays `failed`.

A `CONFLICT` on an interchange or a CONTRL sent to a partner (`12.edi`, `12.contrl.edi`, named
after their control reference) means that something else writes those names in that folder.
Partners that share one endpoint do not: the worker adds the message id to their names. Two
endpoints that reach one folder do, and the worker cannot tell: set `fileNames` to `per-message` in
the settings of their flows, beside the endpoint of `acknowledgements` for the CONTRLs
([names](../contracts/flow/README.md#the-names-of-what-goes-to-a-partner)). Then, for the file
refused:

- **an interchange**: its message is `failed`; replay it, and it leaves under a new reference;
- **a CONTRL**: its message is the order it answers, which the ERP has. **Do not replay it: the ERP
  would receive the order again.** Send the letter of the CONTRL again under a name that is free,
  as the owner, in one transaction (here `12-again.contrl.edi`, for the letter 42):

```bash
docker compose exec postgres psql -U libredi -d libredi -v ON_ERROR_STOP=1 -c "BEGIN; SELECT pgmq.send('connectors_deliver', jsonb_set(message->'message', '{payload,fileName}', '\"12-again.contrl.edi\"')) FROM pgmq.q_connectors_deliver_dlq WHERE msg_id = 42; SELECT pgmq.delete('connectors_deliver_dlq', 42::bigint); COMMIT;"
```

### A letter of the results (`worker_events_dlq`)

The result of a delivery is tried for three days, every 5 minutes at most, so that a database that
could not write for a night (a full disk) needs nobody. One is given up at once when its message is
not known, or when it is not valid. Its message stays `mapped`, though the connectors delivered its
file, or gave it up: nothing else says so. **Once the cause is fixed, send the letters back**, which
is always safe, as a result recorded twice changes nothing:

```bash
scripts/dead-letters.sh send worker_events --yes
```

The result of a CONTRL stays when its message was delivered meanwhile, as its `fate` is then `done`.
Send that one (here the letter 42) by hand, as the owner:

```bash
docker compose exec postgres psql -U libredi -d libredi -v ON_ERROR_STOP=1 -c "BEGIN; SELECT pgmq.send('worker_events', message->'message') FROM pgmq.q_worker_events_dlq WHERE msg_id = 42; SELECT pgmq.delete('worker_events_dlq', 42::bigint); COMMIT;"
```

### A letter of the worker's pipeline (`messages_dlq`)

A pipeline job (reading, mapping, writing the ERP files) that fails is tried again for about 50
minutes (16 attempts, the delay doubling from 5 s up to 5 minutes). While the translator does not
answer or the archive's disk is full, it waits instead, without spending its attempts, for up to
three days: an outage needs nobody but to end it ([failure modes](failure-modes.md)). When the
worker gives a job up:

- **Its message is `failed`, at once**, with the code `PROCESSING_STOPPED` and a sentence that
  names the step, the attempts and the reason. It is moved in the same transaction as the letter,
  so the two never disagree. It shows in *Messages* with the state `failed`, in the alert on failed
  messages, and on its page, which says what to do. Only while the message is still at the job's
  step: a stray or duplicate job of a message already further on (mapped, delivered) leaves it as
  it is, with a `warn` line, so that a send-back never delivers a file twice.
- **Error log lines** say so: the job's line (`"msg":"job"`, `"result":"dead"`) and
  `"msg":"message processing stopped"`, with the message id, the type of the job and the kind of
  the error (never its text, ADR 14). A retry or a lost lease is a `warn` line.
- **Given up at once**, without the 50 minutes: a request the translator refuses (a 4xx but 404, 408
  and 429), and a step that finds its message moved on by another attempt.
- **A file that the archive has lost** is given up at the third attempt, about 15 seconds later: the
  message fails with `ARCHIVE_FILE_MISSING` or `ARCHIVE_FILE_DAMAGED`. Restore the archive from a
  [backup](backup.md), then replay the message.
- **The letter keeps the whole error**, to read as above with `pgmq.q_messages_dlq`.

**Send such a message back by replaying it**, once the cause is fixed: from its page, or many at
once from *Messages* (state `failed`, select, *Replay*), with **the versions its flow runs now**,
which the console proposes by default; or `POST /environments/{environment}/messages/{id}/replay`
with no `mappings` and an `Idempotency-Key` (required: a client that retries gets the same
replay back). Do not move its letter back to `messages`: the message is `failed` now, and a
step starts only from the state it expects, so the job would do nothing. Its letter stays as a
record, and `scripts/dead-letters.sh purge messages --older-than 90 --yes` removes it once the
message is replayed.

An ERP file that the ERP format cannot write from what the mappings gave (a value it requires is
missing from the partner's document) fails the message with `ERP_FILE_NOT_WRITTEN` and the
reason, rather than leaving it `mapped` with a letter.

## A failed message, and replay

On `main`: the console lists messages by state (*Messages*, state `failed`) and shows each one with
its file, segment by segment, and the panel of its problems in plain language, with the code, the
segment and what to do (#335); the codes and what to do are in
[validation errors](validation-errors.md).

1. **Read why it failed**: the problem panel, or `libredi inspect` on the downloaded file:

   ```bash
   pnpm --filter @libredi/cli libredi inspect ~/Downloads/orders.edi --registry ~/.local/share/libredi/registry
   ```

2. **Fix the cause**: the partner sends a corrected file (it arrives as a new message), or the
   mapping or the partner overrides are changed, tested (`libredi test`) and promoted.
3. **Replay** the message with the versions its flow runs now (the default, #439) or a chosen
   mapping version (#271; from the console, #370; many at once from *Messages*, #124). A replay
   is a **new message**, linked to the original, which keeps its state and history;
   it is recorded in the audit log and delivered on purpose, with its own idempotency key. A failed,
   delivered or acknowledged message can be replayed, and a duplicate with other bytes than its
   original, not one still in progress. In production,
   only promoted mapping versions can be chosen. A request repeated with the same Idempotency-Key
   gives back the same replay.

   **No file is delivered twice by mistake.** A replay that would deliver again what was delivered,
   or is on its way, is refused with 409 (`WOULD_DELIVER_AGAIN`) unless the request asks for it
   (`"deliverAgain": true`; the console asks): the message was delivered or acknowledged, or its
   partner refused it after the delivery (`CONTRL_REJECTED`), a part of its files arrived before
   another failed it, a replay of it went through or is still running, or some of its interchanges
   were received already in another message
   ([`INTERCHANGE_RECEIVED_ALREADY`](validation-errors.md#interchange_received_already)). A replayed
   message stays `failed`: the list and the api (`replay`) show which message took it over, and its
   state. So *Messages*, state `failed`, select all, *Replay* may be done again the next day: "all"
   leaves out what was replayed, and the api refuses the rest one by one.

   **A replay does not answer the partner again** (#606): an inbound interchange gets one CONTRL,
   when its file is first read. Only a file refused before it was answered (an unknown sender, a
   flow that could not run) is answered by its replay. When the replay accepts what the CONTRL
   rejected, tell the partner: it may send the interchange again.

   **Which versions a replay runs** (#452): exactly those recorded on it when it was replayed
   (`replay_mapping_version_ids`), whatever the flow chains by the time it runs, a retired version
   included (a version is retired, not deleted, to be replayed); the move to
   `mapped` and the output record them, and the console shows them. The rest of the flow (its ERP
   format, envelope and endpoints) is the flow as it is when the replay runs. A message that is not
   a replay runs the versions its flow chains when each step runs.

A message failed with **`FLOW_NOT_CONFIGURED`** found its flow unable to run: no flow, a mapping
version missing, no ERP format or destination endpoint, a draft in production. The message says
which. Fix the flow (import it again in test, then promote it), then replay the message: retrying
the job would find the same flow. A message that had no flow, because its file came before the flow
or while it was disabled, is replayed with the one that handles it now. When several could (two on
the endpoint, or the partner's when none takes the files of the endpoint), the replay asks which
one.

## Interchanges received again

The worker processes an interchange once, whatever file it comes in: one whose sender, recipient
and control reference (UNB) were received already in the environment is recorded as a `duplicate`
of the first, not processed, and answered with a CONTRL that rejects it with 26 (duplicate
detected); a file that repeats some of its interchanges among new ones fails whole with
[`INTERCHANGE_RECEIVED_ALREADY`](validation-errors.md#interchange_received_already) (#556). The
audit log records each (`message.duplicate-interchange`), and `scripts/check-postgres.sh` counts
them for the last hour (`libredi_postgres_duplicate_interchanges_last_hour`), which
`LibrediInterchangesReceivedAgain` alerts on.

- **A partner that sent a file again** (a retry of its own, a second route): nothing to do, the
  first was processed.
- **A partner whose control references start again** (a new system, a counter reset): its new
  orders are refused as duplicates of old ones. In the console (*Messages*, state `duplicate`),
  compare each with its original; replay those that are new, one by one, from the page of each: it
  asks you to say that you looked at its orders (`newOrders` in the api, which refuses one whose
  bytes are those of its original). Tell the partner that they are processed, since its CONTRL said
  duplicate (26) and a replay does not answer again, and ask it to number its interchanges on from
  where it was. The replay of a duplicate claims nothing: replay each such message once. A later
  copy from the partner is a duplicate of the first original, still.
- **A replay of a file that failed its checks** claims its interchanges, which the file itself did
  not do. If the partner also sent it again, corrected, **under the same control reference**, the
  worker processes the one it reads first, and the other is its `duplicate`: one order for the ERP.
  Under another reference, as when its system exports the file again, nothing links the two: **the
  ERP receives the order twice**. So look for the partner's copy before you replay: if there is one,
  it also holds the correction, and there is nothing to replay. Once a replay is processed, tell the
  partner not to send the file again: a copy would be answered as a duplicate (26), or be a second
  order.
- **A replay of a file that was processed**, by itself or by another replay, claims nothing and is
  processed again, as asked: the ERP receives its orders each time.
- **An interchange its partner did not send**: a claim is only as sure as the endpoint the file
  came through. The sender of an interchange must be an identifier of the endpoint's partner, so
  only a file that reached that endpoint can claim that partner's references, and no other partner
  of the environment may own the sender too (`SENDER_AMBIGUOUS`). Keep the endpoints authenticated
  ([threat model](threat-model.md)), and replay a real order refused this way.
- **Messages received before migration 0031** claimed nothing: an interchange received before the
  upgrade and sent again after it is processed again. So did, until #847, those of a partner whose
  identifier has no qualifier. One whose reference is longer than 14 characters is now refused
  (`VALUE_TOO_LONG`).

## Backups and restore

On `main` (#270, encrypted and checked since #402, the SFTP gateway since #436). Full reference,
with the cron lines: [backup and restore](backup.md). A machine lost: [disaster
recovery](disaster-recovery.md), which also says what to keep apart from the backups.

```bash
scripts/backup.sh --recipients /etc/libredi/backup-recipients.txt \
  --sign-key /etc/libredi/backup-signing.key \
  --out /backups/libredi-$(date +%F) --archive ./data/archive
scripts/verify-backup.sh /backups/libredi-2030-10-15 --signer ~/backup-signing.key.pub \
  --identity ~/libredi-backup.key
```

- Every night, from cron, with the stack running. The backup is encrypted with age to the public
  keys of the recipients file (**the private key is not on the server**), and signed with the
  server's SSH key, which a restore checks. Copy the folder off the
  machine and keep several generations. `.env` and the `secrets/` (and `alertmanager/`) of the
  configuration folder are not in it by default: keep a copy apart, encrypted to the same keys
  (they hold the database password and the private sealing keys of the secrets;
  [what to keep](disaster-recovery.md#what-to-keep-off-the-machine)).
- **Every week, check the latest backup** with `verify-backup.sh`, where the private key is: it
  restores the backup into a throwaway database and checks every archive object against it.
  `LibrediBackupNotVerified` reminds you after 8 days.
- Restore (stops at checking without `--yes`):

  ```bash
  docker compose stop api worker connectors sftp-gateway
  scripts/restore.sh /backups/libredi-2030-10-15 --signer ~/backup-signing.key.pub \
    --identity ~/libredi-backup.key --archive ./data/archive --keep-numbering --yes
  docker compose up --wait
  ```

  `--keep-numbering` when the database in use still works, `--advance-numbering <n>` when it is lost:
  a reference sent twice is a duplicate for the partner ([restore](backup.md#restore)). The database
  in use is set aside, not deleted.

- **The private key is lost**: the backups made with it cannot be opened. Make a new key pair at
  once, put the new public key in the recipients file, and take a backup.

## The check of the archive

The database says which files it refers to; the archive holds them. `scripts/check-archive.sh`
checks one against the other, on the running stack, and changes neither:

```bash
scripts/check-archive.sh
```

It looks for every file the database refers to, compares its size, and counts the files that nothing
refers to, in little memory and without a long transaction. Run it after a restore, after a move of
the archive, and after any trouble with its volume, as the user that runs the stack; one at a time.
It reads the list of the files from the database and looks at each one on the disk, as a backup
does.

With `--read`, it reads every file too and checks its bytes, at 20 MiB a second at most (`--rate`):
the only way to find a file that the disk damaged before someone needs it. `--part 3/30` takes a
thirtieth of the archive, so that a month of nights reads all of it:

```cron
30 3 * * * cd /srv/libredi && scripts/check-archive.sh --metrics /var/lib/node_exporter/textfile --read --part $(( $(date +\%s) / 86400 \% 30 + 1 ))/30 >/var/log/libredi-archive-check.log 2>&1 || logger -p user.err -t libredi "the check of the archive failed: see /var/log/libredi-archive-check.log"
```

With `--metrics`, each part leaves its result to Prometheus, and three alerts read it
([runbook](runbook.md#the-archive)): `LibrediArchiveNotSound` tells of files that are missing, damaged
or unreadable until their part is checked again, `LibrediArchiveCheckStopped` of a check that did not
go to its end, and `LibrediArchiveNotChecked` of a part that its night forgot. They need a first
result: run the line once by hand. Without Prometheus, leave `--metrics` out: the exit code and the
log say the same.

| Exit code | Meaning |
| --- | --- |
| 0 | Every file the database refers to is there, with its size; intact too, with `--read` |
| 1 | Some are missing, damaged or unreadable: one line each, with the messages that need it, five at most. Also when the check then stopped: it says so |
| 2 | The check could not be made to its end, and found nothing wrong before: the archive or the database does not answer, a wrong option, an interruption. It gives the command that goes on |

What a line says, and what to do:

| Line | What it is | What to do |
| --- | --- | --- |
| `MISSING` | The database refers to a file that is not there: the message cannot be downloaded, replayed or delivered again | Bring that file back from the latest backup that has it, as below. A file of the last day may be in no backup: ask the partner, or the ERP, to send it again; the same bytes take the same place, and the message finds them |
| `DAMAGED` | Its bytes are no longer those that were stored: the disk, or a change made by hand | As above: the good file takes the place of the damaged one. Look at the disk too (`dmesg`, its SMART report): one damaged file is seldom alone. Run `--read` without `--part` |
| `UNREADABLE` | The disk gave an error instead of the file, or of the list of a folder (`objects/2c/f2/`): the files of that folder that messages need are then told one by one | Look at the disk and at the rights on the folder first, then as above |
| `orphan` (with `--orphans`) | Nothing refers to it: a file the intake refused, the text of an alert, the file of a job that did not end | Nothing: [retention](#retention), once applied, removes it a month after it was last stored, except what was there before its first sweep, or that a restore made the database forget |
| `stray` | Something that Libredi did not put there | Look at who did, and remove it by hand |

Files stored in the last day that nothing refers to, and those that retention is about to remove,
are counted apart: both are normal. With `--database <name>`, the check is made against another
database of the same server: a copy restored beside the one in use, before it takes its place.

**To bring one file back from a backup**, without touching the database (`restore.sh` replaces it):
the files of the archive are in `archive.tar.age`, each at its place. Where the private key is:

```bash
file=objects/2c/f2/2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
umask 077
age -d -i ~/libredi-backup.key /backups/libredi-2030-10-15/archive.tar.age | tar -x -O "$file" >~/found
sha256sum ~/found
```

The sum must be the last part of the name: the file is then the right one (an empty `~/found` means
that this backup does not have it). On the machine of the stack, in its folder, put it in its place
for the user of the services (`LIBREDI_UID` and `LIBREDI_GID` of `.env`, here 10001), remove the
copy, and check again:

```bash
folder=./data/archive/$(dirname "$file")
sudo install -d -m 0750 -o 10001 -g 10001 "$(dirname "$folder")" "$folder"
sudo install -m 0440 -o 10001 -g 10001 ~/found "./data/archive/$file"
rm ~/found
scripts/check-archive.sh --read
```

## Storage

On `main` (#402). `scripts/check-storage.sh`, from cron every 10 minutes, measures the volume of the
database, the archive folder, the backup target and, when it is another one, the disk of the system,
in space and in files (inodes), and says when one is past 80 % or 90 %
([backup alerts](backup.md#alerts)).

```bash
scripts/check-storage.sh --archive ./data/archive --backups /backups --verbose
docker compose exec postgres psql -U libredi -d libredi -c "SELECT pg_size_pretty(pg_database_size('libredi'));"
docker compose exec postgres psql -U libredi -d libredi -c "SELECT relid::regclass, pg_size_pretty(pg_total_relation_size(relid)) FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 10;"
du -sh ./data/archive /backups
docker system df
```

| The volume | Likely cause | What to do |
| --- | --- | --- |
| `database` | Messages and the audit log grow with traffic, and messages go only once [retention](#retention) is applied; a queue that does not drain; dead tuples after a large purge | Check what retention reports, and apply it; drain or [redrive](#the-dead-letter-queue) the queues; `VACUUM (ANALYZE)` the largest tables; grow the volume |
| `archive` | Every file received or sent is kept as long as a message refers to it, so until [retention](#retention), once applied, removes the message | Check what retention reports, and apply it; grow the volume. Never delete objects by hand: the database refers to them |
| `backups` | Old generations are kept | Remove the oldest once they are copied off the machine; grow the target |
| `system` | The logs of the machine, packages, a folder of `/home` | `journalctl --vacuum-size=500M`, `du -xsh /var /home` |
| any, out of files | The archive is one file per object, small files | Move the archive to a file system made with more inodes (`mkfs.ext4 -N`), or to XFS |
| any, filling fast | A partner sends far more than usual, or a loop | The messages of the last hour by partner in the console; [limits per partner](https://github.com/imapanda/libredi/issues/398) |

Docker's own files (images, build cache, logs of the containers) share the disk on one machine:
`docker system df` shows them, `docker image prune` and `docker builder prune` free them. After an
upgrade, the images of the earlier version stay until you prune them. The logs of each container
are capped at 100 MB (below).

## What is kept, and for how long

What Libredi keeps, and what removes it. Messages and their files go with
[retention](#retention), which is a dry run until you apply it: until then, nothing of the business
data is removed.

| What | Kept | What removes it |
| --- | --- | --- |
| Messages, their transitions, interchanges, documents and outputs (`api.*`) | Their retention, from when they were received: production 6 years, 10 for invoices; test 90 days ([policy](../contracts/retention/README.md)). Longer while on legal hold, or while a later duplicate of them stays | The [retention](#retention) sweep of the worker, every hour, once `LIBREDI_RETENTION_APPLY=on`; until then it only reports them |
| The audit log (`api.audit_log`) | For ever | Nothing, by design: no service may change or remove an entry. It says what each retention sweep removed |
| Archive files | As long as a message refers to them; a month when none ever did, except those of before the first sweep | The retention sweep, an hour after the last message that referred to them went |
| Jobs of the queues (`pgmq.q_*`) | Until they are done: a job done is deleted, not archived (the `pgmq.a_*` tables stay empty) | The service that does the job |
| Dead letters (`<queue>_dlq`) | Until a person sends them again or removes them | [A person](#the-dead-letter-queue), with `scripts/dead-letters.sh` |
| Alerts sent (`worker.alert_sends`, #447) | 90 days after they were sent | The alert sweep of the worker |
| Files left in the SFTP gateway (`in/.processed` of each partner) | The days given to `scripts/sftp-gateway.sh rules --keep-processed`, from their upload; without it, for ever | A rule of the gateway, every night: they are copies of what the archive holds ([the gateway's disk](sftp-gateway.md#the-gateways-disk)) |
| Logs of the containers | 100 MB per container: 5 files of 20 MB (of 10 MB for the proxies) | Docker, the oldest file first (`logging` in `compose.yaml`) |
| Backups | As your schedule keeps them | Your clean-up ([backup](backup.md#schedule)): a backup still holds what retention removed after it was made |
| API tokens | Expired and revoked ones stay listed | Nothing: they no longer open anything |

Until retention is applied, the database and the archive grow with the traffic: watch them with
`scripts/check-storage.sh` ([above](#storage)) and plan the size of the disk for the retention of
production. At 100,000 orders a day, the database grows by 10 to 14 GiB a month
([performance](performance.md#end-to-end-on-the-compose-stack)). The audit log is nearly a fifth
of it, and no retention removes it.

## Retention

Every hour, the worker sweeps each environment (`retention-test` and `retention-production` in
`worker.schedules`, on a queue of their own, `worker_retention`, so that no alert waits behind
them) with the [retention policy](../contracts/retention/README.md) of
`config/retention/retention.json`, or Libredi's defaults without that file. It is a **dry run** by
default: it only logs what is past its retention.

```bash
docker compose logs worker | grep '"msg":"retention'
```

`retention is a dry run` gives, for an environment, how many messages are past their retention
(`pastRetention`, counted up to 10,000), the oldest (`oldest`), and how many more would be without
their legal hold (`onLegalHold`).

> **Applying retention deletes business data for good**, from the database and from the archive:
> messages, their history and their files. Only a backup made before brings them back. Before you
> apply it, read the dry run, check the policy with whoever is in charge of your legal
> obligations, and check that last night's backup is there and was verified
> ([backups](#backups-and-restore)).

Then apply it: `LIBREDI_RETENTION_APPLY=on` in `.env`, and `docker compose up --wait worker`. The
worker says at start which policy it uses and whether it applies it, and warns of a retention below
the defaults.

What a sweep that applies does:

- It removes the messages past their retention, oldest first, with their transitions,
  interchanges, documents, outputs and acknowledgements (the CONTRL files too): 1,000 a job, each
  job its own transaction, and a follow-up job right after, from where it stopped, while more is due
  (up to 100 an hour per environment). A message that is replayed goes like any other: a younger
  replay of it stays, and only loses its link to it. An original received twice waits for its copies,
  and goes at the next hour when they went in a later job. A message's retention
  counts from when it was received, on the database's clock, by the type of its messages (its
  flow's and its documents'), and the longest when it has several. `retention applied` in the log
  says how many went, and `more: true` when a follow-up takes the rest.
- **Only what is done with goes.** A message still in progress (`received`, `parsed`,
  `validated`, `mapped`) never goes: it needs a person or the worker, and the alerts say so. A
  `failed` message that nobody handled, or a `delivered` one whose acknowledgement may still come,
  goes 30 days after its retention; an `acknowledged` one or a `duplicate` at its retention.
- **The database refuses** a retention under the floor of its environment, whatever the policy
  file says: the worker that applies it cannot go below what the database's owner set. Without a
  floor, 6 years in an environment marked as production (`is_production`), a day elsewhere. To
  keep production shorter, which the law of your country may allow, the owner sets the floor; the
  worker says `the retention policy is shorter than the floor` at each sweep and removes no message
  until then (the files already planned for removal still go):

  ```bash
  docker compose exec postgres psql -U libredi -d libredi -c "INSERT INTO api.retention_floors (environment_id, floor) SELECT id, interval '3 years' FROM api.environments WHERE key = 'production' ON CONFLICT (environment_id) DO UPDATE SET floor = EXCLUDED.floor;"
  ```

  Each change of a floor writes an entry in the audit log (`retention.floor-set`,
  `retention.floor-removed`), with the database role and the floor before and after. An
  installation of 1.0.0-rc.1 whose production policy is under 6 years (1.0.0-rc.1 refused only
  under a year) keeps its messages after the upgrade until its owner sets that floor.

- It writes one entry in the audit log (`retention.apply`, by the `worker`): how many messages
  and files, received from when to when, and the policy.
- An archived file goes once no message refers to it: from the database at once, from the archive
  at the first sweep an hour later, unless something refers to it again by then. When a service
  records the same bytes again, its row cancels the removal; while the worker is removing that
  file, the row is refused at once, and the intake answers 503 with `Retry-After`, so that the
  service's retry stores the bytes again. Each record also checks, in its transaction, that its
  file is there: the worker and the api store again the bytes they hold, and a file of the
  connectors that went makes the intake answer 503, for the connectors to write it again. A file
  that cannot be removed (a permission, a disk error) is tried again an hour later.
- **Files that nothing ever referred to** go too, a month after they were last stored: what the
  connectors took and the intake refused, the texts of alerts, what a job stored and did not
  record; not while a delivery or its dead letter names one. Each hour, the sweep looks at the next
  of 720 parts of the archive, so that a month goes through all of it, and plans their removal
  (`files that nothing refers to: their removal is planned`, and `retention.orphans` in the audit
  log); they go an hour later, unless they are stored again by then. A dry run only counts them
  ([the check of the archive](#the-check-of-the-archive) lists them).

  Some never go, because nobody can say what they are. After a restore, the files received since the
  backup are of no message either: the database sees that it missed sweeps or that it is in another
  place, and leaves what was stored in the time between. It leaves what was there before its first
  sweep too.

  **One archive has one database.** The worker leaves the id of its database in the archive when it
  starts, and at each sweep (an empty file, `databases/<id>`). While two databases have left theirs,
  no file goes from the archive, whichever lets it go: the log of each worker says so at every sweep
  (`no file is removed from the archive, which 2 databases use`), with both ids. Messages go from
  each database all the same.

  - **This database is alone**, and took the place of another by other means than
    `scripts/restore.sh --archive`, which forgets the ids there: remove the file of the other id,
    `rm data/archive/databases/<other id>`. Nothing that is there is at risk: a database answers
    for nothing that was stored before its first sweep. Do not give it a new folder: the archive
    holds the files of all its messages.
  - **There are two**: stop the services of one, copy the **whole** folder of the archive for it,
    point its `LIBREDI_ARCHIVE_PATH` at the copy, and remove from each folder the id of the other.

  A copy of a database has its id, and is not told apart: give the folder of the archive to one
  only. Nor is a snapshot of the whole volume of PostgreSQL put back within an hour and a half of
  when it was taken: after one, leave `LIBREDI_RETENTION_APPLY` off for a month, for what was
  received in between to be found by [the check of the archive](#the-check-of-the-archive).
- An original that a partner sent again stays as long as the duplicate that refers to it, and goes
  with it (`keptForDuplicates`).
- A message on **legal hold** stays, with its files, whatever its age. Setting or lifting a hold
  writes an entry in the audit log (`message.legal-hold`, `message.legal-hold-lifted`): the person,
  when the api sets it (`api.set_legal_hold`), or the database role of an operator's `UPDATE`; and
  always the role of the session (`details.role`), which shows when the api spoke for a person.
  Hold one, or every message of a partner, until the hold is lifted:

  ```bash
  docker compose exec postgres psql -U libredi -d libredi -c "UPDATE api.messages SET legal_hold = true WHERE partner_id = (SELECT id FROM api.partners WHERE name = 'Sample Retail');"
  ```

What it does not do:

- **It cannot be undone**, except from a backup made before it. A backup restored later brings
  back what was removed since: the next sweep removes it again.
- A dead letter of a removed message can no longer be sent again: it fails as the message is not
  known.
- It does not touch the audit log, the SFTP gateway's copies, or an environment that is not in
  `worker.schedules` (only `test` and `production` are).

## What loses data

The drills of the backups and the upgrades destroy data on purpose; these commands do it by
accident. None is needed to run Libredi.

| Command | What it destroys |
| --- | --- |
| `docker compose down --volumes`, `docker volume rm`, `docker system prune --volumes` | The database, and the SFTP gateway's host keys and folders: partners refuse a server whose host key changed, and cannot log in without their folder. Restore them from a backup ([backup](backup.md#restore)) |
| Deleting files under `./data/archive` | Files the database refers to: messages that can no longer be read, replayed or delivered again |
| `scripts/restore.sh` with an old backup | Nothing for good: what came in since is in the database that it sets aside (`libredi_before_<time>`), until you drop it. The services go on from the backup, though: messages delivered since are delivered again |
| Restoring over an upgraded database to roll back | Nothing at once, but the tables of the newer migrations stay and the next upgrade fails: roll back into a fresh database ([upgrades](upgrades.md)) |
| Two stacks on one database or one archive folder | On one database, each takes the other's jobs; on one archive, retention no longer removes any file ([retention](#retention)): one stack, one database, one archive |

A partner that sends the same file again (the same bytes) gets a message in the state `duplicate`,
recorded and not processed: replay the original if it must go through again
([replay](#a-failed-message-and-replay)).

## PostgreSQL

`scripts/check-postgres.sh`, from cron every minute, queries PostgreSQL inside its container (as
its superuser, over the local socket: no role or port to add) and says what needs a person; with
`--metrics`, it writes the figures for node_exporter, the alerts below and the dashboard
`libredi-host.json` (storage, backups, PostgreSQL, queues).

```cron
* * * * * cd /srv/libredi && scripts/check-postgres.sh --metrics /var/lib/node_exporter/textfile
```

```bash
scripts/check-postgres.sh --verbose
docker compose exec postgres psql -U libredi -d libredi -c "SELECT pid, usename, state, now() - xact_start AS running, left(query, 80) FROM pg_stat_activity WHERE xact_start IS NOT NULL ORDER BY xact_start;"
```

| Alert | What it means | What to do |
| --- | --- | --- |
| `LibrediPostgresDown` (critical) | PostgreSQL does not answer | `docker compose ps postgres`, `docker compose logs --tail 50 postgres`: a full disk ([storage](#storage)), memory, a crash. `docker compose up --detach postgres` |
| `LibrediPostgresConnectionsHigh` | More than 80 % of the connections are used | [Connections](#connections): count who holds them, then fewer replicas, a lower concurrency, or a larger `LIBREDI_POSTGRES_MAX_CONNECTIONS` |
| `LibrediPostgresConnectionsNearLimit` (critical) | More than 95 % for 2 minutes: the next sessions are refused | The same, now: a worker that starts restarts in a loop, the api answers 500 when its pool grows, a connector does not poll |
| `LibrediPostgresLongTransaction` | A transaction has run for more than 15 minutes | The query above: a job that hangs, a person's `psql` left open. `SELECT pg_cancel_backend(<pid>)`, then `pg_terminate_backend` if it does not stop |
| `LibrediPostgresIdleInTransaction` | A session has been idle in a transaction for more than 5 minutes | The same: it holds its locks and stops vacuum |
| `LibrediPostgresWraparound` (critical) | Transaction ids are more than a billion old | Vacuum does not keep up: `VACUUM (FREEZE, VERBOSE)` the largest tables, and look for what stops it (a long transaction, a slot) |
| `LibrediPostgresReplicationSlotInactive` | A replication slot that no replica uses | Libredi uses none: `SELECT slot_name, plugin FROM pg_replication_slots;`. If you added a replica or a tool that reads the changes (CDC), check with it first; otherwise `SELECT pg_drop_replication_slot('<name>');` |
| `LibrediPostgresDeadlocks` | Deadlocks broken in the last hour | Each job is tried again; many of them are a bug: the PostgreSQL log has the statements |
| `LibrediDeadLetters` | Jobs wait in a dead-letter queue | [The dead-letter queue](#the-dead-letter-queue) |
| `LibrediQueueStuck` | The oldest job of a queue waits for more than 10 minutes, now for every queue | [A queue that does not drain](#a-queue-that-does-not-drain) |
| `LibrediHostDiskFilling` | A disk of the machine is more than 85 % full, when your own node_exporter measures them (the one of the overlay does not: `check-storage.sh` measures the system's disk there) | [Storage](#storage): Docker's own files count too |

Without Prometheus, cron mails what the script prints: a line, and exit 1, for connections,
transactions, transaction ids, replication slots, dead letters and queues not drained; exit 2 when
PostgreSQL does not answer or a query fails or takes more than 10 seconds
(`CHECK_POSTGRES_TIMEOUT`). The time of the check is then left out of the metrics, and
`LibrediPostgresNotChecked` fires: what was not read is not taken for well. Deadlocks and the
disks of the machine need Prometheus.

### Connections

Each replica holds its PostgreSQL connections for as long as it runs, all from the same budget:
`LIBREDI_POSTGRES_MAX_CONNECTIONS` in `.env` (200 when empty), less 3 that only a superuser may
take (`scripts/check-postgres.sh` and the backups connect as one). Beyond it, PostgreSQL refuses
each new session (`53300`, #557).

| Who | Connections | Set with |
| --- | --- | --- |
| A worker replica | `LIBREDI_WORKER_CONCURRENCY` + 8: 12 by default (one per consumer, a pool of 2 for the heartbeats, the scheduler and, with `METRICS_PORT`, the depth of the queues, 3 that listen); 2 fewer with `LIBREDI_WORKER_NOTIFY=off` | `LIBREDI_WORKER_CONCURRENCY` |
| An api replica | Up to 10, opened as requests need them | `LIBREDI_API_DATABASE_CONNECTIONS` |
| The connectors | The deliver concurrency + 4 (8 by default, 68 at most), for the deliveries and the files set aside after failures; 2 for the stored secrets; and 1 for the leases of the endpoints it polls, however many: 11 by default | `deliver.concurrency` in `connectors.json` |
| The SFTP gateway | Up to 5 | `SFTPGO_DATA_PROVIDER__POOL_SIZE` |
| `migrate` | 1, at each start, then it exits | |

So `--scale worker=5` with the rest at one replica takes about 60 + 10 + 11 + 5, under 100 of the
197 ([how many replicas fit](scaling.md#the-connections-of-postgresql)). The worker says at start
how many it takes. When there is no room for them, it stops with `PostgreSQL has no room for this
replica`, rather than take those of the other services: it leaves them 30. Who holds them now:

```bash
docker compose exec postgres psql -U libredi -d libredi -c "SELECT usename, state, count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' GROUP BY 1, 2 ORDER BY 3 DESC;"
```

No service can take them all: the login of the api, of the worker and of the connectors may open
three quarters of them each, and the SFTP gateway's a tenth (147 and 19 of 197). `migrate` sets
these shares at each start, from the budget of that moment. A service past its share is refused
(`53300`, `too many connections for role`) while the others go on: raise
`LIBREDI_POSTGRES_MAX_CONNECTIONS`, then run `docker compose up --detach`. Two installations on one
server share these roles, and so their connections. On a server whose owner may not change the
gateway's role, `migrate` says so and its share is yours to set:

```sql
ALTER ROLE sftpgo CONNECTION LIMIT 19;
ALTER ROLE sftpgo SET idle_in_transaction_session_timeout = '10min';
```

The shares as they are:

```bash
docker compose exec postgres psql -U libredi -d libredi -c "SELECT rolname, rolconnlimit, rolconfig FROM pg_roles WHERE rolname LIKE 'libredi%login' OR rolname = 'sftpgo';"
```

More connections cost memory, 3.4 MB each in use, in the 1 GiB of the container, which 190 of them fill
([measured](performance.md#the-database-at-a-year-of-production-2027-01-01)). Before you run with more
than about 150 in use, whatever `LIBREDI_POSTGRES_MAX_CONNECTIONS` allows, give the postgres service
more memory (`mem_limit` and `memswap_limit`) in `compose.override.yaml`: a container out of memory
loses one of its processes, and PostgreSQL then ends every session to start again.

### Settings

`compose.yaml` starts PostgreSQL with `random_page_cost=1.1` and `jit=off`, as the [measures on a
year of messages](performance.md#the-database-at-a-year-of-production-2027-01-01) call for. They
suppose a disk without a spindle (SSD, NVMe, the volumes of a cloud). On a hard disk, give the
`command` of the service with `random_page_cost=4` in `compose.override.yaml`. An installation on
a PostgreSQL of its own sets both there, and lets the role that runs the migrations create the
extension `pg_trgm`.

## Upgrades

[Upgrades and migrations](upgrades.md) has the policy and the steps. Read the release notes of
every version in between first. An installation made by `install.sh` upgrades with it, from the
folder where `install.sh` is: it puts the files of the new version in place, runs its checks on
the data (and stops there, the old version running, when one lists something to fix), pulls the
signed images, stops the services that take files, backs up, checks the backup and starts the
stack ([the steps](install.md#upgrades)).

```bash
sh install.sh --upgrade --version v<version> --dir ~/libredi \
  --backup-recipients /etc/libredi/backup-recipients.txt --backup-sign-key /etc/libredi/backup-signing.key
docker compose ps
```

A git checkout that builds its images upgrades by hand, with `scripts/check-upgrade.sh` before the
backup ([a git checkout](upgrades.md#a-git-checkout)). The migrations run before the services take
work, each in one transaction; if a step fails, stop the services, restore the backup and start the
earlier version again ([rolling back](upgrades.md#rolling-back)).

## A certificate or a host key

On `main` (#329): the connectors check the certificate of every TLS endpoint (FTPS, SMTPS, IMAPS,
HTTPS webhooks) and the host key of every SFTP server, every 12 hours. They alert 30, 7 and 1 days
before expiry, on expiry, on an untrusted certificate and on a host key that is not the pinned one;
the gauge `libredi_connector_certificate_expiry_timestamp_seconds{endpoint,environment}` gives the time
of the expiry, and the alert `LibrediCertificateExpiring` tells of it 10 days before.

- **A partner's certificate expires**: ask the partner for the new one, and its date of change.
  Nothing to change on our side for a certificate signed by a trusted authority.
- **A host key changed**: confirm with the partner, by another channel than the connection itself,
  that it changed the key on purpose, and get its fingerprint; then put the new fingerprint in the
  endpoint's settings. A key that changed without notice may be an attack: the transfers to that
  endpoint stop until the fingerprint is updated.
  1. Put the new fingerprint in the endpoint's `hostKeyFingerprint` (or its known hosts file).
  2. Restart the connectors: `docker compose restart connectors`. The endpoint's polling
     stopped when the key was refused, and starts again with the restart.
  3. Replay the deliveries that were dead-lettered meanwhile (`LibrediDeadLetters`).
- **A certificate is refused** (not trusted, expired, wrong name): the transfers are tried again
  at every poll and retry, and go through again once the partner presents a trusted
  certificate. For a partner's private authority, put its new certificate in the endpoint's
  `caFile`, then restart the connectors.
- A transfer refused for either reason checks the endpoint at once and alerts, without waiting for
  the next check. `LibrediEndpointUntrusted` fires while
  `libredi_connector_endpoint_untrusted{endpoint,environment}` is 1. A refused endpoint is checked
  again every 10 minutes, so the alert stops soon after the fix (a restart clears it too).
- The certificates of AS2, ours and the partners', have a page of their own, with how to change one
  without a stop: [AS2](as2-gateway.md#changing-a-certificate).

## API tokens

Roles: viewer, operator, admin (#264). A token expires after 90 days unless asked otherwise (up
to 3,650), and acts on `test` only unless it is given `production` too (#274); the console's *API
tokens* page says when it expires. Tokens are kept in PostgreSQL: a restart keeps them, and every
api replica serves them.

`scripts/check-stack.sh` names those that end soon: as a note for a month, then as a problem in the
last week, which the mail of cron tells, and with the monitoring an alert comes two weeks before. A
token made for 30 days or less is taken to end on purpose.

**Rotate a token** before it expires, or when its secret may have leaked, with one call (#149):
a new token with the same name, role and environments, whose secret is in this answer only, and
the old one keeps working for `graceHours` (24 by default, 0 to 168, 0 to cut it at once), so that
its program takes the new secret without a gap. Then the old one answers 401; the console shows it
*replaced* until then, and it can still be revoked sooner. **A secret that may have leaked** is
cut at once: `"graceHours":0`, or revoke it. A revocation takes effect at once on every replica
(it is dated five minutes back); a grace period counts on the clocks of the servers, kept in time.

```bash
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"graceHours":24}' http://127.0.0.1:8080/api/tokens/<id>/rotation   # the new secret
# The tokens that expire within 30 days:
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:8080/api/tokens |
  jq -r --arg until "$(date -u -d '+30 days' +%FT%TZ)" \
    --arg now "$(date -u +%FT%TZ)" '.items[] | select(.revokedAt == null and .retiresAt == null
      and .expiresAt != null and .expiresAt > $now and .expiresAt < $until)
      | "\(.expiresAt) \(.name) \(.id)"'
curl -s -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:8080/api/tokens/<id>
```

**The connectors' own token** (`intake.token`) has a command: `scripts/rotate.sh connectors-token`
gives them a new one, checks that the api takes it from them, then revokes the old one
([rotations](security-operations.md#rotations)).

**The answer of a rotation is lost** (a cut connection): the new secret is gone, and the old token
still works until the end of the grace period but is not rotated twice (409). Before then, create a
token with the same role and environments, and revoke the one whose secret was lost, which the
console lists under the same name.

A token is created with `POST /api/tokens` (`{"name":…,"role":…,"environments":[…],
"expiresInDays":…,"assistant":…}`), or on the console's *API tokens* page; `assistant` is for an [AI
assistant](mcp-remote.md), to which the api refuses what is left to a person. The last active admin
token cannot be revoked, and the bootstrap token of `.env` is not rotated: create a named admin
token instead.

**Every admin token is lost, or expired**: write a new bootstrap token and restart the api, then
create your own admin token with it at once (the bootstrap token stops working when you do).

```bash
scripts/new-admin-token.sh
docker compose up --detach api
grep LIBREDI_ADMIN_TOKEN .env
```

## The sealing keys of the secrets

On `main` (#301, #397): endpoint passwords, private keys and webhook secrets are stored sealed to
the public key of a sealing key pair (X25519). The connectors hold the private keys, in
`LIBREDI_SEAL_PRIVATE_KEYS` (`id:base64key` pairs separated by commas, the first one current);
the api holds only the current public key, in `LIBREDI_SEAL_PUBLIC_KEY` (`id:base64key`). The
api seals what an admin stores and can neither read it back nor open it: a flaw of the api, a
dump or a backup opens no stored value. Only the connectors open a value, when they start.
`scripts/init-env.sh` puts a first key pair in `.env` (the public key with `openssl`; without it,
the command below prints it).

- **Store a secret**: on the console's *Endpoints* page (*Secrets*), or with the api (the value is
  in this request only; no answer, log or audit entry shows it). The endpoint's settings, and its
  entry in the connectors' configuration (with the endpoint's `id`), name it as
  `{"stored": "password"}`; a setting such as `password` never holds the value itself (400).
  Restart the connectors to use a new value:

  ```bash
  curl -s -X PUT -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
    -d '{"value":"<the password>"}' \
    http://127.0.0.1:8080/api/environments/test/endpoints/<id>/secrets/password
  docker compose restart connectors
  ```

- **A new key pair**: a private key is 32 random bytes, `head -c 32 /dev/urandom | base64`, with
  an id that says when, such as `2030-12`. Its public key, for the api, is what the connectors
  print once the private key is first in their list:
  `docker compose run --rm --no-deps connectors seal-public-key`.
- **Rotation**: `scripts/rotate.sh sealing-keys` does it, and goes on from where it was if it is
  stopped ([rotations](security-operations.md#rotations)). What it does, for an installation that is
  not one of Compose:
  1. Put the new private key first and keep the old ones after it:
     `LIBREDI_SEAL_PRIVATE_KEYS=2030-12:<new>,2030-06:<old>`, and set
     `LIBREDI_SEAL_PUBLIC_KEY` to what `connectors seal-public-key` prints. Values sealed before
     still open.
  2. Restart the services that use them: `docker compose up --detach api connectors`.
  3. Seal every stored value again to the new key, with the connectors' own configuration
     (`compose.yaml` gives the service its `CONNECTORS_CONFIG`, with its `database`):
     `docker compose run --rm connectors rewrap-secrets`. It says how many it
     rewrapped, and names any that does not open (exit code 1); a value an admin changed
     meanwhile is kept, already sealed to the new key. Run it again until it rewraps nothing.
  4. Check that no value names the old key: the *Secrets* panel (or
     `GET .../endpoints/<id>/secrets`) gives the key of each. Then remove the old private key from
     `LIBREDI_SEAL_PRIVATE_KEYS` and restart the connectors. Keep a copy of it apart for as long as
     you keep the backups made before: their stored secrets open with it only.
- **The private keys are in `.env`, not in the backups**: a backup without its keys cannot open
  its secrets. Keep them apart from the backups, as safely. A lost key means storing every secret
  again. The public key is not a secret.
- **Values sealed before** the public sealing keys (`lsec1.`, under the former
  `LIBREDI_MASTER_KEYS`, which nothing reads any more) no longer open: the connectors stop at
  start-up on one an endpoint names, saying to store it again. With the old master key and a
  dump, though, they still open: after an upgrade from a version that had them,
  1. list them, with the environment, id and name of each endpoint:
     `docker compose exec postgres psql -U libredi -d libredi -c "SELECT v.key, e.id, e.name,
     s.field FROM api.endpoint_secrets s JOIN api.endpoints e ON e.id = s.endpoint_id JOIN
     api.environments v ON v.id = e.environment_id WHERE s.sealed LIKE 'lsec1.%';"`;
  2. store each again (a value stored replaces the old one), or remove it
     (`DELETE /api/environments/<key>/endpoints/<id>/secrets/<field>`) if no endpoint needs it
     any more, until the list is empty;
  3. remove `LIBREDI_MASTER_KEYS` from `.env` (`scripts/init-env.sh` warns while it is there) and
     destroy every copy of the old key, those kept apart from the backups included.
- **The pair is checked**: the connectors get `LIBREDI_SEAL_PUBLIC_KEY` too, and stop at start-up
  when it is not the public key of the first of their private keys, rather than leave the api
  sealing values they cannot open.
- **Without keys** the api answers 503 to storing a secret, and the connectors stop at start-up
  if an endpoint names a stored secret. So do they when an endpoint of their configuration names a
  secret that was never stored or was removed: store it before naming it, and remove a secret
  only once the configuration no longer names it.

## Comparing with the provider during the pilot

The whole set-up of the pilot, and the comparison of each morning, are in the
[shadow pilot](pilot.md) kit.

On `main` (#302): `libredi compare`; the criteria and what is done with a difference are in the
[pilot exit criteria](pilot-exit-criteria.md), decided on 2026-12-04 (#415).

```bash
pnpm --filter @libredi/cli libredi compare libredi/2030-10-15/ provider/2030-10-15/ \
  --flow flows/supplier-invoices/flow.yaml --pair-by header.INVOICE_NO \
  --sort line=LINE --json > reports/supplier-invoices/2030-10-15.json
echo $?   # 0 identical, 1 differences, 2 to 4: the comparison itself did not run
```

- Each day, the ERP files of the day from both sides, in two folders, one comparison per flow.
- **Keep every JSON report**: they are the evidence at the end of the pilot.
- A difference is fixed (a mapping, an override, a format) or explained and accepted in the log of
  differences, with its reason. `--sort` and `--ignore` are rules of the pilot, each written with
  its reason.

## Not covered yet

Several machines, replication of PostgreSQL, point-in-time recovery, and the hosted offer. A
machine lost is recovered on another one from the backups
([disaster recovery](disaster-recovery.md)).
