# Install

How to install what Libredi can do today, on one machine. Libredi is not ready for production
traffic yet ([roadmap](roadmap.md)): the stack runs the chain of a message (receive, translate,
deliver) once its endpoints and flows are configured, as its end-to-end test does with fictitious
data. This page will grow with each milestone; it promises nothing about hosting.

| What | Works today | Section |
| --- | --- | --- |
| `libredi inspect`: show and validate an EDIFACT file | yes | [Command line](#command-line) |
| `libredi test`: run the fixtures of a mapping in the sandbox | yes | [Command line](#command-line) |
| `libredi registry build`: build the EDIFACT definition registry | yes | [Registry](#the-edifact-registry) |
| Local MCP server for Claude Code or Claude Desktop | yes | [Local MCP server](mcp-local.md) |
| The stack: PostgreSQL with pgmq, `api`, `worker`, `translator`, `mcp`, `connectors`, reverse proxy | starts, migrates its database, scales; processes messages once configured | [The stack](#the-stack-with-docker-compose) |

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
scripts/init-env.sh                       # once: .env with passwords, ./config and ./data/archive
docker compose up --build --wait          # builds the images, starts, waits until healthy
curl http://127.0.0.1:8080/api/healthz    # {"status":"ok","service":"api"}
```

On a fresh Linux server (amd64 or arm64), `scripts/install.sh` does the same in one command, after
checking Docker, Compose and Git, as a user allowed to use Docker (it never runs `sudo`):

```bash
curl -fsSLO https://raw.githubusercontent.com/imapanda/libredi/main/scripts/install.sh
sh install.sh --check                      # only check the prerequisites
sh install.sh --dir ~/libredi --port 8080  # the latest release, or main while there is none
```

Read the script before running it. It refuses a folder that exists, and `--version` installs a
given tag or branch.

The services talk over the networks of `compose.yaml`. The `api` and the `connectors` share the
internal `db` network: the connectors need PostgreSQL for their pgmq queues, so they stay on it, and
every call between the two carries the deployment's shared service secret
(`CONNECTORS_API_SECRET`), which each side checks. This is deliberate (decided on 2026-12-04): do
not move the connectors off `db`, and keep the secret set in `.env`.

`scripts/init-env.sh` copies `.env.example` to `.env` with random passwords, and never overwrites
an existing `.env`: run it again after an upgrade, and it only adds the settings and folders a new
version needs. Keep `.env` out of Git and backed up with the database: the passwords are needed to
reach the data.

| Setting in `.env` | Default | Meaning |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | none: required | Password of the PostgreSQL user `libredi`, the owner of the database |
| `LIBREDI_API_DB_PASSWORD`, `LIBREDI_WORKER_DB_PASSWORD`, `LIBREDI_CONNECTORS_DB_PASSWORD` | none: required | Passwords of the login roles of the api, the worker and the connectors: 16 to 128 letters, digits, `.`, `_`, `~` or `-` |
| `LIBREDI_UID`, `LIBREDI_GID` | none: required | The user and group the api, the worker, the translator and the connectors run as: the owner of the archive and configuration folders. `init-env.sh` writes its caller's, or 10001 for root |
| `LIBREDI_ARCHIVE_PATH` | `./data/archive` | The archive folder |
| `LIBREDI_CONFIG_PATH` | `./config` | The configuration folder |
| `LIBREDI_FLOW_FOLDERS` | empty | The folder of each flow, by its id: `1=orders-to-csv,2=csv-to-desadv` |
| `LIBREDI_PORT` | `8080` | Port of the reverse proxy, published on `127.0.0.1` only |
| `LIBREDI_HOSTS` | `localhost 127.0.0.1` | Host names the proxy answers to; any other gets HTTP 421 |

What runs:

- `migrate` runs first at each `docker compose up`, and stops: it applies the database migrations
  that are missing, then gives the api, the worker and the connectors their login roles
  ([below](#configuration-and-data)). The services start once it has succeeded; if it fails,
  `docker compose logs migrate` says why.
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

To update: `git pull`, `scripts/init-env.sh` (it adds the settings a new version needs: until
then, `docker compose` refuses to run), then `docker compose up --build --wait`
([upgrades](upgrades.md)).

### Configuration and data

What the stack keeps on this machine besides the database, all made by `scripts/init-env.sh`:

- **Database roles.** `migrate` is the only container with the password of the database's owner.
  Each service connects with a login role of its own (`libredi_api_login`, `libredi_worker_login`,
  `libredi_connectors_login`), a member of the group the migrations give the rights of its service
  ([packages/db](../packages/db/README.md#roles-and-schemas)). `migrate` creates the roles, or sets
  their passwords again: a password changed in `.env` applies at the next `docker compose up`. It
  sends them hashed (SCRAM-SHA-256), so that no password in clear reaches PostgreSQL's logs; keep
  them random, as `init-env.sh` makes them.
- **The archive** holds every file received and sent, each named by its SHA-256. It is a folder of
  this machine, `./data/archive` by default (Git ignores `data/`): give it a disk with room, and
  back it up with the database ([backup](#backup)). The api, the worker, the translator and the
  connectors share it and run as its owner, `LIBREDI_UID`:`LIBREDI_GID`, never as root. Compose
  refuses to start when the folder does not exist, instead of letting Docker create it for root.
- **The configuration folder**, `./config` by default (ignored by Git), read-only for the services:

| Path | Read by | What |
| --- | --- | --- |
| `connectors/connectors.json` | connectors | The endpoints and their transports ([connectors](connectors.md#in-compose)); none at first |
| `secrets/` | connectors, as `/etc/libredi/secrets` | The files the endpoints name as secrets: keys, passwords, tokens. Readable by `LIBREDI_UID` (the folder is mode 700) |
| `flows/` | worker | A folder per flow, with its `flow.yaml` ([tutorial](tutorial-first-flow.md)), named in `LIBREDI_FLOW_FOLDERS` |
| `registries/` | worker | The registries of the EDIFACT directories ([registry](#the-edifact-registry)) |

After a change, restart what reads it: `docker compose restart connectors worker`.

### Reaching it from another machine

The proxy listens on `127.0.0.1` on purpose. To reach Libredi from elsewhere, put your own reverse
proxy or tunnel in front of it, with TLS and access control, and add its host name to
`LIBREDI_HOSTS`. There is no login yet: do not expose the stack to the Internet.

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
- **HSTS** (`Strict-Transport-Security`) is not sent: a browser keeps it for months, and
  for `localhost` it would apply to every local server of the same name. Add it with
  `header Strict-Transport-Security "max-age=31536000"` in a copy of `routes.caddy` once you are sure.
- **Your own certificate**, or a tunnel that terminates TLS (Cloudflare Tunnel, for example), is
  still the way when port 80 cannot be reached from the Internet: put it in front of the plain proxy.

### Backup

The state is the PostgreSQL database and the archive folder (`LIBREDI_ARCHIVE_PATH`), plus `.env`
and the configuration folder. `scripts/backup.sh` and `scripts/restore.sh` back up and restore the
first two, checking every file (`scripts/backup.sh --archive ./data/archive`): see
[Backup and restore](backup.md).

### Remove

```bash
docker compose down --volumes    # also deletes the database
```

## Not yet

- Partner transports (SFTP, AS2, HTTP, email) and the web console: milestones 4 and 5.
- Several machines (Kubernetes, Helm), managed PostgreSQL and S3 archive in production: later
  milestones; the services are built for it ([architecture](architecture.md#where-it-runs)), but
  it is not documented or tested yet.
- A hosted offer: not available.
