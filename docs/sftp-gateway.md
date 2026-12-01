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
- **Console**: the page that manages SFTP users and folders, and the console's "About"
  page, show the attribution text with the source link (to add with the console pages).
- **Version and link stay in step**: the source link names the exact tag of the pinned
  image. Updating the image means updating the tag in this page, the README and the
  console in the same pull request.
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

## From an upload to a Libredi message

The acceptance rule is "an upload produces one message, even with retries". The archive
comes first ([architecture](architecture.md), "Archive first"):

1. A partner uploads `in/orders.edi`. SFTPGo writes it atomically (`upload_mode`) and fires
   an `upload` event.
2. An event rule on `upload`, restricted to `in/` folders, runs an **HTTP action**: a
   multipart `POST` to the api's internal intake endpoint on the private network, with the
   file as one part and its metadata (`{{.Name}}`, `{{.VirtualPath}}`, `{{.FileSize}}`,
   `{{.Timestamp}}`) as another. The request is authenticated with a service token.
3. The api stores the bytes in the archive, by SHA-256, and records the message and its
   first job in one transaction. It answers 2xx only after that commit.
4. On a 2xx, the next action of the rule moves the file to `in/.processed/` (or deletes
   it, per endpoint). On a failure the file stays in `in/`, and a scheduled event rule
   sends the files still waiting there again.
5. The intake is idempotent on (endpoint, path, SHA-256): a re-sent file whose first
   attempt was in fact committed returns the existing message instead of creating a
   second one.

Files for a partner or the ERP travel the other way: the `connectors` service writes them
into the user's `out/` folder through the shared storage, under a temporary name renamed
at the end, and the partner downloads them.

## Not decided yet

- Whether the SFTPGo web admin is exposed at all, or every user and folder is managed from
  the Libredi console through SFTPGo's REST API (preferred: one console, one set of roles).
- FTPS: off by default; enabled per deployment for partners who cannot use SFTP.
