# SFTP gateway (SFTPGo)

Partners and the ERP drop and pick up files over SFTP or FTPS on Libredi's own server. That
server is [SFTPGo](https://github.com/drakkan/sftpgo), run as an unmodified container
([ADR 3](adr/0003-reuse-before-build.md)): Libredi writes no SFTP server code. This page
records the design of the `sftp-gateway` service and the licence terms that come with it.

Status: the Compose service and its database exist, behind the `sftp` profile (below), and the
connectors serve its upload hook (#105, below). The configuration names below were checked
against SFTPGo v2.7.6, and the rules, the accounts and the sweeper are tested on v2.8.0 itself
(`scripts/test-sftp-intake.sh`).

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
- SFTPGo's own web admin and web client, off in `compose.yaml`, keep their built-in branding if you
  turn them on.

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
create role sftpgo login connection limit 19 password :'password';
alter role sftpgo set idle_in_transaction_session_timeout = '10min';
create database sftpgo owner sftpgo;
revoke all on database sftpgo from public;
SQL
```

`scripts/smoke-compose.sh` starts the profile, and checks the health of SFTPGo, its SSH
handshake on 127.0.0.1, its tables in the `sftpgo` database, and that nobody can claim its
administrator's account.

### The administrator

- **None exists until you create it**: SFTPGo's own default would use well-known credentials. The
  [install guide](install.md#first-partner-over-sftp) creates one with a random password of `.env`,
  through settings of `compose.override.yaml` that also publish the REST API on `127.0.0.1`, and
  takes both away when you are done. Users, folders and rules are managed through that API.
- **The web admin is off** (`SFTPGO_HTTPD__BINDINGS__0__ENABLE_WEB_ADMIN: "false"`), and so are the
  web client and the pages that document the API. While SFTPGo has no administrator, the web admin
  serves a setup page that makes an administrator, with every permission, of whoever posts it
  first; without the web admin there is no such page (404), before or after the administrator
  exists (#611). If you turn it on in `compose.override.yaml`, create the administrator first, as
  the install guide does, and set `SFTPGO_HTTPD__SETUP__INSTALLATION_CODE` to a random value, which
  the setup page then asks for.
- **A gateway that ran with an earlier version**, where the web admin was on, and was left without
  an administrator for a while: check that every administrator is yours.
  `scripts/check-go-live.sh` lists them, and so does:

  ```bash
  docker compose exec postgres psql -U libredi -d sftpgo -c 'select username, status, email from admins'
  ```

  An administrator you do not know had every right on the gateway: its users, their files and its
  event rules. Stop the gateway and treat it as [a leak](security-operations.md#when-something-leaks):
  its users, rules and host keys are to be checked one by one, or restored from a backup taken
  before.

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
    the `error` level with the user, and the file waits in `in/.waiting/`. Once the user is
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
  logins back on, for users that have a password; give it a long one, and its addresses. Set that
  password in SFTPGo's admin, as the script makes users of keys only: on a user that has a password
  and no key, `scripts/sftp-gateway.sh user` then keeps the password login, until it is given a key.
- **The defender bans an address whose logins fail.** A refused key of a known user scores 1, an
  unknown user name 3, a connection refused for the rate or the connections of an address 1; an
  address that reaches 10 within 10 minutes (10 refused keys, 4 unknown names, 10 refused
  connections) is refused for 30 minutes, longer each time it comes back. Refused connections
  count toward a ban too: an address that keeps going over its caps is banned, one burst over them
  is not. Partners with fixed addresses can go on SFTPGo's safe list, which the defender never
  scores or bans: an entry of the IP list type `defender` in mode `allow`, added with the REST API
  (`POST /api/v2/iplists/2`, `ipornet` and `mode: 1`). `LIBREDI_SFTP_BAN_SCORE` and `LIBREDI_SFTP_BAN_MINUTES`
  change them (a score of 3 or less stops SFTPGo from starting: it must be over that of an unknown
  name). A client offers every key of its SSH agent: tell partners to name theirs
  (`IdentitiesOnly=yes` and `-i`), or a partner with many keys bans itself.
- **The connectors count as an address too.** The [sweeper](#files-left-in-in) calls SFTPGo's REST
  API. With [an account of its own](#the-sweepers-account), which always exists, no partner's user
  can get it banned. Without one, it acts as each user, and a call as a user SFTPGo does not have
  (a partner being onboarded, one removed from SFTPGo first) is two events of 3 points: two such
  calls within 10 minutes ban the connectors, for every user, and each call made while they are
  banned adds 15 minutes to the ban (#646, seen on v2.8.0). So it then tries one refused user at a
  time, 11 minutes apart, which needs `LIBREDI_SFTP_BAN_SCORE` above 6, and keeps how SFTPGo takes
  each user in the database (`connectors.file_failures`), for the restarts of the connectors. In both
  cases it makes no call for 11 minutes when its key or its account
  is refused, and stays away for an hour, then two, and so on up to a day, once it is banned.
  `docker compose restart sftp-gateway connectors` lifts a ban.
- **Connections are capped**: 20 at once per address (`LIBREDI_SFTP_CONNECTIONS_PER_ADDRESS`), 200
  in all (`LIBREDI_SFTP_CONNECTIONS`), the calls of its REST API included: a gateway that is full
  refuses the sweeper too, which then tries again at its next sweep. A replica of the connectors
  makes at most 12 calls at once, 4 of the sweeper and 8 of the deliveries into `out/`: keep the
  cap per address above that, or they would be banned. They share the cap in all with the partners:
  while the partners fill it, files for them wait, and go once one leaves. 200 connections took
  some 310 MiB of the 512 the gateway may have: give it more memory with more connections (the
  go-live check compares the cap with the sessions of the users). An address opens at most 10 SFTP
  connections a second (bursts of 20). A session idle for 5 minutes is closed by a check that runs
  every 3 minutes, so within 5 to 8 minutes. A connection that never logs in stays for up to 2
  minutes (SFTPGo's fixed handshake timeout, not configurable) and counts toward the total cap
  meanwhile. The total cap keeps the gateway within its memory, at a price: addresses that hold
  many idle or unauthenticated connections can fill it for that time, and a wide attack can keep it
  full. A front with its own limits (below) is the answer to a wide attack. A cap set to 0 is no
  limit.
- **Each user to its addresses**, when the partner has fixed ones, and keys only.
  `scripts/sftp-gateway.sh user` ([install](install.md#first-partner-over-sftp)) gives a user these
  filters:

  ```json
  "filters": {
    "denied_login_methods": ["password", "password-over-SSH", "keyboard-interactive"],
    "allow_api_key_auth": false,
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

In Compose the gateway has two networks ([networks](operations.md#networks)):

- `edge-sftp`, for its published port: Docker publishes none on an internal network. The gateway
  is alone on it, and it does not masquerade the gateway's address: partners get their answers, but
  a connection that SFTPGo opens to the Internet gets none. SFTPGo has no reason to open one,
  except for features Libredi leaves off (HTTP actions to outside hosts, cloud storage backends,
  plugins).
- `sftp`, internal, with its database (PostgreSQL) and the connectors (the upload hook, and the
  sweeper that calls SFTPGo's REST API). It reaches neither the api, nor the MCP server, nor the
  proxies.

It resolves no outside name either (`dns: 127.0.0.1`). What stays open from `edge-sftp`: packets
that need no answer leave the machine with a private source address, which the router of a cloud
network drops, and the services that the machine itself listens with on all its addresses (its SSH
port, say) answer. Where that matters, behind a router that rewrites any source address, or with a
storage backend outside the machine, which needs a way out, put an egress firewall on the host
(Docker's `DOCKER-USER` chain), or a TCP proxy (or the load balancer) in front of the gateway, with
the gateway itself on internal networks only.

## From an upload to a Libredi message

The acceptance rule is "an upload produces one message, even with retries". The archive
comes first ([architecture](architecture.md), "Archive first"):

1. A partner uploads `in/orders.edi`. SFTPGo writes it atomically (`upload_mode` 1, set in
   `compose.yaml`: under a hidden temporary name, renamed once complete, removed if the upload
   fails) and fires an `upload` event.
2. The event rule `libredi-upload-to-intake` (`infra/sftpgo/upload-rule.json`), restricted
   to `/in/*` without the temporary names of clients, runs an **HTTP action**: a multipart `POST` to
   the connectors service, `http://connectors:8080/hooks/sftpgo/upload`, on the private network, with
   the user name, the virtual path, the time of the event and the file. It authenticates with HTTP basic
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
5. On any other answer, and when nothing answers, the rule moves the file to `in/.waiting/`, under
   the time of the event and its name (its *failure actions*). So the next file of the same name
   replaces nothing, and the partner goes on uploading while the connectors are down (#661). The
   sweeper of the connectors sends the file again ([below](#files-left-in-in)) with the key of the
   call that failed, which it makes from that name: an upload produces one message, even with
   retries, and even when the hook had recorded it and its answer was lost.
6. **The same file uploaded again**, under the same name, is another upload (#579): the api records
   it as a `duplicate` of the first message, visible in the console with its own time, and nothing
   runs. To run a file again, [replay](operations.md#a-failed-message-and-replay) its message.
7. A file over what its partner may send (#398) is refused: over its size, for good (the
   hook answers 422); over a rate or a daily quota, until it frees (503, the file is sent again
   later). See [what a partner may send](operations.md#what-a-partner-may-send). SFTPGo can also
   stop a large upload before it ends: the `max_upload_file_size` filter of the user.

The hook writes the uploaded file to the archive as it reads it, never holding it whole. A file
over 50 MiB is refused (413) as soon as it passes the limit, and the archive keeps nothing of it.

**Many uploads at once.** The hook handles 8 uploads at once; the others wait for a slot, for 30
seconds at most, and the partners take turns: one that sends thousands of files does not make the
one order of another wait behind them. At most 64 uploads of a user wait so, and 512 in all. One
more is answered 503 at once, and its file waits in `in/.waiting/` for the sweeper: it is not lost,
and the memory of the connectors does not grow with the number of files.
`libredi_sftp_gateway_uploads_total` counts the calls by `outcome`, and the connectors' log says why
one did not record its file, once a minute for each outcome:

| `outcome` | The file |
| --- | --- |
| `recorded` | Has its message |
| `refused` | Is refused for good: over what its partner may send, or over 50 MiB |
| `unnamed` | Waits, and nothing takes it: `sftpGateway.endpoints` of `connectors.json` does not name the user. Name it there, and restart the connectors: the sweeper then sends its files |
| `failed` | Waits: the archive or the api did not take it |
| `crowded` | Waits: too many uploads came at once |
| `denied` | Waits: the rules of the gateway have another password than the connectors (`scripts/sftp-gateway.sh rules`) |
| `invalid` | Waits: the call was cut short, or is not one of the rules |
| `skipped` | Stays: a temporary name, which only the rules of an earlier version send |

The hook may take up to 75 seconds to read the upload and answer, more than the 60 seconds
SFTPGo waits: a slow api makes SFTPGo count a failure, and the sweeper finds the file, rather
than the connectors losing an answer SFTPGo was still waiting for.

### Temporary names and renames

Many clients upload under a temporary name and rename the file once it is complete: WinSCP
writes `orders.edi.filepart`, others `.part`, `.tmp`, or a hidden name. The hook records only a
file directly in `in/` whose name is not temporary (`Recordable` in `sftpgateway/names.go`:
neither a leading `.` nor `.tmp`, `.part` or `.filepart` at the end, in any case). For the
others it answers 422 before it archives anything.

The rule on uploads leaves the same names out, with patterns marked `inverse_match`: SFTPGo fires
it for a path that matches none of those and one of the others (v2.8.0). So a file under a
temporary name makes no call, and no failure action moves it away from under its client's rename.
A test compares the patterns with `Recordable`.

The second rule, `libredi-rename-to-intake`, fires on a `rename` and posts the file under its new
name (`{{.VirtualTargetPath}}`), then moves it to `in/.processed/`, or to `in/.waiting/`, as the
upload rule does. SFTPGo matches a rename on its source, so the rule takes every rename whose source
is in `in/` or in the home folder, and the hook leaves out what is not a file of `in/`. It fires for
the protocols of clients only (SFTP, SCP, FTP, WebDAV): a move made through SFTPGo's API, as the
sweeper's, is not a client's rename. The moves of the rules themselves fire no event. The partner's
user needs the `rename_files` permission in `in/` ([install](install.md)).

The sweeper does not record a file under a temporary name: a client that gave up before its rename
may not have sent the whole of it. It leaves the file for 30 minutes from when it first saw it,
then sets it aside in `in/.rejected/` (#928): nobody may replace a file of `in/`, so the client's
next upload under the same temporary name is refused while the first one is there. The line of the
connectors' log (`its client never renamed it`) names the user, and the file at the debug level
only; the alert `LibrediFilesSetAside` fires. Ask whether the whole file came since. A real name
that Libredi takes for a temporary one (`report.part`) ends there too: ask the partner for another
name. A folder that a client made in `in/`, where nothing looks for files, is logged once, at the
`warn` level, and a person must look.

A client that resumes a broken upload starts again: with atomic uploads, what a broken upload wrote
is removed, whatever its name.

### Files left in in

SFTPGo calls the hook once per upload. When the call fails (the api or the connectors restarting,
PostgreSQL unavailable, an api slower than SFTPGo's timeout), the file waits in `in/.waiting/`, while
the partner believes it delivered. The **sweeper** of the connectors (`sftpGateway.sweep`, under a
lease so that one replica sweeps) lists that folder for each user every `interval` (a minute by
default), and sends each file through the steps of the hook, the oldest first: the archive, then the
intake. The file is then moved to `in/.processed/`, as the rule would have moved it. An empty file,
one over what its partner may send, or one over 50 MiB, goes to `in/.rejected/` for a person to look
at. `libredi_sftp_gateway_swept_total` counts what the sweeper did by `outcome`: `recorded`,
`rejected`, or `failed` (left for the next sweep).

A file can also stay in `in/` itself: with the rules of an earlier version, which move nothing when
the call fails, or when SFTPGo stopped between the end of the upload and the call. The sweeper takes
it once it is older than `after` (10 minutes by default, at least 10 seconds: under 2 minutes, a slow
call of the hook can pass for a failed one, and give a duplicate), and logs it at the `error` level.
The time of SFTPGo's event is not known then, so the sweeper asks the api first whether it has a
message of the same user, path and content received since the file was written, in the last 3 days.

The sweeper relies on atomic uploads: with SFTPGo's default `upload_mode` 0, an upload that stalls
or breaks stays in `in/` cut short, and would be recorded as it is.

- **After an outage**, the files of every partner wait at once. A sweep takes the oldest files of each
  user, 20 at a time, the users in turns and, with the sweeper's account, 4 of them at once: the api
  gets 4 calls at once at most from the sweeper, whatever waits, and a partner with thousands of files
  does not hold back the others. The files of one user go one after the other, in the order they came;
  one that fails by itself is passed by the others. A sweep holds 50,000 files at most, shared between
  the users; when more are left, it goes on at once with the users that have them.
- **How long it takes** is set by limits, so that what waits does not hold back what comes:

  | Limit | Default | What it gives |
  | --- | --- | --- |
  | `LIBREDI_PARTNER_FILES_PER_MINUTE`, of each partner | 120 | 10,000 files of one partner take about an hour and a half, its new ones among them |
  | `LIBREDI_PARTNER_FILES_PER_DAY`, of each partner | 20,000 | The rest waits for the next day (UTC) |
  | `requestsPerMinute` of `sweep`, of the sweeper | 600 | 10,000 files of 200 partners take about 20 minutes |
  | `LIBREDI_API_REQUESTS_PER_MINUTE_PER_TOKEN`, of the connectors' token | 1,200 | What the sweeper leaves, 600, is for the files that come over SFTP and the servers that are polled |

  To go faster after an outage, raise the first and the second for a partner with many files, or
  `requestsPerMinute` and the last one together; then put them back. All are set at the start of the
  api, or of the connectors.
- **When the intake, the archive or SFTPGo itself fails**, the sweep stops after the files of three
  users in a row, and starts again at the next interval: it does not wait for a timeout on behalf of
  every partner. The users it failed for go last the next time.
- `libredi_sftp_gateway_waiting_files` is how many files of the users it looks at still wait after
  the last sweep, whatever the reason, and `libredi_sftp_gateway_oldest_waiting_seconds` the age of
  the oldest: over a few minutes, orders that partners believe delivered are not. Both are 0 until a
  first listing, and say nothing of the users that `libredi_sftp_gateway_unswept_users` counts. A user
  that neither `endpoints`, `partners` nor `users` names is not looked at: `scripts/check-go-live.sh`
  reports it.
- What a sweep reads does not grow with the files already taken: it never lists `in/.processed/`.
- A file whose download is not the size listed is still being written, and is left.
- A file recorded (or refused for good) that cannot be moved out of `in/` after three sweeps is
  left alone until the connectors restart, with a last `error` line: a person must look. Any
  other failure (the intake, the archive or SFTPGo unavailable) leaves the file for the next
  sweep, however many times (#510): after an outage of the api, the files are recorded.
- When the api refuses the connectors rather than the file (#648), the files stay and the
  sweep of that user stops: their token expired or was revoked, the api does not have the endpoint
  or the partner that `sftpGateway` names, `endpoints` does not name the user. They are recorded
  once it is fixed. `libredi_connector_intake_refusals_total` counts them at each sweep, and the
  alert `LibrediIntakeRefused` fires.
- **A user the sweeper cannot look at** is logged once, at the `warn` level. With the sweeper's
  account, it is a user without an `in/` where the account looks (`SFTPGO_NO_IN_FOLDER`), swept as
  soon as the folder is there. Without the account, it is a user SFTPGo refuses, because it does not
  exist or does not let an API key act as it (`SFTPGO_USER_REFUSED`), tried again when its turn
  comes, one such user every 11 minutes ([why](#against-password-guessing-and-floods)); the users
  SFTPGo was never asked about wait for 11 minutes after a refusal too.
  `libredi_sftp_gateway_unswept_users` counts these users, all of them when SFTPGo refuses the key or
  the account, or has banned the connectors, and the alert `LibrediSftpGatewayUsersNotSwept` fires
  after an hour.
- **A file of `in/.rejected/`** is taken again once a person moves it back to `in/` on the gateway's
  storage: `docker compose exec sftp-gateway mv /srv/sftpgo/<user>/in/.rejected/<file>
  /srv/sftpgo/<user>/in/<name>`. Connectors from before #648 set files aside there while the api refused
  their token: look for them after such a time.
- When the intake is unavailable, or asks to wait (429: the partner's quota), the sweep of that
  user stops at the file, and goes on with the other users. After a 429, that user's files are not
  downloaded again before the time the intake gave (a minute when it gave none, a day at most).
- A long name is shortened in `in/.processed/` (its beginning and a hash), so that the move
  fits in 255 bytes. A file whose name the sweeper cannot send (a line break, a backslash, text that
  is not UTF-8) is logged once at the `error` level with `SFTPGO_FILE_NAME`: a person must rename it.

### The sweeper's account

The sweeper reads and moves the files through SFTPGo's REST API, as a user of its own,
`libredi-sweeper`, which `scripts/sftp-gateway.sh sweeper` makes with its API key
(`config/secrets/sftpgo-api-key`). Its home folder is the one that holds the home folders of the
users (`/srv/sftpgo`), so it reaches `<user>/in` and `<user>/out` of each, and its permissions are
for those folders only. In `in/`: list, download, rename a file, create a folder (`.processed`,
`.rejected`); it puts and deletes nothing there, and takes no link for a file. In `out/`, where it
[delivers](#files-for-a-partner-the-out-folder): list, download, upload, rename and delete a file
(the connectors delete their own temporary ones, when a delivery is cut short); it may not
overwrite. It logs in with its key only, over the REST API only. Whoever has the key can read every
partner's `in/` and `out/`, move a file from one to another, and put or delete a file in any
`out/`: keep it with the connectors' secrets. `scripts/sftp-gateway.sh sweeper --new-key` replaces
it, and deletes the others. It is named in the connectors' `sftpGateway`:

```json
"sweep": {
  "url": "http://sftp-gateway:8080",
  "apiKey": { "file": "/etc/libredi/secrets/sftpgo-api-key" },
  "account": "libredi-sweeper",
  "users": ["erp"]
}
```

The users it looks at are those of `endpoints` and `partners`, plus `users`. Each has its home folder
under its own name in the account's, `/srv/sftpgo/<user>`, as `scripts/sftp-gateway.sh user` makes
it (with SFTPGo's S3 backend, the same with key prefixes).

**Why an account.** The sweeper used to act as each partner's user, with a key bound to none. SFTPGo
then applied to it what limits the partner (#660): `allowed_ip`, which does not hold the connectors'
address; `max_sessions`, taken by the partner's own sessions; a login method `password` that is
denied; the permissions of the partner, which needed `download` and `create_dirs` in `in/` for the
sweeper alone. Each refusal counted against the connectors with the defender. Two other ways were
left aside: mounting the gateway's storage into the connectors, which gives them every file of every
partner, with no permission in between, and does not work with an S3 backend; and putting the
connectors on the defender's safe list, which needs their address, and lifts none of the limits
above.

Without `account`, the sweeper still acts as each user, as in 1.0.0-rc.1, and the connectors warn of
it when they start. The key is then bound to no user, and can act as any user that allows it. Each
user needs `"filters": {"allow_api_key_auth": true}`, the connectors' address among its `allowed_ip`,
a session to spare, `list`, `download`, `rename_files` and `create_dirs` on `/in`, the login method
`password` not denied, and a name without a dot.

The hook talks to the api's intake through the `Intake` interface; `APIIntake`, its HTTP
implementation, follows the contract of `POST /messages/archived` (#273, #292).
`scripts/sftp-gateway.sh rules` loads the rules into SFTPGo, or updates them, with the hook's
password, through the REST API. **SFTPGo keeps them in its own database, which an upgrade of
Libredi does not change**: run it again after an upgrade that changes them
([upgrades](upgrades.md#the-sftp-gateway-of-an-earlier-version)). `scripts/check-go-live.sh` says
when they are not those of the version.

### Files for a partner: the `out` folder

A file for a partner, or for the ERP, goes the other way: the connectors put it into the `out/`
folder of its user, where the user takes it over SFTP, and deletes it. **The api endpoint of a user
is its account on the gateway, both ways**: a flow whose destination is the endpoint that
`sftpGateway.endpoints` gives the user delivers there. Nothing else is to set, but the
[account](#the-sweepers-account) of the connectors on the gateway (`sweep.account`), which writes in
these folders. Without it, the endpoint is no destination, and a delivery to it fails with
`UNKNOWN_ENDPOINT`, as before.

- **A file that has its name is whole**: it is written under a temporary name (`.<name>.….part`), then
  renamed. A client that takes everything it lists must leave out the names that begin with a dot.
- **No file is replaced.** A delivery tried again, after an answer that was lost, finds the same file
  and sends nothing, as long as the user has not taken it: it then gets it twice, as from any server.
  Another file under the same name, which the user has not taken yet, fails
  the delivery with `CONFLICT`: give each file a name of its own in the flow (the number of its
  interchange, as the reference flows do).
- **`delivered` means that the file is in the folder**, as it means for a partner's own server, not
  that the partner took it: the acknowledgement that the flow waits for says that.
- **A partner that stopped coming**: every hour, one replica counts the files of each `out/`.
  `libredi_sftp_gateway_untaken_files` and `libredi_sftp_gateway_oldest_untaken_seconds` give them
  by endpoint and environment, and a file that waits for 3 days is a line of the connectors' log,
  once a day for each user. A user that does not delete what it takes looks the same.
- **A user that takes its files without deleting them** sees them again each time, and fills the disk:
  `scripts/sftp-gateway.sh rules --keep-out 90` deletes, every night, those written more than 90 days
  ago, **taken or not**: give more days than a partner may stay away, and no more than the archive
  keeps its files ([retention](operations.md#retention)), whose copies they are. Nothing deletes them
  without it, and the go-live check says so.
- **The connectors killed in the middle of a delivery** can leave a temporary name in the folder,
  and the file comes again under its own. `--keep-out` deletes what is left so.
- **Two users with one endpoint** have no destination: the connectors say so when they start, since
  they cannot tell whose folder it is. Give each its own (#546). An endpoint of `endpoints` in
  `connectors.json` that has the same name and environment is the destination, as before.
- **When the gateway does not take it**, the file waits, as for a partner's own server that is down
  (`deliver.retryFor`, 24 hours by default), and the message does not fail meanwhile: the gateway
  is stopped, full, refuses the connectors, or has no folder for the user yet. The connectors' log
  says so at each try (`job will be tried again`), and `LibrediDeliveriesFailing` fires after three
  hours. `SFTPGO_OUT_FOLDER` there is a user without an `out/` (`scripts/sftp-gateway.sh user
  <name>` makes it), or an account made by an earlier version, which may not write there
  (`scripts/sftp-gateway.sh sweeper`; the go-live check says so too). Once SFTPGo refuses the key
  or the account, or has banned the connectors, no delivery calls it for as long as the
  [sweeper](#against-password-guessing-and-floods) waits, then one asks for all: a backlog gets
  nobody banned.

### The gateway's disk

The gateway keeps a copy of every file it took in `in/.processed/`, on the disk that PostgreSQL and
the archive may share. They are copies: the archive holds each file, for as long as its message is
kept. `scripts/sftp-gateway.sh rules --keep-processed 30` adds a rule that deletes, every night at 3
(UTC), those uploaded more than 30 days ago (SFTPGo's own retention check); `--keep-processed 0`
removes the rule. Nothing is deleted without it. The rule touches neither `in/.waiting/`, whose files
are not recorded yet, nor `in/.rejected/`, which a person looks at, and empties by hand. `--keep-out`
does the same, at 2, for the files of [`out/`](#files-for-a-partner-the-out-folder). Both then count
again what each user holds: SFTPGo takes off what the user deletes in `out/`, which it never added when
the connectors put it there.

`scripts/check-go-live.sh` has a note when this rule is missing, or the quota of a user (below): a
partner whose tool loops, or a stolen key, can then fill the disk of the whole machine.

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
  "/in": ["list", "upload", "rename_files"],
  "/in/*": ["list"],
  "/out": ["list", "download", "delete_files"] }
```

- **No `overwrite` in `in/`** (#661): a second file of the name of one that is still there is refused,
  by an upload or by a rename, and the client reports it, rather than replacing a file that nobody
  took yet. A file is there for the time of the hook's call only, so a partner that always uses one
  name is not stopped.
- **No `create_dirs`**: nothing looks for files in a folder of `in/`. With `list` alone on `/`, the
  user cannot make `in/` either, so its folders are made with the user.
- **`/in/*` to read only**: the folders of the rules (`.processed`, `.waiting`, `.rejected`).
- `rename_files`, not `rename`: a partner renames files, not folders. No `download` in `in/`, which
  the sweeper needed when it acted as the partner. No `create_symlinks`, `chmod`, `chown`, `chtimes`
  or `delete` unless a partner needs it.
- **`delete_files` in `out/` only**: a partner deletes the files it took, so that it does not take them
  again. It may not write there.
- **Keys only**: `filters.denied_login_methods` denies `password`, `password-over-SSH` and
  `keyboard-interactive`, which asks for the same password.

- **A limit to what it leaves on the disk** (#672). No file over 50 MiB, which the connectors do
  not take (`filters.max_upload_file_size`): SFTPGo cuts the upload as it passes the limit, and
  removes what came. With `--quota <GB>`, everything in its home folder holds in that size, and in
  700,000 files, `in/.processed/`, `in/.rejected/` and the files that wait for it in `out/`
  included; over it, its uploads are refused until something goes (the deliveries to it are not),
  so a quota needs the rule that empties `in/.processed/` ([the gateway's
  disk](#the-gateways-disk)). Both look alike to the partner, whose client reports a failure
  ("denying write due to space limit"); the gateway's log says which, and Libredi, which got no
  file, says nothing. After removing files of a user on the disk by hand, run
  `scripts/sftp-gateway.sh user <name>` again: SFTPGo counts what is left.

`scripts/sftp-gateway.sh user <name> --key <file>` creates a user so, with its folders, and gives a
user that exists these permissions and filters. `scripts/test-sftp-intake.sh` checks on SFTPGo what
such a user, and the sweeper's account, may not do.

A client that looks for its file after the upload, as Paramiko's `put` does to compare its size
(`confirm=True`), may not find it: the file is taken within a fraction of a second. Have the partner
turn that check off, or upload under a temporary name, then rename.

## Not decided yet

- How the Libredi console manages users and folders through SFTPGo's REST API (one console, one set
  of roles); SFTPGo's web admin stays [off](#the-administrator).
- FTPS: off by default; enabled per deployment for partners who cannot use SFTP.
