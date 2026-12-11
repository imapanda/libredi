# SFTP gateway (SFTPGo)

Partners and the ERP drop and pick up files over SFTP or FTPS on Libredi's own server. That
server is [SFTPGo](https://github.com/drakkan/sftpgo), run as an unmodified container
([ADR 3](adr/0003-reuse-before-build.md)): Libredi writes no SFTP server code. This page
records the design of the `sftp-gateway` service and the licence terms that come with it.

Status: the Compose service and its database exist, behind the `sftp` profile (below).
The upload hook (#105) lands with the api intake. The configuration names below were
checked against SFTPGo v2.7.6.

Outbound transfers to a partner's own SFTP server are not the gateway's job: the
`connectors` service pushes and polls those (`services/connectors/internal/remote`).

## Attribution and source

SFTPGo is licensed under the [GNU AGPL v3.0](https://github.com/drakkan/sftpgo/blob/v2.7.6/LICENSE)
with [additional terms](https://github.com/drakkan/sftpgo/blob/v2.7.6/NOTICE) under its
sections 7.3(b) and 13.1. When SFTPGo is offered through a network and configured through
another product's frontend, which is how Libredi uses it, the product must:

1. give reasonable but clear attribution to the SFTPGo project and its authors;
2. not imply any endorsement by, or affiliation with, the SFTPGo project;
3. prominently offer every remote user a link to the Corresponding Source of the SFTPGo
   version in use, in the SFTPGo source repository.

Libredi honours these terms as follows:

- **Attribution text**, used wherever SFTPGo is mentioned to users: "File transfers over
  SFTP and FTPS are served by SFTPGo, by Nicola Murino and contributors, licensed under the
  GNU AGPL v3.0. Libredi is not affiliated with or endorsed by the SFTPGo project. Source
  code of the SFTPGo version in use: <https://github.com/drakkan/sftpgo/tree/v2.7.6>."
- **Documentation**: this page and the "Third-party components" section of the
  [README](../README.md).
- **Console**: every page, the sign-in page included, ends with a footer that gives the
  attribution and links the source of the SFTPGo version in use and the source of Libredi; the
  footer links the "About and licences" page, which gives the full attribution text, SFTPGo's
  licence and additional terms, and Libredi's AGPL-3.0 licence and source
  (`services/web/src/licences.ts`, whose version a test keeps equal to the image's tag). The page
  that manages SFTP users and folders will show the attribution too, when it exists.
- **A hosted offer**: there is none today. A future hosted offer of Libredi would serve SFTPGo to
  remote users as well, so it must show the same: the attribution, no implied endorsement, and a
  prominent link to the source of the SFTPGo version it runs, on its site and in what it sends to
  its users, besides the source of the Libredi version it runs (AGPL-3.0, section 13).
- **Version and link stay in step**: the source link names the exact tag of the pinned
  image. Updating the image means updating the tag in this page, the README and
  `services/web/src/licences.ts` in the same pull request.
- SFTPGo's own web admin and web client, if enabled, keep their built-in branding.

## Image

`drakkan/sftpgo:v2.7.6-alpine@sha256:484f430b2115ec8e015644b1a5e54a5f5b8568f883cb5146e9043885f691d8f7`
(multi-platform index digest). It runs as user 1000, reads `/etc/sftpgo/sftpgo.json`, and
takes any setting from an environment variable named `SFTPGO_<SECTION>__<KEY>`, for
example `SFTPGO_DATA_PROVIDER__DRIVER`. Libredi configures it through environment
variables only, so the image stays unmodified.

## Running it with Compose

The `sftp-gateway` service of `compose.yaml` is off by default. To turn it on:

1. Set `SFTPGO_DB_PASSWORD` in `.env` **before PostgreSQL first starts**: the PostgreSQL
   image then creates the `sftpgo` role and database (`infra/postgres/20-sftpgo.sh`).
2. Start the stack with the profile: `COMPOSE_PROFILES=sftp docker compose up --wait`.
3. SFTP listens on `127.0.0.1:${LIBREDI_SFTP_PORT}` (2022 by default). SFTPGo generates
   its host keys on first start, in the `sftpgo-keys` volume, and keeps files in the
   `sftpgo-data` volume.

For a PostgreSQL data directory created before the password was set, create the role and
database once by hand, with the password of `.env`:

```sh
docker compose exec -T postgres psql --username=libredi --dbname=libredi \
  --set=password="$SFTPGO_DB_PASSWORD" <<'SQL'
create role sftpgo login password :'password';
create database sftpgo owner sftpgo;
revoke all on database sftpgo from public;
SQL
```

No default admin is created: SFTPGo's own default would use well-known credentials. Users
are added through SFTPGo's REST API from the private network, and later from the console.
`scripts/smoke-compose.sh` starts the profile, and checks the health of SFTPGo, its SSH
handshake on 127.0.0.1 and its tables in the `sftpgo` database.

## Users, folders and storage

- **One SFTPGo user per partner endpoint, and one for the ERP**, each with an `in/` folder
  (files to Libredi) and an `out/` folder (files from Libredi). Partners log in with a
  public key, or a password when they cannot; passwords and keys never live in the
  repository.
- **Storage shared by every replica**: SFTPGo's S3 backend (the same bucket family as the
  archive, under its own prefix) or a shared volume. A replica keeps nothing on its local
  disk.
- **Data provider: PostgreSQL**, in a database `sftpgo` owned by a role `sftpgo`, separate
  from Libredi's schemas (one schema, or here one database, per service: ADR 10). SFTPGo
  creates and upgrades its own tables (`sftpgo initprovider`, `update_mode`), which
  Libredi's migrations must never touch.

```text
SFTPGO_DATA_PROVIDER__DRIVER=postgresql
SFTPGO_DATA_PROVIDER__NAME=sftpgo
SFTPGO_DATA_PROVIDER__HOST=postgres
SFTPGO_DATA_PROVIDER__PORT=5432
SFTPGO_DATA_PROVIDER__USERNAME=sftpgo
SFTPGO_DATA_PROVIDER__PASSWORD=<from a secret>
SFTPGO_DATA_PROVIDER__SSLMODE=<0 disable on the internal network; 3 verify-full across hosts>
SFTPGO_DATA_PROVIDER__CREATE_DEFAULT_ADMIN=false
```

## Several replicas

Like every Libredi service, the gateway scales to N replicas
([ADR 2](adr/0002-technical-services-and-horizontal-scaling.md)):

- A **TCP load balancer** (not the HTTP proxy) spreads SFTP connections on port 2022, and
  FTPS control and passive ports if FTPS is enabled. With the PROXY protocol
  (`SFTPGO_COMMON__PROXY_PROTOCOL`), SFTPGo sees the partner's real address for its
  allow-lists and its defender.
- **Every replica presents the same SSH host keys**, mounted read-only from a secret
  (`SFTPGO_SFTPD__HOST_KEYS`). Otherwise a partner that pinned the key would see a
  mismatch on half of its connections.
- Users, folders and event rules live in PostgreSQL, so a change made on one replica is
  seen by all.

## Network exposure

To publish its port, Docker needs the gateway on a network that is not internal: in
Compose it sits on `edge`, next to the proxy, and so it can open connections to the
Internet. That breaks the rule that only `connectors` reaches out. SFTPGo has no reason to,
except for features Libredi leaves off (HTTP actions to outside hosts, cloud storage
backends, plugins). In production, close that path:

- an egress firewall on the host or the network that drops new outbound connections from
  the gateway's containers, except to PostgreSQL, the storage and the connectors hook; or
- a TCP proxy (or the load balancer) on its own network in front of the gateway, with the
  gateway itself on internal networks only.

## From an upload to a Libredi message

The acceptance rule is "an upload produces one message, even with retries". The archive
comes first ([architecture](architecture.md), "Archive first"):

1. A partner uploads `in/orders.edi`. SFTPGo writes it atomically (`upload_mode`) and fires
   an `upload` event.
2. The event rule `libredi-upload-to-intake` (`infra/sftpgo/upload-rule.json`), restricted
   to `/in/*`, runs an **HTTP action**: a multipart `POST` to the connectors service,
   `http://connectors:8080/hooks/sftpgo/upload`, on the private network, with the user
   name, the virtual path and the file. It authenticates with HTTP basic credentials that
   SFTPGo stores encrypted.
3. The hook (`services/connectors/internal/sftpgateway`) checks the credentials in
   constant time, reads the file (50 MiB at most), writes it to the shared archive, and
   calls the api's intake by reference, `POST /messages/archived`, with an operator token,
   the SHA-256, the size and an idempotency key derived from the user, the path and the
   content. Only the reference travels to the api (ADR 10, section 4). SFTPGo can only
   send files as multipart, which is why the hook sits in between.
4. The api checks that the archive holds the object with that size, records the message,
   and answers 2xx only after that commit. The hook then answers 200, and the next actions
   of the rule create `in/.processed/` and move the file there, under a name prefixed with
   the event time.
5. On any other answer (`stop_on_failure`), the file stays in `in/`. Sending it again gives
   the same idempotency key, so the api returns the message it already recorded instead of
   creating a second one: an upload produces one message, even with retries. Re-sending the
   files left in `in/` on a schedule is a follow-up.

The hook talks to the api's intake through the `Intake` interface; `APIIntake`, its HTTP
implementation, follows the contract of `POST /messages/archived` (#273, #292). To load the rule
into SFTPGo, replace the placeholder password with the hook's, then create the three actions and
the rule through SFTPGo's REST API (`POST /api/v2/eventactions`, then
`POST /api/v2/eventrules`) with an SFTPGo admin token, from the private network.

Files for a partner or the ERP travel the other way: the `connectors` service writes them
into the user's `out/` folder through the shared storage, under a temporary name renamed
at the end, and the partner downloads them.

## Partners kept apart

Each partner's account sees its own home folder as `/`, and nothing above it. CI proves it at every
change of the gateway (`scripts/test-sftp-isolation.sh`, #399): PostgreSQL and SFTPGo of
`compose.yaml` in a project of their own, and three partners, each with a home folder of its own, a
key, and every permission inside its folder (the most a partner could be given): `alpha`, whose
files are the target, `beta`, and `al`, whose folder `/srv/sftpgo/al` is a prefix of alpha's (a
check that compares paths as strings would let it through). Beta and al try to reach alpha's files:

| Way in | Tried |
| --- | --- |
| Up the tree | `ls`, `cd`, `get`, `put`, `rename` (a file, a folder), `rm`, `mkdir`, `chmod` through `..` |
| Other spellings | absolute paths (`/srv/sftpgo/alpha`, `/alpha`), `./../`, `//`, `\`, `%2e%2e`, upper case, full-width dots and slash |
| Symbolic links | links planted on disk in their folders (to `../alpha`, to `/srv/sftpgo/alpha`, to alpha's file, to `/`), and links they make themselves, then reads and writes through them |
| Hard links | `ln` (`hardlink@openssh.com`) to alpha's file, by `..` and by absolute path |
| Another account | their key on alpha's account |
| SSH commands | `cat`, `sha1sum`, `md5sum`, `sha256sum`, `sha512sum`, `cd`, `scp -f`, `ls`; and `scp -O` both ways |

The test fails if any output or download of beta or al holds alpha's file (its content, its
checksums, or the name of a file no command names), if anything outside their own folders changed
(type, mode, owner, links, size, time, link target or content), or if a key opens another
account. Their own uploads and downloads must work before and after, so that a broken or banned
account cannot pass for a safe one; a copy of the test that gives beta the parent folder fails.

Not covered by the test: FTP and WebDAV, off in SFTPGo by default and not published by Compose,
and SFTPGo's REST API, which Compose does not publish either (only port 2022 is).

**Partners' accounts in production**: one home folder per partner, never shared by two accounts
(SFTPGo allows it) and never through a virtual folder; the local file system; and the least
permissions, not `*`:

```json
{ "/": ["list"], "/in": ["list", "upload", "overwrite", "create_dirs", "rename"],
  "/out": ["list", "download"] }
```

No `create_symlinks`, `chmod`, `chown`, `chtimes` or `delete` unless a partner needs it.

## Not decided yet

- Whether the SFTPGo web admin is exposed at all, or every user and folder is managed from
  the Libredi console through SFTPGo's REST API (preferred: one console, one set of roles).
- FTPS: off by default; enabled per deployment for partners who cannot use SFTP.
