# SFTP gateway (SFTPGo)

Partners and the ERP drop and pick up files over SFTP or FTPS on Libredi's own server. That
server is [SFTPGo](https://github.com/drakkan/sftpgo), run as an unmodified container
([ADR 3](adr/0003-reuse-before-build.md)): Libredi writes no SFTP server code. This page
records the design of the `sftp-gateway` service and the licence terms that come with it.

Status: the Compose service and its database exist, behind the `sftp` profile (below), and the
connectors serve its upload hook (#105, below). The configuration names below were checked
against SFTPGo v2.7.6, and the gateway's end-to-end test passes on v2.8.0.

Outbound transfers to a partner's own SFTP server are not the gateway's job: the
`connectors` service pushes and polls those (`services/connectors/internal/remote`).

## Attribution and source

SFTPGo is licensed under the [GNU AGPL v3.0](https://github.com/drakkan/sftpgo/blob/v2.8.0/LICENSE)
with [additional terms](https://github.com/drakkan/sftpgo/blob/v2.8.0/NOTICE) under its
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
  code of the SFTPGo version in use: <https://github.com/drakkan/sftpgo/tree/v2.8.0>."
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

`drakkan/sftpgo:v2.8.0-alpine@sha256:56feb64d0d037a343668c340f8d3a6fb87e9f773ac98e103ecbcaa06635365bd`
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
are added through SFTPGo's REST API from the private network, and later from the console; the
[install guide](install.md#first-partner-over-sftp) creates an admin with a random password of
`.env`, its API on `127.0.0.1` only, in `compose.override.yaml`.
`scripts/smoke-compose.sh` starts the profile, and checks the health of SFTPGo, its SSH
handshake on 127.0.0.1 and its tables in the `sftpgo` database.

SFTPGo logs at `info` (`SFTPGO_LOG_LEVEL` in `compose.yaml`): at its default, `debug`, it logs every
connection opened and closed, which fills the logs of a busy gateway (#454). To diagnose a
partner's connection, set `SFTPGO_LOG_LEVEL: debug` for the `sftp-gateway` service in
`compose.override.yaml` for a while.

## Users, folders and storage

- **One SFTPGo user per partner, and one for the ERP**, each with an `in/` folder (files to
  Libredi) and an `out/` folder (files from Libredi). Partners log in with a public key, or with a
  password only when `LIBREDI_SFTP_PASSWORD_LOGIN=true`; passwords and keys never live in the
  repository.
- **One api endpoint per SFTPGo user** (#546): the connectors' `sftpGateway.endpoints` maps
  each user to the endpoint its uploads are recorded through. The api takes the direction and
  the partner of a file from its endpoint: a partner's endpoint makes inbound files of that
  partner, the ERP's (no partner) outbound files. So two partners never share an endpoint, and
  the ERP's uploads are never taken for a partner's. Each environment has its endpoints:
  `sftpGateway.environments` says a user's.
  - **A user `endpoints` does not name is refused**, once it names any: each upload is logged at
    the `error` level with the user, and the file stays in the user's `in/`. Once the user is
    named (and the connectors restarted), the sweeper records what it left there. A forgotten
    user's files are never recorded through another's endpoint. Without `endpoints`, every user
    goes through `sftp-gateway`.
  - **A user of a partner mapped to the ERP's endpoint by mistake is refused** too: the api
    takes no partner on the ERP's endpoint of the gateway (kind `sftp-folder`), so name the
    partner of each partner's user in `partners`.
- **The ERP's user can make Libredi send EDI to partners**: whatever it uploads is converted
  and sent on as the ERP's own. On a gateway that partners reach from the Internet, restrict it
  (SFTPGo's `filters.allowed_ip` set to the ERP's addresses, a key and no password,
  `max_sessions`), or keep the ERP on a folder endpoint of the connectors, off the gateway.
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

## Against password guessing and floods

Partners reach the gateway from the Internet, where SFTP does not go through the reverse proxy and
its limits (#396), so SFTPGo's own guards are on (`compose.yaml`, #464):

- **Keys only.** Password and keyboard-interactive logins are off: there is no password to guess.
  For a partner that cannot use a key, `LIBREDI_SFTP_PASSWORD_LOGIN=true` in `.env` turns password
  logins back on, for users that have a password; give it a long one, and its addresses.
- **The defender bans an address whose logins fail.** A refused key of a known user scores 1, an
  unknown user name 3, a connection refused for the rate or the connections of an address 1; an
  address that reaches 10 within 10 minutes (10 refused keys, 4 unknown names, 10 refused
  connections) is refused for 30 minutes, longer each time it comes back. Refused connections
  count toward a ban too: an address that keeps going over its caps is banned, one burst over them
  is not. Partners with fixed addresses can go on SFTPGo's safe list, which the defender never
  scores or bans: an entry of the IP list type `defender` in mode `allow`, added with the REST API
  (`POST /api/v2/iplists/2`, `ipornet` and `mode: 1`). `LIBREDI_SFTP_BAN_SCORE` and `LIBREDI_SFTP_BAN_MINUTES`
  change them. A client offers every key of its SSH agent: tell partners to name theirs
  (`IdentitiesOnly=yes` and `-i`), or a partner with many keys bans itself.
- **The connectors count as an address too.** The [sweeper](#files-left-in-in) calls SFTPGo's REST
  API as each user, and a call as a user SFTPGo does not have (a partner being onboarded, one
  removed from SFTPGo first) is two events of 3 points: two such calls within 10 minutes ban the
  connectors, for every user, and each call made while they are banned adds 15 minutes to the ban
  (#646, seen on v2.8.0). So the sweeper tries one refused user at a time, 11 minutes apart, and
  stays away for an hour, then two, and so on up to a day, once it is banned. Keep
  `LIBREDI_SFTP_BAN_SCORE` above 6. It keeps how SFTPGo takes each user in the database
  (`connectors.file_failures`), so that connectors restarted while a partner is being onboarded are
  not banned, and go on with the other users at once.
- **Connections are capped**: 20 at once per address (`LIBREDI_SFTP_CONNECTIONS_PER_ADDRESS`), 200
  in all (`LIBREDI_SFTP_CONNECTIONS`); an address opens at most 10 SFTP connections a second
  (bursts of 20). A session idle for 5 minutes is closed by a check that runs every 3 minutes, so
  within 5 to 8 minutes. A connection that never logs in stays for up to 2 minutes (SFTPGo's fixed
  handshake timeout, not configurable in v2.7.6) and counts toward the total cap meanwhile. The
  total cap keeps the gateway within its memory, at a price: addresses that hold many idle or
  unauthenticated connections can fill it for that time, and a wide attack can keep it full. A
  front with its own limits (below) is the answer to a wide attack. A cap set to 0 is no limit.
- **Each user to its addresses**, when the partner has fixed ones, and keys only, with these
  filters of the user ([install](install.md#first-partner-over-sftp) creates it so):

  ```json
  "filters": {
    "denied_login_methods": ["password-over-SSH", "keyboard-interactive"],
    "allow_api_key_auth": true,
    "allowed_ip": ["198.51.100.10/32"]
  }
  ```

- **A banned address**: `docker compose restart sftp-gateway` lifts every ban (the driver is
  `memory`). To lift one, SFTPGo's REST API lists them (`GET /api/v2/defender/hosts`) and removes
  one by the `id` of the list (`DELETE /api/v2/defender/hosts/{id}`), with an admin token. A wrong
  admin password counts too, for the address the REST API is called from.
- **Which address is banned**: Docker keeps the partner's address when the port is published on a
  public IPv4 address: set `LIBREDI_SFTP_BIND` to that address rather than `0.0.0.0`. Published on
  `127.0.0.1`, or reached over IPv6 without Docker's own IPv6 routing, every client shares the
  address of the Compose network's gateway, and one ban stops them all: put a TCP proxy that keeps
  the address (PROXY protocol, below) in front instead. A ban is per address: if the
  gateway is ever published on IPv6, a client that rotates addresses in its prefix is not stopped
  by it. `scripts/smoke-compose.sh` checks that an address is banned after four unknown names.

## Several replicas

Like every Libredi service, the gateway scales to N replicas
([ADR 2](adr/0002-technical-services-and-horizontal-scaling.md)):

- A **TCP load balancer** (not the HTTP proxy) spreads SFTP connections on port 2022, and
  FTPS control and passive ports if FTPS is enabled. With the PROXY protocol
  (`SFTPGO_COMMON__PROXY_PROTOCOL`), SFTPGo sees the partner's real address for its
  allow-lists and its defender. With several replicas, the defender shares its bans through
  PostgreSQL: `SFTPGO_COMMON__DEFENDER__DRIVER=provider`.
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

1. A partner uploads `in/orders.edi`. SFTPGo writes it atomically (`upload_mode` 1, set in
   `compose.yaml`: under a hidden temporary name, renamed once complete, removed if the upload
   fails) and fires an `upload` event.
2. The event rule `libredi-upload-to-intake` (`infra/sftpgo/upload-rule.json`), restricted
   to `/in/*`, runs an **HTTP action**: a multipart `POST` to the connectors service,
   `http://connectors:8080/hooks/sftpgo/upload`, on the private network, with the user
   name, the virtual path, the time of the event and the file. It authenticates with HTTP basic
   credentials that SFTPGo stores encrypted.
3. The hook (`services/connectors/internal/sftpgateway`) checks the credentials in
   constant time, reads the file (50 MiB at most), writes it to the shared archive, and
   calls the api's intake by reference, `POST /messages/archived`, with an operator token,
   the SHA-256, the size and an idempotency key derived from the user, the path, the
   content and the time of the event. Only the reference travels to the api (ADR 10, section 4).
   SFTPGo can only send files as multipart, which is why the hook sits in between.
4. The api checks that the archive holds the object with that size, records the message,
   and answers 2xx only after that commit. The hook then answers 200, and the next actions
   of the rule create `in/.processed/` and move the file there, under a name prefixed with
   the event time.
5. On any other answer (`stop_on_failure`), the file stays in `in/`. The sweeper of the connectors
   sends again the files left there ([below](#files-left-in-in)), once it has asked the api whether
   it has the file already (the hook's answer lost, or the move failed): an upload produces one
   message, even with retries.
6. **The same file uploaded again**, under the same name, is another upload (#579): the api records
   it as a `duplicate` of the first message, visible in the console with its own time, and nothing
   runs. To run a file again, [replay](operations.md#a-failed-message-and-replay) its message. A rule
   loaded in SFTPGo before it sent the time of the event (`timestamp`) gives the same result, as
   SFTPGo calls the hook once per upload: there is no need to load it again.
7. A file over what its partner may send (#398) is refused: over its size, for good (the
   hook answers 422); over a rate or a daily quota, until it frees (503, the file is sent again
   later). See [what a partner may send](operations.md#what-a-partner-may-send). SFTPGo can also
   stop a large upload before it ends: the `max_upload_file_size` filter of the user.

The hook writes the uploaded file to the archive as it reads it, never holding it whole, and
handles 8 uploads at once; the others wait for their turn as long as SFTPGo waits for them. A file
over 50 MiB is refused (413) as soon as it passes the limit, and the archive keeps nothing of it.

The hook may take up to 75 seconds to read the upload and answer, more than the 60 seconds
SFTPGo waits: a slow api makes SFTPGo count a failure, and the sweeper finds the file, rather
than the connectors losing an answer SFTPGo was still waiting for.

### Temporary names and renames

Many clients upload under a temporary name and rename the file once it is complete: WinSCP
writes `orders.edi.filepart`, others `.part`, `.tmp`, or a hidden name. The hook records only a
file directly in `in/` whose name is not temporary (`Recordable` in `sftpgateway/names.go`:
neither a leading `.` nor `.tmp`, `.part` or `.filepart` at the end, in any case). For the
others it answers 422 before it archives anything, so the rule stops before it moves the file,
and the client's rename finds it where it left it.

The second rule, `libredi-rename-to-intake`, fires on a `rename` and posts the file under its new
name (`{{.VirtualTargetPath}}`), then moves it to `in/.processed/` as the upload rule does.
SFTPGo matches a rename on its source, and its patterns cannot leave names out (a pattern with
`inverse_match` widens the rule rather than narrowing it), so the rule takes every rename whose
source is in `in/` or in the home folder, and the hook leaves out what is not a file of `in/`. The
moves of the rules themselves fire no event; the sweeper's moves, made through SFTPGo's API, do,
and the hook refuses them (422: their target is in `in/.processed/` or `in/.rejected/`). The
partner's user needs the `rename_files` permission in `in/` ([install](install.md)).

The sweeper leaves temporary names too: a client that gave up before its rename did not send a
whole file. A file that keeps a temporary name for more than a day is logged once, at the `warn`
level (`a file has kept a temporary name in the in folder`), and stays where it is: the client did
not rename it, or its real name is one Libredi takes for a temporary one (`report.part`), and a
person must look.

### Files left in in

SFTPGo calls the hook once per upload. When the call fails (the api or the connectors restarting,
PostgreSQL unavailable, an api slower than SFTPGo's timeout), the rule stops and the partner's file
stays in `in/`, while the partner believes it delivered. The **sweeper** of the connectors
(`sftpGateway.sweep`, under a lease so that one replica sweeps) lists the `in/` folder of each user
every `interval` (5 minutes by default), and each file older than `after` (10 minutes by default;
at least 10 seconds) goes through the steps of the hook: the archive, then the intake, unless the
api has a message of the same user, path and content received since the file was written, in the
last 3 days: the hook did record it, and the log gives the message. It is then moved to
`in/.processed/`, as the rule would have moved it. An empty file, one over what its partner may
send, or one over 50 MiB, goes to `in/.rejected/` for a person to look at. Each file found is
logged at the `error` level (`an upload was left in the in folder`), and
`libredi_sftp_gateway_swept_total` counts what the sweeper did by `outcome`: `recorded`,
`rejected`, or `failed` (left for the next sweep). The sweeper relies on atomic uploads: with
SFTPGo's default `upload_mode` 0, an upload that stalls or breaks stays in `in/` cut short, and
would be recorded as it is.

- A sweep takes at most 100 files per user; the next one takes the others.
- A file whose download is not the size listed is still being written, and is left.
- A file recorded (or refused for good) that cannot be moved out of `in/` after three sweeps is
  left alone until the connectors restart, with a last `error` line: a person must look. Any
  other failure (the intake, the archive or SFTPGo unavailable) leaves the file for the next
  sweep, however many times (#510): after an outage of the api, the files are recorded.
- When the api refuses the connectors rather than the file (#648), the files stay in `in/` and the
  sweep of that user stops: their token expired or was revoked, the api does not have the endpoint
  or the partner that `sftpGateway` names, `endpoints` does not name the user. They are recorded
  once it is fixed. `libredi_connector_intake_refusals_total` counts them at each sweep, and the
  alert `LibrediIntakeRefused` fires.
- **A user SFTPGo refuses** (it does not exist, or does not let an API key act as it) is logged
  once, at the `warn` level with `SFTPGO_USER_REFUSED`, and tried again when its turn comes, one
  such user every 11 minutes ([why](#against-password-guessing-and-floods)). The users SFTPGo
  accepted are swept at every sweep meanwhile; those it was never asked about, such as all of them
  at the very first start, go before those it refused, and wait for 11 minutes after a refusal too.
  `libredi_sftp_gateway_unswept_users` counts the users the sweeper cannot look at, and the alert
  `LibrediSftpGatewayUsersNotSwept` fires after an hour.
- **A file of `in/.rejected/`** is taken again once a person moves it back to `in/` on the gateway's
  storage: `docker compose exec sftp-gateway mv /srv/sftpgo/<user>/in/.rejected/<file>
  /srv/sftpgo/<user>/in/<name>`. Connectors from before #648 set files aside there while the api refused
  their token: look for them after such a time.
- When the intake is unavailable, or asks to wait (429: the partner's quota), the sweep of that
  user stops at the file; after a 429, its files are not downloaded again before the time the
  intake gave (a minute when it gave none, a day at most).
- A long name is shortened in `in/.processed/` (its beginning and a hash), so that the move
  fits in 255 bytes. Names with control characters are not swept.

The sweeper reads and moves the users' files through SFTPGo's REST API, as each user, with an
API key of the user scope bound to no user:

1. Create the key with an SFTPGo admin token: `POST /api/v2/apikeys` with
   `{"name": "libredi-sweep", "scope": 2}`. The answer is the only time SFTPGo shows the key:
   write it to `config/secrets/sftpgo-api-key`, mode 600.
2. Give each user the sweeper looks at `"filters": {"allow_api_key_auth": true}`, and `list`,
   `download`, `rename` and `create_dirs` on `/in`, since the key acts as the user; and do not deny
   it the login method `password` (deny `password-over-SSH`), which SFTPGo applies to API keys
   too. Their names must have no dot: the key acts as a user through `<key>.<user>`.
3. Add the sweep to the connectors' `sftpGateway`, then `docker compose restart connectors`:

   ```json
   "sweep": {
     "url": "http://sftp-gateway:8080",
     "apiKey": { "file": "/etc/libredi/secrets/sftpgo-api-key" },
     "after": "10m",
     "users": ["erp"]
   }
   ```

The users are those of `endpoints` and `partners`, plus `users`. The key can act
as any user that allows it:
keep it with the connectors' secrets, and give the option only to the users of the gateway.

The hook talks to the api's intake through the `Intake` interface; `APIIntake`, its HTTP
implementation, follows the contract of `POST /messages/archived` (#273, #292). To load the rule
into SFTPGo, replace the placeholder password with the hook's, then create the three actions and
the rule through SFTPGo's REST API (`POST /api/v2/eventactions`, then
`POST /api/v2/eventrules`) with an SFTPGo admin token, from the private network.

Files for a partner or the ERP are meant to travel the other way: the `connectors` service
writing them into the user's `out/` folder through the shared storage, under a temporary name
renamed at the end, for the partner to download. **Not built yet**: the connectors do not mount the
gateway's storage and have no endpoint of that kind. Until then, files go out to a partner's own
server (an `sftp` or `ftp` endpoint that pushes), by mail or by webhook ([connectors](connectors.md)).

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
{ "/": ["list"],
  "/in": ["list", "upload", "overwrite", "create_dirs", "rename_files", "download"],
  "/out": ["list", "download"] }
```

No `create_symlinks`, `chmod`, `chown`, `chtimes` or `delete` unless a partner needs it. The
[sweeper](#files-left-in-in) acts as the partner's user through SFTPGo's API, which refuses it
(403) what the user may not do: it needs `download` in `in/` to read a file a failed hook call left
there, and `rename_files` to move it to `in/.processed/` or `in/.rejected/`. `rename_files`, not
`rename`: a partner renames files, not folders such as `in/.processed`. With `list` alone on `/`,
the user cannot create `in/` (SFTPGo checks `create_dirs` on the parent): make it when you create
the user, `docker compose exec sftp-gateway mkdir -p /srv/sftpgo/<user>/in`. Keys only: deny
`password-over-SSH` and `keyboard-interactive` (`filters.denied_login_methods`):
`keyboard-interactive` asks for the same password, so a user that denies only the first still logs
in with its password. Denying `password` would also refuse the sweeper's API key. Both were
checked on v2.7.6.

## Not decided yet

- Whether the SFTPGo web admin is exposed at all, or every user and folder is managed from
  the Libredi console through SFTPGo's REST API (preferred: one console, one set of roles).
- FTPS: off by default; enabled per deployment for partners who cannot use SFTP.
