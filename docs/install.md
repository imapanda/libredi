# Install

How to run Libredi in production on **one Linux machine** with Docker Compose, the supported way
for version 1.0: the install script, DNS and HTTPS, a first partner, backups, upgrades, and where to
look when something goes wrong. Several machines (Kubernetes, Helm) come later
([roadmap](roadmap.md), M10). To try Libredi on a workstation, or to work on its code, see
[development](development.md); for the command line alone, [Command line](#command-line).

<!-- x-release-please-start-version -->

Libredi 1.0.0-rc.1 is a **release candidate for the shadow pilot**: it runs next to the EDI
provider it would replace, on the same traffic, while the provider stays the one the business
relies on ([pilot exit criteria](pilot-exit-criteria.md)). Version 1.0 comes after the pilot.

<!-- x-release-please-end -->

| Step | Section |
| --- | --- |
| A machine with Docker, a DNS name, open ports | [Requirements](#requirements) |
| `install.sh`: files, `.env`, images, start, first admin token | [Install](#install-with-the-script) |
| A certificate from Let's Encrypt | [DNS and HTTPS](#dns-and-https) |
| Sign in, and API tokens for people and programs | [Sign in](#sign-in) |
| A partner over SFTP, then email and webhooks | [First partner](#first-partner-over-sftp), [other transports](#email-and-webhooks) |
| Backups, then the check of the whole installation | [Backups](#backups), [Check](#check-the-installation) |
| Upgrades, everyday commands | [Upgrades](#upgrades), [Everyday](#everyday-commands) |
| When something is wrong | [Troubleshooting](#troubleshooting) |

## Requirements

- **A Linux machine**, amd64 or arm64, that you administer: a VM of a cloud provider or a server
  of your own. **2 vCPUs and 4 GiB of memory** are enough for a pilot: at rest the services take
  well under 1 GiB together ([measurements](research/measurements-2026-12.md)), and their limits
  add up to about 5 GiB under load (`compose.yaml`). **Disk**: 20 GiB for the system, the images
  and the database, plus the archive, which keeps every file received and sent for the retention
  of each environment.
- **Docker Engine 28 or later, with its Compose plugin 2.24 or later**, from
  [Docker's own repository](https://docs.docker.com/engine/install/) (the packages of a
  distribution are often older), and `curl` and `tar`. Older engines can expose a port published on
  `127.0.0.1` to other hosts of the same network.
- **A user allowed to use Docker** (the group `docker`), who will own the installation. Not
  `root`: the services run as that user, and the script never runs `sudo`. Membership of `docker`
  is as powerful as `root`: give it to the operators only.
- **Outbound HTTPS** to `github.com`, `ghcr.io` (the images), `*.sigstore.dev` (the
  [signatures](#signatures)) and Let's Encrypt, and to your partners' servers.
- **For partners to reach it**: a DNS name (such as `edi.example.org`) whose `A` or `AAAA` record
  points to the machine, and the TCP ports **80 and 443** open to the Internet; and, for the SFTP
  gateway, the port you choose for it ([First partner](#first-partner-over-sftp)).

## Install with the script

As the user who will run it, on the machine:

<!-- x-release-please-start-version -->

```bash
release=https://github.com/imapanda/libredi/releases/download/v1.0.0-rc.1
curl -fsSLO "$release/install.sh" -O "$release/SHA256SUMS" -O "$release/SHA256SUMS.sigstore.json"
grep ' install.sh$' SHA256SUMS | sha256sum -c             # install.sh: OK
less install.sh                                          # read it first
sh install.sh --check                                    # only check the prerequisites
sh install.sh --version v1.0.0-rc.1 --dry-run            # say what it would do, change nothing
sh install.sh --version v1.0.0-rc.1 --domain edi.example.org --email ops@example.org --sftp
```

<!-- x-release-please-end -->

Take the script from the release you install, as above. The release's `SHA256SUMS` lists the
SHA-256 of `install.sh` and of the archive of the release, `libredi-<version>.tar.gz`, which the
script downloads and checks against it before it uses a file of it.

### Signatures

The script also checks **who made** what it runs, and installs nothing when a check fails:

- `SHA256SUMS`, signed by the workflow that builds the releases of this repository (`bundle.yml`);
- each of the eight images, signed by the workflow that builds them (`images.yml`), for that very
  version. The tag of an image can move; its digest cannot: the script writes the digests it checked
  to `.env` (`LIBREDI_DIGEST_API` and the others), and every `docker compose` in the folder runs
  them. So never change `LIBREDI_VERSION` by hand: `--upgrade` checks the new images first. Nor
  export it, or a `LIBREDI_DIGEST_…`, in your shell: the script ignores them, but the
  `docker compose` that you type takes them before those of `.env`.

It does that with [cosign](https://docs.sigstore.dev/cosign/), in a container of cosign's own image,
pinned by digest: there is nothing to install. The machine must reach `ghcr.io` and `*.sigstore.dev`.
If it cannot, check the files and the images from a machine that can
([CI/CD](ci-cd.md#verifying-an-image)), then add `--skip-signatures`: the images then run by their
tag, and the script says that nothing was checked.

`install.sh` itself is what you trust first: its checksum only proves that it is the one of the
release page. With cosign 3 or later on any machine, check the signature before you run it:

```bash
cosign verify-blob --bundle SHA256SUMS.sigstore.json SHA256SUMS \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity https://github.com/imapanda/libredi/.github/workflows/bundle.yml@refs/heads/main \
  --certificate-github-workflow-repository imapanda/libredi \
  --certificate-github-workflow-trigger workflow_dispatch
```

### What the script does

In `~/libredi`, unless `--dir` says otherwise, it:

1. **Checks** Linux, the processor, Docker Engine 28+, Compose 2.24+, and that you may use Docker.
2. **Gets the files** of the release (`compose.yaml`, the Caddy files, the scripts) from GitHub, and
   checks them.
3. **Creates `.env`** with `scripts/init-env.sh`: random passwords for PostgreSQL, for the login
   role of each service and for the SFTP gateway, a secret shared by the api and the connectors,
   a bootstrap admin token, the sealing key pair of the endpoints' stored secrets
   (`LIBREDI_SEAL_PUBLIC_KEY` for the api, `LIBREDI_SEAL_PRIVATE_KEYS` for the connectors), and
   the user the services run as (yours). It also creates the configuration folder `config/` and
   the archive `data/archive/`. **Nothing secret is printed**, and `.env` is readable by you only.
   **Keep a copy of the private keys apart from the machine and from its backups** (a password
   manager): without them, the passwords and keys stored for the endpoints cannot be opened
   ([sealing keys](operations.md#the-sealing-keys-of-the-secrets)).
4. **Checks the signature** of each published image of the release, and **sets** them
   (`COMPOSE_FILE=compose.yaml:compose.images.yaml:compose.override.yaml`, or
   `compose.yaml:compose.override.yaml` with `--build`; `LIBREDI_VERSION`, and the digests), and
   what its options
   ask for: HTTPS for `--domain`, the address for Let's
   Encrypt with `--email`, the SFTP gateway with `--sftp`, the port of the local proxy with `--port`.
5. **Pulls** the images from `ghcr.io/imapanda` and **starts** the stack, waiting until every service
   is healthy; the one-shot `migrate` runs the database migrations first.
6. **Creates the first admin token**, for the test and production environments, valid 90 days, and
   writes it to `first-admin-token`, readable by you only.

It can run again: it keeps `.env`, the data and the token, and changes only the settings its options
name. A run that failed is taken up where it stopped. Every `docker compose` command you run later
in that folder uses the same images and profiles, from `.env`. A folder that holds only the `.env`
and `config/` of an earlier installation (and its `compose.override.yaml` or `tls-extra.caddy`) is
installed with them, without a new admin token: that is how a lost machine is rebuilt
([disaster recovery](disaster-recovery.md)). Any other folder that is not empty is refused.

| Option | What it does |
| --- | --- |
| `--version vX.Y.Z` | The release to install; the latest one if left out (pre-releases excluded) |
| `--dir <folder>` | Where to install: `~/libredi` |
| `--domain <name>` | HTTPS for that name with Let's Encrypt: publishes the ports 80 and 443 |
| `--email <address>` | The address Let's Encrypt writes to before a certificate expires |
| `--sftp` | Also starts the SFTP gateway for partners |
| `--port <port>` | The port of the plain proxy, on `127.0.0.1` only: `8080` |
| `--project <name>` | The name of its Compose project, for a second installation on the same machine: `libredi` |
| `--upgrade` | Moves the installation to another `--version`, after a backup ([Upgrades](#upgrades)) |
| `--accept-checks` | With `--upgrade`, goes on although the checks before an upgrade list something, once you have read it |
| `--accept-connectors` | With `--upgrade`, goes on although the new connectors say that they would not start with your configuration as they should: no file is taken until it is fixed |
| `--allow-downgrade` | With `--upgrade`, to an older version, once its backup is restored ([rolling back](upgrades.md#rolling-back)) |
| `--skip-signatures` | Installs without checking the [signatures](#signatures), when you checked them yourself |
| `--check`, `--dry-run` | Only check the prerequisites; say what would be done and change nothing |
| `--source <checkout> --build` | Installs a checkout of the repository, building its images |
| `--source <checkout> --images <tag>` | Installs a checkout with the published images of a tag, such as `edge` (the last of `main`) |

## DNS and HTTPS

Partners, people and programs reach Libredi over HTTPS, with a certificate from Let's Encrypt that
Caddy gets and renews by itself:

1. **DNS**: an `A` record (and `AAAA` for IPv6) of your name, such as `edi.example.org`, pointing
   to the public address of the machine. Check it from elsewhere: `dig +short edi.example.org`.
2. **Firewall**: the TCP ports **80** (Let's Encrypt's challenge, and the redirect to HTTPS) and
   **443** open to the Internet in the security group of the cloud provider. On the machine,
   Docker publishes them itself: `ufw` and other host firewalls do **not** filter the ports Docker
   publishes, so the cloud's security group (or Docker's `DOCKER-USER` chain) is where to limit who
   may connect.
3. **The install**: `--domain edi.example.org --email ops@example.org`, at the first install or on
   a later run. The certificate comes with the first request to `https://edi.example.org`;
   `docker compose logs proxy-tls` shows the challenge.

Then `https://edi.example.org` serves the console, `/api` the api and `/mcp` the MCP server. The
api and the MCP server answer only with an API token, apart from their health checks; the console's
pages are public files, and it signs in with a token to show any data. The plain proxy keeps
listening on `127.0.0.1:8080` only, for you on the machine.

A tunnel that terminates TLS (Cloudflare Tunnel, for example) is the other way, when the ports 80
and 443 cannot be opened: point it at the plain proxy, add its host name to `LIBREDI_HOSTS`, and,
if the tunnel's end is not on this machine, its addresses to `LIBREDI_TRUSTED_PROXIES`, or the rate
limit counts every client as the tunnel.

**Before partners reach it**, go through
[Before exposing the stack](operations.md#before-exposing-the-stack): the certificate, the TLS
versions, HSTS, and the rate limits and timeouts of the proxy and of the api, whose defaults suit a
first exposure and can be changed in `.env`.

### HTTPS with the `tls` profile

What `--domain` sets in `.env`: `COMPOSE_PROFILES=tls`, `LIBREDI_DOMAIN` and
`LIBREDI_TLS_BIND=0.0.0.0`. The profile starts a second proxy (Caddy, the same image as the plain
one) that gets the certificate, renews it, redirects HTTP to HTTPS and routes as the plain proxy
does.

- **What it publishes**: the TCP ports 80 and 443, on `LIBREDI_TLS_BIND` (`127.0.0.1` unless
  `--domain` set it). HTTP/3 is off.
- **Only that name**: it answers to `LIBREDI_DOMAIN` and to nothing else (421).
- **Certificates** are kept in the volume `libredi_caddy-data`: delete it and the next start asks
  Let's Encrypt again, which limits how many certificates a domain gets per week.
- **E-mail and staging**: `--email` writes `tls-extra.caddy` and points `LIBREDI_TLS_EXTRA` to it.
  While you test, add `acme_ca https://acme-staging-v02.api.letsencrypt.org/directory` to that file
  (the staging authority has no rate limit, and browsers do not trust it), then
  `docker compose restart proxy-tls` (Caddy reads its files when it starts); remove the line when it
  works.
- **HSTS** (`Strict-Transport-Security`) is sent for a real domain, for a year
  (`LIBREDI_HSTS_MAX_AGE` in `.env`), and never for `localhost`, where it would apply to every local
  server of the same name. A browser keeps it until `max-age` runs out: before giving a domain up,
  set `LIBREDI_HSTS_MAX_AGE=0` for a while.
- **Try it without a name**: without `LIBREDI_DOMAIN`, and with the default bind, it answers
  `https://localhost` with a certificate of Caddy's own authority
  (`curl --insecure https://localhost/api/healthz`).

## Sign in

The install wrote the first admin token to `first-admin-token`. Open the console
(`https://edi.example.org`, or `http://127.0.0.1:8080` on the machine) and sign in with it, and keep
it in a password manager. It can do everything, in test and production, for 90 days: once the
first partner is set up (the steps below read the file), create a narrower token for every day,
revoke the first one if another admin token exists, and delete the file.

Give each person and each program its own token, with the least it needs: **Tokens** in the
console, or `POST /api/tokens`. A token acts on `test` only unless it is given `production` too,
and a role (`viewer`, `operator`, `admin`) limits what it may do ([operations](operations.md#api-tokens)).
The MCP server takes the same tokens ([MCP](mcp-remote.md)).

## First partner over SFTP

A partner uploads its files to Libredi's SFTP gateway (SFTPGo, unmodified,
[design](sftp-gateway.md)), which hands each one to the connectors, which record it as a message of
the partner; the worker translates it and delivers the result to the ERP. The steps below set up
one partner in the `test` environment, in the folder of the installation (`~/libredi`). The mapping
itself, and promoting the flow to production, are in [partner onboarding](partner-onboarding.md).

**1. The gateway.** It runs when the installation was made with `--sftp`. Partners reach it on the
port `LIBREDI_SFTP_PORT` (`2022`), published on `LIBREDI_SFTP_BIND`: set the public address of the
machine (or `0.0.0.0`) in `.env`, then `docker compose up --detach --wait sftp-gateway`. Open that
port in the cloud's security group to your partners' addresses only, when you know them: as for
HTTPS, the host firewall does not filter it. The gateway takes keys only and bans an address whose
logins keep failing ([details](sftp-gateway.md#against-password-guessing-and-floods)). Give
partners the fingerprint of its host key, which they pin, and keep what you gave them in the
configuration folder, so that [the diagnosis](#check-the-installation) tells you when the gateway
presents another one:

```bash
ssh-keyscan -p 2022 127.0.0.1 2>/dev/null | ssh-keygen -lf - | tee config/sftp-host-keys   # your port
```

**2. Its administrator.** The gateway has none until this step, and nobody else can create it: its
web admin, whose setup page would, is off ([the administrator](sftp-gateway.md#the-administrator)).
SFTPGo is configured through its REST API, which stays on the machine
(here on its port `8090`: take another free one if `8090` is used, in the block below and for
`scripts/sftp-gateway.sh` in step 4). Add a password to `.env`, and replace the `services: {}` of
`compose.override.yaml` (the file of your changes, which upgrades keep) with the block below, then
`docker compose up --detach --wait sftp-gateway`:

```bash
echo "SFTPGO_ADMIN_PASSWORD=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')" >>.env
```

```yaml
services:
  sftp-gateway:
    environment:
      SFTPGO_DATA_PROVIDER__CREATE_DEFAULT_ADMIN: "true"
      SFTPGO_DEFAULT_ADMIN_USERNAME: admin
      SFTPGO_DEFAULT_ADMIN_PASSWORD: ${SFTPGO_ADMIN_PASSWORD:?}
    ports:
      - "127.0.0.1:8090:8080"
```

**3. The partner in Libredi**, with the endpoint `sftp-gateway` its files come through (the
console's **Partners** and **Endpoints** pages do the same), and the identifier its interchanges
give as sender (UNB): a file from any other sender is refused (`SENDER_NOT_PARTNER`). The steps
below use the fictitious distributor of the reference flow `examples/flows/orders-to-csv`, whose
order is sent by the GLN `9520000000011`; give your partner's own. The commands need `jq`, and
send your token from a file, so that it is not on a command line:

```bash
api=http://127.0.0.1:8080/api
(umask 077 && printf 'Authorization: Bearer %s\n' "$(cat first-admin-token)" >.auth)
post() { curl -sf -H @.auth -H 'content-type: application/json' -d "$2" "$api/$1"; }
partner=$(post environments/test/partners \
  '{"name":"Sample Retail","identifiers":[{"scheme":"gln","qualifier":"14","value":"9520000000011"}]}' | jq -r .id)
post environments/test/endpoints \
  "{\"name\":\"sftp-gateway\",\"kind\":\"sftp-folder\",\"partnerId\":\"$partner\"}" | jq -r .id
```

**4. The connectors.** They record each upload through the api, with a token of their own, and
SFTPGo calls them with a password. When a call fails (the api restarting, say), the file waits, and
the connectors' **sweeper** sends it again, through SFTPGo's REST API with an account of its own
([files left in in](sftp-gateway.md#files-left-in-in)). The token, the password and the key of that
account are files of `config/secrets/`. `scripts/sftp-gateway.sh`, which makes the account here and
the partner's user in step 5, reads the administrator's password of step 2 in `.env`, and calls
SFTPGo's API on port `8090` (`SFTPGO_API=http://127.0.0.1:<port>/api/v2` before the command for
another one):

```bash
umask 077
post tokens '{"name":"connectors intake","role":"operator","environments":["test"],"expiresInDays":365}' |
  jq -r .secret >config/secrets/intake-token
head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' >config/secrets/sftpgo-hook-password
scripts/sftp-gateway.sh sweeper
```

The intake token expires in a year: note the date, and rotate it before (`scripts/rotate.sh
connectors-token`, [rotations](security-operations.md#rotations)). The connectors record each file
in the environment of its endpoint, with this one token: once endpoints serve production too, the
token must be allowed both, `"environments":["test","production"]` (a new token, then the old one
revoked). The sweeper's key does not expire, and reads the files of every partner's `in/`: keep it
with the connectors' secrets and change it with them ([security
operations](security-operations.md#when-to-change-what)).

Then `config/connectors/connectors.json` says which partner each SFTPGo user is, and where the
results go ([connectors](connectors.md)):

```json
{
  "database": { "env": "LIBREDI_DATABASE_URL" },
  "archiveDir": "/var/lib/libredi/archive",
  "intake": {
    "url": "http://api:8080",
    "token": { "file": "/etc/libredi/secrets/intake-token" },
    "environment": "test"
  },
  "deliver": { "queue": "connectors_deliver", "concurrency": 4 },
  "sftpGateway": {
    "username": "sftpgo",
    "password": { "file": "/etc/libredi/secrets/sftpgo-hook-password" },
    "endpoints": { "retail": "sftp-gateway" },
    "partners": { "retail": "1" },
    "sweep": {
      "url": "http://sftp-gateway:8080",
      "apiKey": { "file": "/etc/libredi/secrets/sftpgo-api-key" },
      "account": "libredi-sweeper"
    }
  },
  "endpoints": [{ "name": "erp-orders", "environment": "test", "kind": "folder",
                  "folder": { "dir": "/srv/erp/in" } }]
}
```

Each endpoint serves one environment, `test` or `production` (`intake.environment` when it names
none, with a warning at start): a production endpoint is a second entry, with
`"environment": "production"`, which may share the name of the test one
([environments](connectors.md#environments)).

`endpoints` maps the SFTPGo user (`retail`) to the api endpoint its uploads are recorded through,
the one of step 3, and `partners` to the id of the partner: replace `1` with the id that step 3
printed (`echo $partner`). Each partner, and the ERP, has an SFTPGo user and an api endpoint of its
own (*Another partner, or the ERP*, below). The sweeper looks at the `in/` folder of each of those
users every minute (`interval`); until step 5 makes that folder, the connectors' log says once
that the gateway has no in folder of this user (`SFTPGO_NO_IN_FOLDER`). `erp-orders`
is the ERP's folder: mount it for the connectors, so that `compose.override.yaml` reads, whole:

```yaml
services:
  sftp-gateway:
    environment:
      SFTPGO_DATA_PROVIDER__CREATE_DEFAULT_ADMIN: "true"
      SFTPGO_DEFAULT_ADMIN_USERNAME: admin
      SFTPGO_DEFAULT_ADMIN_PASSWORD: ${SFTPGO_ADMIN_PASSWORD:?}
    ports:
      - "127.0.0.1:8090:8080"
  connectors:
    volumes:
      - ./data/erp:/srv/erp
```

Then restart the connectors and read what they say:

```bash
mkdir -p data/erp/in
docker compose up --detach --wait connectors && docker compose logs --tail 20 connectors
```

**5. The partner's account on the gateway**: its SFTPGo user with its public key, and, once, the
rules that hand every file uploaded under `in/`, or renamed into it, to the connectors, and then
move it to `in/.processed/` (`infra/sftpgo/upload-rule.json`):

```bash
scripts/sftp-gateway.sh rules --keep-processed 30          # days a file already taken stays on the gateway
scripts/sftp-gateway.sh user retail --key ~/retail.pub --quota 5    # --address 198.51.100.10/32, when it has one
```

`~/retail.pub` is the partner's public SSH key, which it sends you (for this walk-through, make one
outside the installation, and delete both halves after: `ssh-keygen -t ed25519 -N '' -f ~/retail`).
The partner logs in as `retail` with its key only, from its addresses when `--address` gives them
(once for each), with two sessions at once at most (`--sessions`), and with files of 50 MiB at most
that hold in 5 GB in all (`--quota`), a bound to what it takes of the disk; the copies of its files
go after 30 days (`--keep-processed`), which frees its quota
([the gateway's disk](sftp-gateway.md#the-gateways-disk)). It uploads into `in/`, made for
it, where it may rename its files (a client that uploads under a temporary name, `.filepart` or
`.tmp`, then renames), and takes files from `out/`; it may do nothing else. It may not overwrite a
file that is still in `in/`: it is there for a fraction of a second, and its client gets an error
rather than replacing an order that nobody took yet
([why](sftp-gateway.md#partners-kept-apart)). Run the command again with what changes, another key
or address: the rest stays. The gateway takes keys only, bans an address whose logins fail, and caps
connections ([details](sftp-gateway.md#against-password-guessing-and-floods)); tell the partner to
name its key (`IdentitiesOnly=yes`), or the other keys of its SSH agent count as failed logins.
Before real traffic, the [go-live checklist](go-live-checklist.md) checks every user, the rules and
the sweeper.

Then close the administrator's door until you need it again: remove the
`sftp-gateway` part of `compose.override.yaml` and the line `SFTPGO_ADMIN_PASSWORD` of `.env` (keep
the password in your password manager), both together, and
`docker compose up --detach --wait sftp-gateway`. The admin stays in SFTPGo's database; to add a
partner or the ERP, put both back (below).

**Another partner, or the ERP, over SFTP.** Each has an SFTPGo user, and an endpoint in the api
that its uploads are recorded through: the api takes the direction and the partner of a file from
its endpoint, so two partners cannot share one, and the ERP's must have no partner (#546).

1. In the api, with `post` of step 3: the partner, and an endpoint of its own with its
   `partnerId`; for the ERP, an endpoint without one:

   ```bash
   second_partner=$(post environments/test/partners \
     '{"name":"Globex","identifiers":[{"scheme":"gln","qualifier":"14","value":"5412345000020"}]}' | jq -r .id)
   post environments/test/endpoints \
     "{\"name\":\"globex-sftp\",\"kind\":\"sftp-folder\",\"partnerId\":\"$second_partner\"}" | jq -r .id
   post environments/test/endpoints '{"name":"erp-sftp","kind":"sftp-folder"}' | jq -r .id
   ```

2. In SFTPGo: a user for each, with the admin back: `scripts/sftp-gateway.sh user globex --key …`,
   and the same for `erp`.
3. In `config/connectors/connectors.json`, the user's endpoint, and a partner's id:

   ```json
   "endpoints": {
     "retail": "sftp-gateway", "globex": "globex-sftp", "erp": "erp-sftp"
   },
   "partners": { "retail": "1", "globex": "2" }
   ```

   Replace `2` with `echo $second_partner`, then `docker compose restart connectors`. For a user
   in production, create the same partner and endpoints in the production environment, and add
   `"environments": { "globex": "production" }`. Every user of the gateway must then be in
   `endpoints`: a user it does not name is refused, its files left in its `in/` with an error
   line naming it, until it is named. An endpoint name the api does not know, a
   partner other than its endpoint's, or a partner on the ERP's endpoint (a partner's user mapped
   to `erp-sftp` by mistake) is a refusal for good too: the file goes to the user's
   `in/.rejected/`, logged at the `error` level.

   The ERP's user can make Libredi send EDI to partners: give it the ERP's addresses only
   (`--address`), or keep the ERP on a folder endpoint
   of the connectors (`erp-orders` above), off the gateway partners reach.

**6. The flow.** The worker runs the flows the api stores, in each environment. First the ERP's
endpoint, where the worker delivers the results: the connectors' endpoint of the same name, here
`erp-orders`:

```bash
post environments/test/endpoints '{"name":"erp-orders","kind":"local-folder"}' | jq -r .id
```

Then import the folder of the flow (its `flow.yaml`, mappings and ERP format: `examples/flows`
has several to start from, listed in [starting flows](starting-flows.md)) into test with the
command line, on a workstation with Node.js and a
checkout of Libredi, through a tunnel to the machine's proxy. It creates the mappings and their
versions, and the flow of the partner, with the endpoint its files come through and the one it
delivers to ([partner onboarding](partner-onboarding.md), step 7):

```bash
ssh -N -L 8080:127.0.0.1:8080 you@edi.example.org &     # the api, on the workstation
LIBREDI_API_TOKEN="$(cat ~/libredi-admin-token)" pnpm --filter @libredi/cli libredi flow import \
  "$PWD/examples/flows/orders-to-csv/flow.yaml" --api http://127.0.0.1:8080/api \
  --partner 'Sample Retail' --source sftp-gateway --destination erp-orders
```

`~/libredi-admin-token` is a copy of `first-admin-token`, readable by you only. A flow changed
later is imported again: a new version of each changed mapping, which the worker runs from the
next message, without a restart. A mapping alone can also be sent from the machine itself, with
`curl` and no Node.js: its YAML file as a new version (`content-type: application/yaml`,
[partner onboarding](partner-onboarding.md), step 7).

Last, the **registries** of the UN/EDIFACT directories your partners use (D.96A, D.01B), without
which the worker cannot read their files. On the machine, in the folder of the installation:

```bash
scripts/build-registries.sh            # or --offline <folder>, below
docker compose restart worker          # it reads them when it starts
```

It runs `libredi registry build` in the Node.js image of the services, so the machine needs no
Node.js: it gets the packages of the command line from the npm registry, downloads each
directory from UN/ECE, checks it against its pinned checksum, and writes
`config/registries/d96a.json` and `d01b.json` (about a minute the first time, the archives kept
in `~/.cache/libredi/registry`):

```text
D96A: 125 messages written to /out/d96a.json (archive from download)
D01B: JUPREQ is left out: it uses UGH, UGT, which the directory does not define
D01B: PAYDUC is left out: it uses UGH, UGT, which the directory does not define
D01B: 192 messages written to /out/d01b.json (archive from download)
```

(`cache` in place of `download` on a later run, `offline` with `--offline`.)

UN/ECE refuses some data-centre addresses (HTTP 403). Then download `d96a.zip` and `d01b.zip` on
another machine, from the addresses of the [registry generator](registry-generator.md#supported-directories)
(or the Internet Archive's copies of them), into one folder of this machine, and give it:
`scripts/build-registries.sh --offline ~/unece`. The checksums are checked either way, and the
archives are never committed anywhere ([offline mode](registry-generator.md#offline-mode)).

**7. A test file.** The partner, or you with its private key (`retail` below), uploads a file into
`in/`. The first connection asks to accept the host key: compare it with the fingerprint of step 1,
answer `yes`, then leave with `bye`:

```bash
sftp -P 2022 -i ~/retail retail@edi.example.org
```

Then the file, here the fictitious order of the reference flow, sent by the GLN of step 3, without
a question (`-b` never asks, and refuses a server it does not know). It moves to `in/.processed/`,
the console's **Messages** page shows its message, from `received` to `delivered`, and the ERP's
file is in `data/erp/in/`:

```bash
printf '%s\n' 'put examples/flows/orders-to-csv/fixtures/po-0100.edi in/po-0100.edi' |
  sftp -b - -P 2022 -i ~/retail retail@edi.example.org
curl -sf -H @.auth "$api/messages?environment=test" | jq -r '.items[0].state'
```

A message that stops at `failed` says why on its page; [troubleshooting](troubleshooting.md) and
[operations](operations.md) say what to do. Once the cause is fixed (the partner's identifier,
say), **replay** the message from its page: the same file uploaded again is recorded as a
`duplicate` of the first message, and nothing runs. When the flow works in test, promote it
([partner onboarding](partner-onboarding.md), step 7). Last, `rm .auth`: it holds your admin token.

## Email and webhooks

Every transport is an endpoint of `config/connectors/connectors.json`, with its secrets in files of
`config/secrets/`, and the same name as an endpoint of the api: [connectors](connectors.md) has
every setting. After a change, `docker compose restart connectors` (they read the file when they
start), then `docker compose logs --tail 20 connectors`: they refuse to start with a list of what is
wrong.

- **A partner's own SFTP or FTP server**, polled for its files and pushed the results:
  `"kind": "sftp"` with the fingerprint of its host key and the key's type (`hostKeyFingerprint`,
  `"SHA256:... (ED25519)"`, as `ssh-keygen -l` prints it), which is required, or `"kind": "ftp"`
  with `"tls": "explicit"`.
- **Email**: `"kind": "imap"` polls a mailbox for attachments from `allowedSenders`, and takes
  only the mail that your mail server authenticated: give the `authServId` it writes in its
  `Authentication-Results` headers (required). The check is a DMARC pass by default;
  `"requireAuthentication": "dkim"` asks for an aligned DKIM pass instead, and `"none"` turns it
  off ([connectors](connectors.md#files-in)). `"kind": "smtp"` sends files as attachments.
- **Webhooks**: `"kind": "webhook"` posts each file to an HTTPS address of the ERP or of a partner,
  signed with HMAC-SHA256 (`Libredi-Signature`) and with an `Idempotency-Key`. Libredi does not
  receive webhooks yet: a partner sends files over SFTP or email.
- **Destinations inside your network** (a private address) are refused unless listed in
  `"egress": {"allow": [...]}`, so that a mistyped or hostile endpoint cannot reach the machine's
  neighbours.

The console tests a new endpoint step by step (**Endpoints**, *Test the connection*), before it is
in `connectors.json`. On purpose, the test cannot read the secrets of `config/secrets/`: give it the
secret of the endpoint under test in a folder of its own ([testing an
endpoint](connectors.md#testing-an-endpoint)).

## Configuration and data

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
  ([connectors](connectors.md#in-compose)); `registries/` for the worker, and
  `alerts/alerts.json`, who the worker tells of a failed or stuck message
  ([alerts](operations.md#alerts)); and `retention/retention.json`, how long each environment keeps
  its messages and files ([retention](operations.md#retention), Libredi's defaults without it).
  The flows are not files: the worker runs those the api stores, which you create in the console or
  import with `libredi flow import` ([partner onboarding](partner-onboarding.md)).

At each `docker compose up`, the one-shot `migrate` service runs first: it applies the missing
migrations, then creates the login role of each service (`libredi_api_login`...) or sets its
password again from `.env`. It is the only container with the database owner's password; the
services start once it has succeeded (`docker compose logs migrate` says why when it fails).

`.env` holds every password of the installation: keep a copy of it apart from the backups, as
safely; the private sealing keys of the secrets of the endpoints are there too
([operations](operations.md#the-sealing-keys-of-the-secrets)).
Change the services through `compose.override.yaml`, not `compose.yaml`: an upgrade replaces the
files of the release, and keeps `.env`, `config/`, `data/` and `compose.override.yaml`.

## Backups

The state is the PostgreSQL database and the archive. `scripts/backup.sh` backs them up, encrypted
to age public keys whose private key is not on the machine, and signed; `scripts/verify-backup.sh`
proves that a backup restores; `scripts/restore.sh` restores it, checking every file. Run them every
night from cron, and keep the backups off the machine: [backup and restore](backup.md) has the keys,
the crontab and the alerts.

## Check the installation

Last, and after each upgrade or restore, in the folder of the installation:

```bash
scripts/diagnose.sh --backups /backups        # the folder of the backups
```

It checks the images, the settings, the networks, the migrations, the database with the role of each
service, the clocks, the certificate, the SFTP gateway's host keys, every endpoint of the connectors
(a connection, no transfer), the alerts, the disks and the last backup, and prints one line for each,
with what to do for a `warn` or a `fail` ([what each one
means](operations.md#diagnose-an-installation)). The installation is ready when nothing fails: on a
new machine, `backups` fails until the first one is made. Before real partner traffic, go through the
[go-live checklist](go-live-checklist.md) too.

## Upgrades

Read the release notes of every version between yours and the new one, then take `install.sh` from
the new release, check it as for the [install](#install-with-the-script), and run it on the
installation:

```bash
release=https://github.com/imapanda/libredi/releases/download/v1.0.0
curl -fsSLO "$release/install.sh" -O "$release/SHA256SUMS"
grep ' install.sh$' SHA256SUMS | sha256sum -c
sh install.sh --upgrade --version v1.0.0 --dir ~/libredi \
  --backup-recipients /etc/libredi/backup-recipients.txt
```

It follows the order of [upgrades](upgrades.md), and the flows stop only from the backup to the
start:

1. **The checks before an upgrade** of the new release, which it downloads and checks
   ([upgrades](upgrades.md#checks-before-an-upgrade)), on the database of the running stack, reading
   only. When one lists something, it stops there, with what to fix, and nothing of the installation
   has changed: fix it, then run the same command again (`--accept-checks` goes on when all of it is
   past and cannot be fixed).
2. **Its files**: put in place (your `.env`, `config/`, `data/` and `compose.override.yaml` stay), with
   the settings the new version needs added to `.env`. The old version keeps running.
3. **Its images**: their [signatures](#signatures) checked, then pulled, while the old version runs.
   The new connectors then read your configuration and say what would keep them from starting: it
   stops there when something would.
4. **The backup**: the services that take files stop (`api`, `worker`, `connectors`, and the SFTP
   gateway), and `scripts/backup.sh` of the new release backs up the database and the archive,
   encrypted to your keys (`--backup-recipients`, plus `--backup-sign-key`; `--backup-plaintext`
   for a test machine), into `backups/before-<version>-<time>/`: the last state of the old version.
5. **The check of the backup**: restored into a throw-away database when it can be read on the
   machine (`--backup-plaintext`, or `--backup-identity` with the age private key, brought for the
   occasion: it does not live on the machine), else its checksums only, and it says so. Only then
   does `.env` name the new version: until there, a restart of the machine starts the containers of
   the old version again. Run no `docker compose up` in the meantime: it would give the old images
   the settings of the new files.
6. **The start**: the one-shot `migrate` applies the new migrations first, then the services start;
   the jobs that waited in the queues go on.

An older release than the one installed is refused: its images would run on a database that the
newer one migrated forward. Going back is a restore of the backup of the older version, which sets
the newer database aside, then `--allow-downgrade`
([rolling back](upgrades.md#rolling-back)).

If the backup fails, the services that were stopped start again and nothing is migrated: fix the
cause and run the same command again. A run stopped after the backup takes up where it was, without
backing up twice. Keep the backup until the new version has run for a while: it is the way back to
the earlier one ([rolling back](upgrades.md#rolling-back)).

## Everyday commands

In the folder of the installation (`.env` gives Compose the images, the profiles and the passwords):

```bash
docker compose ps                                       # state and health of each service
docker compose logs --follow worker                     # the logs of a service (JSON lines)
docker compose up --detach --wait --scale worker=3      # more workers
docker compose restart connectors                       # after a change of connectors.json
docker compose down                                     # stop; the data stays
```

[Operations](operations.md) is the guide of the person who runs it: queues, dead letters, replays,
dashboards and alerts, storage, tokens, certificates and host keys.

## Troubleshooting

- You do not know where to look: `scripts/diagnose.sh` ([what it
  checks](operations.md#diagnose-an-installation)).
- The install script, Docker, HTTPS: [troubleshooting](troubleshooting.md#installing).
- A service that is not healthy, a 421, a port in use: [the Compose
  stack](troubleshooting.md#the-compose-stack). `docker compose logs <service>` says why, in JSON
  lines; `migrate` first, when the services do not start.
- A message that failed, a queue that does not drain: [operations](operations.md).
- Still stuck: [support](../SUPPORT.md), with the archive that `scripts/support-bundle.sh` makes, without
  your secrets or your partners' names ([a support bundle](operations.md#a-support-bundle)).

## The stack with Docker Compose

What runs, and how it is protected:

- **The reverse proxy** (Caddy, built from its sources with the fixes of its libraries) is the only
  container with a port on the host, `127.0.0.1:8080`; with `tls`, the second proxy publishes 80
  and 443; with `sftp`, the gateway publishes its port. They route `/api` to the api, `/mcp` to the
  MCP server and the rest to the console.
- **The services** (`api`, `worker`, `translator`, `connectors`, `mcp`, `web`) run read-only,
  without capabilities, as your user (or the user of their image), with limits on memory, CPU and
  processes. So do PostgreSQL (as `postgres`), the SFTP gateway (as `sftpgo`) and the proxy (as
  65532, which opens port 80 without a capability); the `tls` proxy runs as root, without any
  capability either ([operations](operations.md#how-the-containers-run)). Only the
  connectors, and the `tls` proxy for its certificates, open connections to the Internet
  ([networks](operations.md#networks)); the translator cannot reach the database. The `api` and the
  `connectors` share the internal `data` network, and every call between them carries the shared
  service secret (`CONNECTORS_API_SECRET`), which each side checks (decided on 2026-12-04).
- **PostgreSQL** keeps its data in the volume `libredi_postgres-data`, and every service logs in
  with a role of its own.

**One installation per machine**, as it comes: `compose.yaml` names its Compose project
`libredi`, so a second installation in another folder would take over the first one's containers
and volumes, and the script refuses it. To run two (a test one beside production, say), install the
second with a project name and a port of its own: `--dir ~/libredi-test --project libredi-test
--port 8081`. For an SFTP gateway of its own, set another `LIBREDI_SFTP_PORT` in its `.env` after that,
then run the script again with `--sftp`; only one of them can answer on 80 and 443 with `--domain`.
`.env` keeps the name (`COMPOSE_PROJECT_NAME`), which the scripts follow, since they run
`docker compose` in their folder. It cannot change afterwards: the volumes, and so the data, go by it.

To run it from a clone instead, for development: `scripts/init-env.sh`, then
`docker compose up --build --wait` ([development](development.md)); or
`sh scripts/install.sh --source . --build`.

## Command line

Requirements: Git, [Node.js 26.15.1](https://nodejs.org/) and pnpm 12.15.0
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

## Remove

In the folder of the installation:

```bash
docker compose down --volumes    # also deletes the database and the SFTP gateway's host keys
```

Then delete the folder, after keeping what you need of `data/` (the archive) and the backups.

## Not in this release

- **AS2** (M8), **French e-invoicing** through a *plateforme agréée* (M9), and **several machines**
  with Kubernetes and Helm, a managed PostgreSQL or an S3 archive (M10): see the
  [roadmap](roadmap.md). Libredi is not a *plateforme agréée* and does not act as one.
- **Receiving webhooks**: partners send files over SFTP, FTP or email.
- **The SFTP gateway's users from the console**: through SFTPGo's REST API, as above.
- **A hosted offer**: not available.
