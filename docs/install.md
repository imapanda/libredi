# Install

How to install what Libredi can do today, on one machine. Libredi is not ready for production
traffic: the services of the stack start, answer health checks and scale, but do not process
messages yet (that is [milestone 3](roadmap.md)). What works today is the command line and the
local MCP server. This page will grow with each milestone; it promises nothing about hosting.

| What | Works today | Section |
| --- | --- | --- |
| `libredi inspect`: show and validate an EDIFACT file | yes | [Command line](#command-line) |
| `libredi test`: run the fixtures of a mapping in the sandbox | yes | [Command line](#command-line) |
| `libredi registry build`: build the EDIFACT definition registry | yes | [Registry](#the-edifact-registry) |
| Local MCP server for Claude Code or Claude Desktop | yes | [Local MCP server](mcp-local.md) |
| The stack: PostgreSQL with pgmq, `api`, `worker`, `translator`, `mcp`, `connectors`, reverse proxy | starts, answers `/healthz`, scales; no message processing yet | [The stack](#the-stack-with-docker-compose) |

## Command line

Requirements: Git, [Node.js 26.13.1](https://nodejs.org/) and pnpm 12.15.0
(`npm install --global pnpm@12.15.0`), on Linux, macOS or Windows. The versions are pinned:
pnpm refuses another major version of Node.js.

```bash
git clone https://github.com/imapanda/libredi.git
cd libredi
pnpm install
pnpm --filter @libredi/cli libredi --help
```

```bash
pnpm --filter @libredi/cli libredi inspect ~/edi/orders.edi
pnpm --filter @libredi/cli libredi inspect ~/edi/orders.edi --registry ~/.local/share/libredi/registry
pnpm --filter @libredi/cli libredi test contracts/mapping/examples/order-to-csv.mapping.yaml
```

There is no package to install yet: the program runs from the clone. Its options, outputs and exit
statuses are in the [CLI README](../packages/cli/README.md). To update, `git pull` then
`pnpm install`.

### The EDIFACT registry

Without a registry, `inspect` checks the syntax and the envelopes of a file only. To check the
messages themselves (segments, data elements, code lists), build the registry of your directories
once. Libredi does not ship it: the UN/EDIFACT licence forbids distributing a modified directory, so
each installation downloads the official files from the UN/ECE and builds its own
([ADR 7](adr/0007-standards-licensing.md)).

```bash
pnpm --filter @libredi/cli libredi registry build --out ~/.local/share/libredi/registry
```

The [registry generator](registry-generator.md) page explains the download, the checksums and the
offline mode, for a machine without Internet access.

## The stack with Docker Compose

Requirements: a Linux server or a workstation with Docker Engine 28 or later and Compose v2, and
Git. Older engines can expose a port published on `127.0.0.1` to other hosts of the same network.

```bash
git clone https://github.com/imapanda/libredi.git
cd libredi
scripts/init-env.sh                       # once: creates .env with a random database password
docker compose up --build --wait          # builds the images, starts, waits until healthy
curl http://127.0.0.1:8080/api/healthz    # {"status":"ok","service":"api"}
```

On a Linux server (amd64 or arm64), `scripts/install.sh` installs a release in one command, as a
user allowed to use Docker (it never runs `sudo`): it checks Docker Engine 28 or later and Compose
2.24 or later, downloads the files of the release, creates `.env` with random passwords (never
printed), pulls the signed images of the release from GitHub Container Registry, starts the stack,
and writes a first admin token to `first-admin-token`, readable by you only:

```bash
curl -fsSLO https://raw.githubusercontent.com/imapanda/libredi/v1.0.0/scripts/install.sh
sh install.sh --check                                        # only check the prerequisites
sh install.sh --version v1.0.0 --dry-run                     # say what it would do
sh install.sh --version v1.0.0 --domain edi.example.org --email ops@example.org
```

Read the script before running it, and take it from the tag of the release you install, as above,
not from `main`. It trusts GitHub's HTTPS for the files of the release; the images are signed, and
[CI/CD](ci-cd.md#verifying-an-image) says how to check them before you start the stack.

`--domain` turns on HTTPS with Let's Encrypt (the `tls` profile below, on the ports 80 and 443),
`--sftp` the SFTP gateway, `--port` the port of the plain proxy on `127.0.0.1`, `--dir` the folder
(`~/libredi`). It can run again: it keeps `.env`, the data and the token, and changes only the
settings named by its options; a run that failed is taken up where it stopped.
`--upgrade --version <newer> --backup-recipients <file>` backs up, encrypted to your age keys
([backup](backup.md)), then replaces the files of the release (edit `.env`, not `compose.yaml`:
your changes to the files of a release are not kept). `--source <checkout> --build`
installs a checkout, building its images.

The services talk over the networks of `compose.yaml`. The `api` and the `connectors` share the
internal `db` network: the connectors need PostgreSQL for their pgmq queues, so they stay on it, and
every call between the two carries the deployment's shared service secret
(`CONNECTORS_API_SECRET`), which each side checks. This is deliberate (decided on 2026-12-04): do
not move the connectors off `db`, and keep the secret set in `.env`.

`scripts/init-env.sh` copies `.env.example` to `.env` with a random PostgreSQL password, and never
overwrites an existing `.env`. Keep that file out of Git and backed up with the database: the
password is needed to reach the data.

| Setting in `.env` | Default | Meaning |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | none: required | Password of the PostgreSQL user `libredi` |
| `LIBREDI_PORT` | `8080` | Port of the reverse proxy, published on `127.0.0.1` only |
| `LIBREDI_HOSTS` | `localhost 127.0.0.1` | Host names the proxy answers to; any other gets HTTP 421 |
| `LIBREDI_TRUSTED_PROXIES` | `private_ranges` | Fronts whose `X-Forwarded-For` gives the client's address |

Rate limits and timeouts of the proxy and of the api have defaults for a first exposure; each can
be changed in `.env` ([Before exposing the stack](operations.md#before-exposing-the-stack)).

What runs:

- The reverse proxy (Caddy) is the only container with a port on the host, on `127.0.0.1`. It
  routes `/api/*` to `api` and `/mcp/*` to `mcp`. Its image is built on your machine from the
  sources of Caddy (a minute or two the first time), with the fixes of its libraries.
- PostgreSQL keeps its data in the Compose volume `libredi_postgres-data`. The `translator` cannot
  reach the database, and only `connectors` can reach the Internet; `scripts/smoke-compose.sh`
  checks these rules.
- The services of Libredi run read-only, without capabilities and as non-root users; every
  container restarts unless stopped.

Everyday commands:

```bash
docker compose ps                                       # state and health of each service
docker compose logs --follow worker                     # the logs of a service (JSON lines)
docker compose up --wait --scale worker=3 --scale translator=2
docker compose down                                     # stop; the data volume stays
```

To update: `git pull`, `scripts/init-env.sh` (it adds the settings a new version needs; until then
`docker compose` refuses to run), then `docker compose up --build --wait`.

### Configuration and data

`scripts/init-env.sh` writes to `.env` the passwords of the services' login roles
(`LIBREDI_API_DB_PASSWORD`, `LIBREDI_WORKER_DB_PASSWORD`, `LIBREDI_CONNECTORS_DB_PASSWORD`: 16 to
128 letters, digits, `.`, `_`, `~` or `-`; keep them random) and the user they run as
(`LIBREDI_UID`, `LIBREDI_GID`, never root), and creates two folders, which Git ignores:

- **The archive**, `LIBREDI_ARCHIVE_PATH` (`./data/archive`): every file received and sent, shared
  by the api, the worker, the translator and the connectors, which run as its owner. Back it up
  with the database (`scripts/backup.sh --archive ./data/archive`, encrypted to your keys:
  [backup and restore](backup.md)).
- **The configuration**, `LIBREDI_CONFIG_PATH` (`./config`), read-only for the services:
  `connectors/connectors.json` and `secrets/` for the connectors
  ([connectors](connectors.md#in-compose)); `flows/` and `registries/` for the worker, with
  `LIBREDI_FLOW_FOLDERS` mapping the id of each flow to its folder (`1=orders-to-csv`); and
  `alerts/alerts.json`, who the worker tells of a failed or stuck message
  ([alerts](operations.md#alerts)).

At each `docker compose up`, the one-shot `migrate` service runs first: it applies the missing
migrations, then creates the login role of each service (`libredi_api_login`...) or sets its
password again from `.env`. It is the only container with the database owner's password; the
services start once it has succeeded (`docker compose logs migrate` says why when it fails).

### Reaching it from another machine

The proxy listens on `127.0.0.1` on purpose. To reach Libredi from elsewhere, put your own reverse
proxy or tunnel in front of it, with TLS and access control, and add its host name to
`LIBREDI_HOSTS`. If that front is not on this machine, list its addresses in
`LIBREDI_TRUSTED_PROXIES`, or the rate limit counts every client as the front. There is no login
yet: do not expose the stack to the Internet.

### HTTPS with the `tls` profile

When there is a login and you want partners to reach the stack, the `tls` profile starts a second
proxy (Caddy, the same image as the plain proxy) that **gets a certificate from Let's Encrypt, renews
it, redirects HTTP to HTTPS** and routes as the plain proxy does. It is off unless you ask for it,
and it publishes nothing to the network until you say where:

```bash
# 1. In .env: the domain (its DNS record must point to this machine), and where to publish.
LIBREDI_DOMAIN=edi.example.org
LIBREDI_TLS_BIND=0.0.0.0        # 127.0.0.1 (default) publishes nothing outside this machine
# 2. Start it, with the rest of the stack.
COMPOSE_PROFILES=tls docker compose up --wait
```

- **What it publishes**: the TCP ports 80 (the challenge of Let's Encrypt, and the redirect) and 443,
  on `LIBREDI_TLS_BIND`. HTTP/3 is off. The plain proxy keeps listening on `127.0.0.1` only.
- **Try it first**: without `LIBREDI_DOMAIN`, and with the default bind, it answers
  `https://localhost` with a certificate of Caddy's own authority (your browser will not trust it:
  `curl --insecure https://localhost/api/healthz`).
- **Only that name**: the profile answers to `LIBREDI_DOMAIN` and to nothing else (421), as the plain
  proxy does for its host names.
- **Certificates** are kept in the volume `libredi_caddy-data`: delete it and the next start asks
  Let's Encrypt again, which limits how many certificates a domain gets per week.
- **E-mail and staging**: Let's Encrypt writes to an address when a certificate is about to expire
  (Caddy renews them long before). To give one, or to use the staging authority while you test,
  copy `infra/caddy/tls-extra.default.caddy`, write the options in the copy, and set
  `LIBREDI_TLS_EXTRA` in `.env` to its path.
- **HSTS** (`Strict-Transport-Security`) is sent for a real domain, for a year
  (`LIBREDI_HSTS_MAX_AGE` in `.env`), and never for `localhost`, where it would apply to every local
  server of the same name. A browser keeps it until `max-age` runs out: before giving a domain up,
  set `LIBREDI_HSTS_MAX_AGE=0` for a while.
- **Before partners reach it**, go through the list of
  [Before exposing the stack](operations.md#before-exposing-the-stack): the certificate, the TLS
  versions, HSTS and the limits.
- **Your own certificate**, or a tunnel that terminates TLS (Cloudflare Tunnel, for example), is
  still the way when port 80 cannot be reached from the Internet: put it in front of the plain proxy.

### Backup

The state is the PostgreSQL database and the archive. `scripts/backup.sh` backs them up, encrypted
and signed, `scripts/verify-backup.sh` proves a backup restores, and `scripts/restore.sh` restores
it, checking every file: see [Backup and restore](backup.md).

### Remove

```bash
docker compose down --volumes    # also deletes the database
```

## Not yet

- Processing messages end to end (receive, translate, deliver, acknowledge): milestone 3 onwards.
- Partner transports (SFTP, AS2, HTTP, email) and the web console: milestones 4 and 5.
- Several machines (Kubernetes, Helm), managed PostgreSQL and S3 archive in production: later
  milestones; the services are built for it ([architecture](architecture.md#where-it-runs)), but
  it is not documented or tested yet.
- A hosted offer: not available.
