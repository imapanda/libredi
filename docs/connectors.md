# Connectors service

`services/connectors` moves files between Libredi and the outside: partners' SFTP and FTP
servers, ERP drop folders, mailboxes, webhooks. It brings files **in** to the api's message
intake, and sends files **out** when a `transport.deliver` job asks for it.

Without configuration it only serves `/healthz`. Point `CONNECTORS_CONFIG` at a JSON file
to make it work; [`connectors.example.json`](../services/connectors/connectors.example.json)
shows every kind of endpoint, and a test keeps it valid.

## Configuration

The file is read and checked when the service starts: an unknown key, a missing section,
an endpoint without host key verification or an unreadable secret stops the start-up with
exit code 2 and every problem listed, instead of failing hours later. Secrets are never in
the file: each is `{"env": "NAME"}`, `{"file": "/run/secrets/name"}` or, for an endpoint
only, `{"stored": "password"}` ([stored secrets](#stored-secrets)).

| Key | Meaning |
| --- | --- |
| `replicaId` | Name of this replica in leases; the host name when absent, which is right in almost every deployment. Each replica needs its own: a value copied to every replica would let two of them hold the same lease and take the same file |
| `database` | PostgreSQL with pgmq: leases shared by the replicas, and the `transport.deliver` queue. Without it, leases hold in one process only: run a single replica |
| `archiveDir` | The shared archive volume, with the layout of `@libredi/archive` |
| `intake` | `url`, `token` (an operator API token, for every environment the endpoints serve) and `environment` of the api, whose `POST /messages/archived` records received files; `environment` is also the one of the endpoints that name none ([environments](#environments)). Required when an endpoint polls |
| `certificateCheck` | `interval` (12 h by default) or `off`, and the `environment` (`test` or `production`) and `consoleUrl` every alert names: the checks of certificates and host keys, below |
| `sftpGateway` | The hook SFTPGo's upload action calls, served at `/hooks/sftpgo/upload`: `username` and `password` (a secret reference) of the action's HTTP basic credentials, and `endpoints`, the api endpoint each SFTPGo user's uploads are recorded through (one per partner and one for the ERP, #546: once it names a user, the others are refused; without it, every user goes through `sftp-gateway`); `partners`, the partner id of each SFTPGo user; `environments`, the environment of each SFTPGo user's uploads (`intake.environment` for the others); `sweep`, the sweeper that sends again the files whose hook call failed, with the `account` it acts as on the gateway ([files left in in](sftp-gateway.md#files-left-in-in)). Needs `intake` ([SFTP gateway](sftp-gateway.md)) |
| `deliver` | Takes `transport.deliver` jobs from `queue` (`connectors_deliver` by default) with `concurrency` workers, at most `perEndpoint` (2) of them for one endpoint; `retryFor` (24 hours by default, 7 days at most) is how long a delivery to a server that is down is tried again; `foreignWait` (30 minutes by default) is how long a job of an environment no destination here serves is given back once the deployment that serves it is gone ([environments](#environments)). Needs `database`. The queues (`connectors_deliver`, its `_dlq`, and `worker_events` for the results) are created by the database migrations; the service checks they exist at start-up and stops with their names if not |
| `connectionTest` | `allowedDirs`: the folders the connection test may read files from (secrets, CA bundles, known hosts) and test as drop folders, `/run/secrets` only when absent; `allowedEnvPrefixes`: prefixes of the environment variables no endpoint uses that it may read, for endpoints not configured yet. The variables and files an endpoint uses are read only for a test of that endpoint, by its `id`, at its own destination ([testing an endpoint](#testing-an-endpoint)) |
| `egress` | `allow`: the internal destinations endpoints may reach, as CIDRs, addresses or host names ([outbound destinations](#outbound-destinations)) |
| `shadow` | `true` when this configuration runs in [shadow mode](#shadow-mode) only: the service then starts only with `LIBREDI_SHADOW_DIR`, and never with it otherwise |
| `endpoints` | The endpoints, below |

## In Compose

In [`compose.yaml`](../compose.yaml) the connectors read `connectors/connectors.json` of the
configuration folder (`LIBREDI_CONFIG_PATH`, `./config` by default), mounted read-only, and its
`secrets/` folder is their `/etc/libredi/secrets`. They share the archive folder with the api and the
worker, connect to PostgreSQL as `libredi_connectors_login` (`LIBREDI_DATABASE_URL`, set by
Compose), and run as the owner of the folders, `LIBREDI_UID` ([install](install.md#configuration-and-data)).

`scripts/init-env.sh` starts the folder with
[`connectors.compose.json`](../services/connectors/connectors.compose.json): the database, the
archive and the `transport.deliver` consumer, and no endpoint, so the service starts before you
have any. To add the first endpoint that polls, which needs the api's intake:

1. Create an API token with the role `operator` for the environment the endpoints serve
   (`POST /api/tokens`, or the console), and write it to `config/secrets/intake-token`, mode 600.
2. Add the intake and the endpoint to `config/connectors/connectors.json`, with every secret by
   file under `/etc/libredi/secrets`:

   ```json
   "intake": {
     "url": "http://api:8080",
     "token": { "file": "/etc/libredi/secrets/intake-token" },
     "environment": "test"
   },
   ```

3. `docker compose restart connectors`, then `docker compose logs connectors`: a configuration
   error stops the start with every problem listed.

The secrets folder holds only what the endpoints need, and the connectors know no database
password but their own login's: the owner's stays with the `migrate` service.

The secrets are not under `/run/secrets` on purpose: a [connection test](#testing-an-endpoint)
reads the files its request names under `connectionTest.allowedDirs` (`/run/secrets` by default)
and sends them to the host its request names, so a folder it may read is a folder whose secrets
anyone allowed to run tests can send to a server of theirs. In Compose a test therefore cannot use
the secrets of the configured endpoints by file. To test a new endpoint before configuring it, put
its secret in a folder of its own, mount it, and list that folder in `allowedDirs`.

## Endpoints

Each endpoint has a `name` (the one jobs use), a `kind`, the section of that kind, an
`environment` (`test` or `production`; `intake.environment` when absent), optionally a
`partner` id passed to the intake, and its `id` in the api (the number the console shows;
digits, no leading zero), which an endpoint with a stored secret needs.

| Kind | Brings files in with `poll` | Sends files out |
| --- | --- | --- |
| `sftp`, `ftp` | `poll`: `interval`, `dir`, `pattern`, `moveTo`, `quarantineDir`, `maxFailures` | with `push`: `dir` |
| `folder` | `poll`: `interval`, `maxFailures` (the folder's own `pattern`, pickup mode, done and error folders) | when it has no `poll` |
| `imap` | `poll`: `interval` (allowed senders, mailboxes) | no |
| `smtp` | no | to `to`, with `subject`, as an attachment or as the body (`body`, below) |
| `webhook` | no (inbound webhooks go through the api) | signed POST |

Durations are strings such as `"30s"` or `"2m"`, the `timeout` of a transport section too (an
integer is still read as nanoseconds, as earlier versions wrote it).

An endpoint that polls takes no file over its `maxFileBytes` (50 MiB by default, the default of
the api's intake). A larger file is left at its source, never downloaded, and reported once at
the `error` level and in `libredi_connector_files_too_large_total`, until it changes. Whatever
the limit, a download is stored only at the size the server listed: a server that sends more
is cut there, and the file is reported once until it changes; a download that ends short is
tried again at the next poll. Neither leaves anything in the archive. The archive itself takes
no file over the largest `maxFileBytes` of the configuration.

A mailbox reads a message at most `maxMessageSize` bytes, whatever size the server gives:
a message over it is reported once and goes to the error mailbox. The connectors close the
connection rather than read the rest, and move the message through a new one, in the same
poll. A message within the limit is not held either, but for the small ones (1 MiB): its header is
read first, which tells whether its sender is allowed and checked; then the message is read to its
end, to know that it parses and that its files can be taken; then its files go to the archive as
they come. A message over 1 MiB is therefore asked for twice. Keep `maxMessageSize` under 50 MiB
unless you give the connectors more memory: a server that answers in an unusual way makes them hold
a message. An attachment over the endpoint's `maxFileBytes` sends the message to the error mailbox,
reported once. The headers of a message and of all its parts may take 256 KiB and 5,000 lines
together: over it, the message goes to the error mailbox (`MAIL_HEADERS_TOO_LONG` in the logs).

What a server answers is limited too, apart from the content of files, because it is held in
memory:

- 1 MiB for the reply to a command or a greeting;
- 4 MiB and 50,000 entries for the listing of a folder, which is about 25,000 files over SFTP. Of a
  longer one, the first files are taken, and the others as the folder goes down, a minute later for
  each listing; the log says so once. Files that are never taken, because they have other names than
  the `pattern` or were set aside, stay in front: new files may be behind them for ever. No poll of
  such a folder counts as clean (alert `LibrediEndpointFilesFailing` after 3 hours), it fails when
  none of the first files is one to take, and the folder needs sorting out at its source.

The logs, and the connection test for any folder over the limit, say `ANSWER_TOO_LONG`. A mail
whose parts are nested more than 20 deep goes to the error mailbox (`MAIL_NESTED_TOO_DEEP` in the
logs).

Deliveries stream the archived file too: to a drop folder, and to a webhook, which reads it
once to sign it and once more to send it. `deliver.concurrency` is at most 16. A delivery to a
drop folder that finds a file under its name compares the sizes, then the SHA-256: the same
file counts as delivered; another one, or something that is not a regular file, fails for a
person to look at.

## Stored secrets

An admin can enter an endpoint's password, private key or webhook secret in the console: the
api seals it to the public sealing key and keeps it in the database (`api.endpoint_secrets`),
and the connectors, which alone hold the private keys, are the only service that can open it
([format](../contracts/secrets/README.md)). In the
configuration, the endpoint names it with `{"stored": "<field>"}` where it would put `env` or
`file`, and gives its `id`:

```json
{
  "id": "12",
  "name": "acme-sftp",
  "kind": "sftp",
  "sftp": { "host": "sftp.acme.example", "user": "libredi", "password": { "stored": "password" },
            "hostKeyFingerprint": "SHA256:... (ED25519)" },
  "push": { "dir": "/in" }
}
```

- The field (`password`, `privateKey`, `secret`) is the one the console stored, and the
  secret is the one sealed for this endpoint id in its environment: a value copied to another
  endpoint, field or environment does not open. The endpoint of the api behind the `id` must
  serve the environment of the endpoint that names it (#578): a test endpoint copied from a
  production one, `id` included, stops the start-up, naming the endpoint, the id and both
  environments (`OTHER_ENVIRONMENT`), rather than send production's credential to the test host.
  Any stored field of the endpoint may fill any of its secret settings: what binds a secret is
  its endpoint, and so its destination.
- Only endpoints may have one. `database`, `intake.token` and `sftpGateway.password` stay `env` or
  `file`: they are what opens the stored ones. The configuration also needs `database`, and
  the service `LIBREDI_SEAL_PRIVATE_KEYS` (`id:base64key` pairs of X25519 private keys, the first
  one current), whose current public key the api has in `LIBREDI_SEAL_PUBLIC_KEY`
  (`connectors seal-public-key` prints that line). Given that variable too, the service stops at
  start-up when it is not the public key of its current private key.
- The secrets are read once, at start-up, like the others: a missing keyring, a field never
  stored, a value that does not open (`UNKNOWN_KEY`, `TAMPERED`, `MALFORMED`) stops the
  start-up with exit code 2, naming the endpoint, the field and the code, never the value.
  After a change in the console, restart the service.
- The connectors' database role reads one value at a time, through functions of its own
  (migration `endpoint_secrets`), and cannot read the table.

**Rotating the sealing keys**: put a new private key first in `LIBREDI_SEAL_PRIVATE_KEYS`,
keep the old ones after it, set the api's `LIBREDI_SEAL_PUBLIC_KEY` to what
`connectors seal-public-key` prints, restart the api and the connectors, then run

```sh
docker compose run --rm connectors rewrap-secrets
```

It needs the same `CONNECTORS_CONFIG` (for its `database`) and `LIBREDI_SEAL_PRIVATE_KEYS` as
the service, listens on no port, and seals again every value sealed to an old key, with a new
ephemeral key. A value an admin sets at the same moment is left alone (counted as
`changedMeanwhile`).
It logs one line with the counts and, for a value that does not open, its endpoint id, field and
code; the exit code is 0 when nothing failed, 1 when a value or the database failed, 2 for a bad
configuration. Remove an old key once a run reports nothing left.

### Environments

Partners, endpoints, flows and messages belong to an environment, `test` or `production`, and
the connectors keep them apart (#437):

- A `transport.deliver` job goes only through an endpoint of its envelope's `environment`
  with the name it gives. Two endpoints may share a name in two environments: a test flow
  and its production copy, promoted from it, name the same endpoints, and each reaches its
  own. A job that names an endpoint of the other environment only is sent
  nowhere: it fails at once with the code `WRONG_ENVIRONMENT`.
- A file received at an endpoint is recorded in the endpoint's environment, and an upload to
  the SFTP gateway in its user's (`sftpGateway.environments`). The intake token must be
  allowed both environments when the endpoints serve both.
- Certificate and host key alerts name the endpoint's environment, and so does the gauge of
  the days left; each poller holds the lease of its endpoint in its environment. The other
  metrics and the logs name an endpoint by its name only: two endpoints sharing a name share
  their series. One folder cannot be polled by two endpoints.
- Without `intake`, every endpoint must name its `environment`: a configuration of
  destinations only that names none no longer loads. With `intake`, an endpoint that names
  none serves `intake.environment`, and the service says so at start, once per endpoint (a
  warning): a production endpoint written without its environment would serve test.

One connectors deployment (with as many replicas as needed) may serve every environment of a
database, or one deployment per environment may share it, for instance production on a machine of
its own. They share the `connectors_deliver` queue: a deployment that has no destination (an
endpoint it delivers to) of a job's environment gives the job back, its attempt not counted
(`deferred` in `libredi_jobs_total`), and the deployment that serves that environment takes it. The
deployments of a queue see each other through the database: a job waits for the one that serves its
environment as long as that one takes jobs, whatever the backlog (#872). When none has for
`deliver.foreignWait` (30 minutes by default), the job fails where it is, as above
(`WRONG_ENVIRONMENT`, or `UNKNOWN_ENDPOINT`): set it longer than the other deployment may be
stopped, or replay the messages it failed. A given-back job comes back after 5 to 10 seconds at
first, then after a tenth of how long it has waited (a minute at most, with as much again at
random), and takes a worker for a moment each time. So a job of an environment no deployment serves,
a production endpoint missing from the configuration for instance, shows as a dead letter only after
`deliver.foreignWait`, which counts again from each start of the connectors. Two deployments serving
the same environment with different endpoints would still fail each other's jobs. The log line
`connectors running` names the environments a deployment serves. Names are unique within an
environment.

```json
"endpoints": [
  { "name": "erp-orders", "environment": "test", "kind": "folder", "folder": { "dir": "/srv/erp-test/in" } },
  { "name": "erp-orders", "environment": "production", "kind": "folder", "folder": { "dir": "/srv/erp/in" } }
]
```

### Files that keep failing

A file a source endpoint cannot take is offered again at the next poll. So that a file that
fails every time is not downloaded, archived and offered for ever (#275), the connectors count
its failures in a row, for every replica and across restarts (the table
`connectors.file_failures`), and set it aside:

- at once when the intake refuses it for good (a 4xx that retrying cannot change, such as 413,
  over what its partner may send), code `REFUSED`, or when a drop folder's file is over the
  archive's limit, code `TOO_LARGE`;
- after `poll.maxFailures` failures in a row (5 by default), code `FAILED`.

A file set aside moves to `poll.quarantineDir` on an SFTP or FTP server (left in place when
there is none, or when the move fails), to the `error` folder of a drop folder, and a mail to
the error mailbox. It is logged once at the `error` level and counted in
`libredi_connector_files_quarantined_total`, and it is never taken again until a person
releases it or it changes: a file is known by its name, size and modification time. A file
taken forgets its failures. Before, a file refused for good stopped the polling of its whole
endpoint.

- **Only the file's own failures count:** a file the server cannot read while it answers for
  the others, a download that ends short, a file that changes while it is read.
- **Not counted, and the poll stops at the file:**
  - the intake unavailable (5xx, 408, a timeout: after its `Retry-After` when it gives one, at
    the next poll otherwise);
  - the intake refusing the connectors rather than the file (any 4xx but 413 and 429, #648): their
    token expired or was revoked, or the api does not have the endpoint or the partner the
    configuration names. The log has `INTAKE_TOKEN_REFUSED` or `INTAKE_REFUSED`,
    `libredi_connector_intake_refusals_total` counts them, and the alert `LibrediIntakeRefused`
    fires;
  - the endpoint or its partner turned off in the api by an administrator
    ([operations](operations.md#what-is-turned-off-takes-no-file)): the log warns with
    `INTAKE_TURNED_OFF`, `libredi_connector_intake_turned_off_total` counts them, and nothing
    alerts: a poll that meets nothing else counts as a clean one;
  - the archive unable to store (a disk full);
  - a server that no longer answers.

  An outage of any length sets no file aside, and the files are taken once it is over.
- **Not counted either:**
  - a file gone between the listing and its download;
  - a file delivered but not removed or moved after (the intake knows it: taken again, it gives
    the same message);
  - a poll cut short, a lease lost;
  - a download longer than the size listed (most likely still being written: reported once,
    until it changes).
- **A mail:** the whole message goes to the error mailbox, with the attachments of it already
  delivered before the one refused: they stay delivered.
- **Releasing a file left in place:** a person sets `released_at`; the file is taken at the next
  poll and, failing again, counted from scratch:

  ```sql
  UPDATE connectors.file_failures SET released_at = now()
  WHERE endpoint = '<endpoint>' AND name = '<file name>' AND quarantined_at IS NOT NULL;
  ```

  `endpoint` is the environment and the name of the endpoint (`production/acme-sftp`). A name
  PostgreSQL cannot hold (not UTF-8, or over 1,024 characters) is kept as `/sha256:<hex>` of the
  name: no file name holds a `/`.
- **Releasing a file moved aside:** move it back to where it was, under the name it had. It is taken
  at the next polls, and counted from scratch too.
- **Retention:** the failures of a file not set aside go after 30 days without a new one, and a
  file set aside is forgotten after 90 days: still at its source then, it is tried again. An
  endpoint keeps 10,000 rows at most, the oldest go first. A poll reads the files set aside
  once, whatever the number of files it lists.
- **When the table cannot be read or written** (the database is down), the sources go on: a
  file is taken as if it had no failures, and a warning is logged.

### When the intake asks to wait

When the api's intake answers 429 (a partner's quota, per minute or per day), a source stops its
poll at that file and polls again only after the `Retry-After` the api gave (a minute when it
gave none, a day at most): no file is downloaded again meanwhile. The SFTP gateway's uploads are
answered 503 and sent again by the sweeper.

The wait is every replica's: none polls the endpoint before it is over. A replica that starts polls
it once within its interval and 30 seconds, whatever the wait. So does any restart: it does not poll
at once ([when an endpoint is due](scaling.md#who-polls-an-endpoint)).

## Files in

Every source runs under a lease named after it, so among N replicas one polls it at a
time, and once an interval for all of them ([who polls an endpoint](scaling.md#who-polls-an-endpoint)).
A received file is stored in the shared archive, then recorded by the api's intake
by reference, `POST /messages/archived`: only the SHA-256, the size, the endpoint, the
remote name and the time travel, never the bytes again (ADR 10, section 4), and the api
checks that the archive holds the object with that size. The idempotency key is made of the
endpoint, the name of the file, its content, and its modification time at the source or the mail
that carried it (its Message-ID, or its place in the mailbox). So a file offered twice by its
source (a poll that crashed before removing it) gives one message, and the same file sent again is
another one, which the api records as a `duplicate` of the first (#579). A file sent again with the
modification time of the first, as some clients keep it, gives no new message: the log says so,
with the message it has. Only then is the remote file removed or moved, the
drop-folder file moved to `done/`, or the mail flagged.

An `imap` endpoint takes mail only from its `allowedSenders`, and by default only with the DMARC
pass of the receiving mail server for the From domain: `requireAuthentication` is `dmarc` when
empty, or `dkim` for a DKIM pass aligned with that domain. Prefer `dmarc`: the alignment of a DKIM
pass here (the domain of the signature is the From domain or a parent of it) goes without the public
suffix list, which the receiving server applies for DMARC. Use `dkim` for a partner whose domain
publishes no DMARC policy: the server then says `dmarc=none`, which is no pass. The verdict is
the receiving server's, in its `Authentication-Results` headers, which carry its authserv-id:
`authServId` is therefore required. A mail must also have a single From header, the address the
allow-list checks.
`"requireAuthentication": "none"` turns the check off and takes the From header as written, for a
mailbox that only a trusted relay writes to; the service warns about it when it starts. A mailbox
without `authServId` while the check is on, as a configuration written before it was the default,
is left off with the error `SENDER_CHECK_NOT_CONFIGURED` in the log and
`libredi_connector_endpoint_disabled` at 1; the other endpoints run.

A server writes one `Authentication-Results` header for all its checks, or one per check, as
OpenDKIM and OpenDMARC do behind Postfix ([RFC 8601](https://www.rfc-editor.org/rfc/rfc8601),
section 4): both are read. Servers add headers at the top of a mail, so the receiving server's are
the ones with its id at the top, down to the first `Authentication-Results` header of another server
or the next `Received` header. The topmost of them that reports the chosen check decides, and the
others that report it must agree. What lies below came with the mail and is not read, whatever id it
carries: the headers of a mailing list or of a server that forwarded the mail, and any the sender
wrote. A mail that was changed on its
way, as many lists do, fails its checks at the receiving server, and is refused.

The check relies on that server, which must do four things:

- report the chosen check in **every** mail it takes in, also when there was nothing to check: with
  OpenDKIM and `dkim`, set `AlwaysAddARHeader yes`, since it writes nothing by default for a mail
  without a signature;
- remove the headers that arrive from outside with its own id (RFC 8601, section 5): OpenDKIM
  removes those with a DKIM result that name its host; with another `AuthservID`, or for the
  other checks, set its `RemoveARFrom` to that id and `RemoveARAll yes`;
- quote the values it copies from the mail into its header (the sender's address, the tags of a
  signature), as the RFC asks. OpenDKIM does not for `header.i`, so Libredi refuses a mail whose
  signatures hold anything but plain addresses, domains and names;
- write its id exactly as `authServId` has it: turn off what appends a job id to it (OpenDMARC's
  `AuthservIDWithJobID`). For a server that writes no id at all, as Microsoft 365, set
  `"authServId": "none"`: its headers are then the ones without an id at the top of the mail.
  **This is weaker**: nothing but its place tells the server's header from one that a sender
  wrote, so a mail to which the server adds none would be taken at its word. Microsoft 365 adds
  one to the mail it takes in; set it for no other server without reading what it writes, and not
  for a mailbox that other systems write to without passing by it.

Either of the first two keeps out the headers a sender wrote; a server that does neither for some
mail lets one of them be the topmost. Check both: each protects when the other fails, for example
while the filter that writes the headers is stopped. To see what your server writes, open the source
of a mail it received, and read its headers from the top. When a mail of an allowed sender came with
a header of the server's own id, below the server's, the log says so once a day (`OWN_RESULTS_LET_IN`)
and `libredi_connector_mails_own_results_let_in_total` counts it, each time the mail is read: the
second setting is missing, or the mail went through the server twice. The mail itself is checked as
any other. None counted is no proof of the setting: one that follows the server's own headers with
nothing in between looks like one of them. With `"authServId": "none"` nothing tells these headers,
and none is counted.

For `dmarc`, the header must hold one DMARC result, a pass whose `header.from` is the From domain. For
`dkim`, it must hold a pass for a signature whose domain is the From domain or a parent of it
(`header.d`, or from a server that reports only `header.i`, the domain of that), no other result for
such a domain, and no more results than the mail has signatures; and the mail must hold a
`DKIM-Signature` of such a domain. So a partner that signs twice, with one signature that the
server cannot check, is refused in `dkim` mode: this is one more reason to prefer `dmarc`, where the
server weighs the signatures itself.

A mail from a sender not allowed is marked as done, one whose sender is not authenticated goes to
`errorMailbox`. Both are logged as warnings (`mail refused`) with the code `SENDER_NOT_ALLOWED` or
`SENDER_NOT_AUTHENTICATED`, the address and the Message-ID only at the debug level, and counted in
`libredi_connector_mails_refused_total` by `reason`, which the log gives too:

| Reason | The mail | What to do when a partner's mails have it |
| --- | --- | --- |
| `sender_not_allowed` | Its From address is not in `allowedSenders` | Add the partner's address or domain, if it is theirs |
| `no_sender` | No address can be read in its From header; it goes to `errorMailbox` | The partner has to fix its mail program |
| `no_verdict` | The server added no `Authentication-Results` header | Turn the checks on in the mail server |
| `other_server` | The topmost header has another id | Set `authServId` to the id the server writes |
| `not_checked` | The server's headers at the top do not report the chosen check | Turn that check on in the mail server, or choose the other one. If a first server checks and passes the mail on to a second, which adds its own headers, the check must be in those of the second |
| `unreadable` | The server's header does not follow RFC 8601, or is over 64 KiB | Look at the header, in the source of the mail |
| `ambiguous` | The server reports a pass and something else for the same check: another result for the partner's domain, or more results than there are signatures | Look at the header. For a partner that signs twice, use `dmarc` |
| `odd_signature` | A `DKIM-Signature` of the mail holds characters that no address, domain or name has | Look at the source of the mail: genuine signatures do not |
| `result_none` | Nothing to check: no DMARC policy, or no signature | `dkim` for a partner who signs without a DMARC policy; otherwise the partner has to set one up |
| `result_fail`, `result_policy`, `result_neutral`, `result_permerror`, `result_other` | The check did not pass | The partner has to fix its SPF, DKIM or DMARC records, or a server in between changes its mails |
| `result_temperror` | The server could not finish the check, often for a DNS error | Ask the partner to send the mail again; if it lasts, look at the DNS of the mail server |
| `other_domain` | A pass, for another domain than the From address's | The partner signs with the domain of its mail provider: it has to sign with its own |
| `no_signature` | A DKIM pass, and no `DKIM-Signature` of that domain in the mail | Check the two settings above in the mail server |
| `several_senders` | Not exactly one From header with one address | The partner has to fix its mail program |

From a mail of an allowed sender, an `imap` endpoint takes the attachments, the parts that have
a file name (inline, or `text/plain; name="orders.edi"`, as EDI translators often send them) and
the parts of an EDI type (`application/edifact`, `application/edi-x12`,
`application/edi-consent`). A file without a name is given one, by its place in the mail and its
type (`part-2.edi`). It keeps their bytes as sent: a text part is not converted from its charset, so
an interchange in ISO 8859-1 stays as it was.

The text of the mail and the pictures of an HTML body (with a `Content-ID`, and not as attachments)
are not files, nor is the signature of a signed mail (`smime.p7s`, `.asc`, `.sig`), which is not
checked either. What holds other files is taken as it is, and not opened: a zip, or a mail attached
to the mail (`message/rfc822`). Such a message fails in the worker as a file of an unknown format,
where a person sees it.

A mail without any file is never consumed silently: it goes to `errorMailbox`, or is marked as seen
when there is none, and is reported as a failed poll (`poll failed` in the logs,
`libredi_connector_poll_errors_total`). So does a mail that does not parse or was cut short, with a
file that cannot be decoded, or with more than 100 files or 1,000 parts; such a mail delivers none
of its files, and leaves none in the archive. A file the intake refuses for good (over what its
partner may send, or empty) sends its mail to
`errorMailbox` too, after the other files of the mail, and the poller goes on with the next
mails; a refusal of the connectors or of their configuration (a token the api refuses, an endpoint
it does not have) leaves the mail unseen, and
each poll reports it, until it is fixed.

**One mailbox for several partners**, such as the one `edi@` address of a small company: make one
`imap` endpoint for each partner, with the same server, account and mailbox, and that partner's
addresses in `allowedSenders`. Each endpoint takes the mail of its own senders, records it as its
partner's, and leaves the mail of the others unread for them. A mail from a sender that none of them
allows is marked as read by the first that sees it. Two endpoints that would take the mail of the same
sender in one mailbox, or the same files in one folder of a server, are refused at start, as far as
their configuration tells: each file would go to whichever looks first (#783). What to know:

- every connectors service that reads the mailbox needs all its endpoints in its configuration, the
  other replicas and the other environment's deployment included: one that does not know a partner
  marks its mail as read, as that of a stranger. When you add a partner, restart them together;
- each endpoint opens its own connection and looks at the sender of each new mail. Mail providers
  allow an account some ten or fifteen connections: beyond about ten partners, give the next ones
  another mailbox;
- two partners may not have domains one under the other (`@example.com` and `@sub.example.com`): the
  owner of a domain answers for the mail of all that is under it, so DMARC and DKIM do not tell them
  apart. Nor do they for two domains side by side under one provider's (`a.provider.example` and
  `b.provider.example`), which Libredi cannot see: such partners need another transport, or a provider
  whose DMARC policy is strict (`adkim=s`, `aspf=s`);
- only what is written is compared. Two patterns on one folder, such as `*.edi` and `ORD*`, are
  accepted, and a file that fits both goes to whichever looks first. So are two names of one server
  (its address, an alias), two accounts that open one mailbox, and `out` beside `/out`.

**The first start on a mailbox that is not empty** takes every unread mail of an allowed and checked
sender, however old: mark what was already processed as read before, or give the endpoint a mailbox
of its own.

A mailbox with many messages, or a server with trouble, does not stop the others:

- a poll starts on messages for 9 minutes, oldest first, and the next one goes on from there: a
  backlog is no failure;
- a message that stays in the mailbox because it could not be handed over is tried again after all
  the others, so that one that fails every time holds none back;
- when three messages in a row cannot be handed over, or the archive cannot keep a file, the fault is
  not theirs: the poll stops there, and says so;
- when the connection drops, the poll goes on through a new one, at most 8 times, with the next
  message; the one it dropped on waits for the next poll;
- while the intake takes its time, the connectors keep the connection to the mail server alive;
- a message whose files were handed over, or that is refused, and that cannot be moved (`moveTo` or
  `errorMailbox` missing, or full) stays, says so at each poll, and holds none of the others back;
- one replica at a time reads a mailbox (a lease), and a mailbox made anew on the server (another
  `UIDVALIDITY`) starts afresh.

A poll reports the first 20 messages that failed one by one, and counts the others.

A login the server refuses for its credentials pauses the mailbox's poller for an hour (`polling
paused` in the log, and the alert `LibrediEndpointDisabled`) or until the service
restarts, so that a wrong password is not tried again and again until the account is locked: a
`NO` without a code, or with `AUTHENTICATIONFAILED`, `AUTHORIZATIONFAILED`, `EXPIRED` or another
code that does not say it is temporary. A
connection cut during the login, a `BAD` or `BYE` answer, and a refusal the server says is
temporary ([RFC 5530](https://www.rfc-editor.org/rfc/rfc5530): `UNAVAILABLE`, `LIMIT`, `INUSE`,
`SERVERBUG`) are tried again, as SFTP and FTP do. Since some servers answer a wrong password by
cutting the connection, each login failure in a row doubles the wait before the next poll, up to
an hour; a poll that does not fail at the login goes back to the interval. A certificate that
fails verification is no login: the mailbox is tried at every interval
([below](#certificates-and-host-keys)).

The pollers and the SFTP gateway hook record files through one client
(`services/connectors/internal/intake`), built on the Go client generated from
`contracts/openapi/api.yaml`, so the request, the headers (bearer token, `traceparent`) and the
reading of the answers are written once: a 413 (over what the partner may send, #398) refuses the
file for good, and sets it aside; anything else leaves it at its source, to be tried again (429: a
rate or a quota of the partner, later; any other 4xx: once the token or the configuration is
fixed). See [files that keep failing](#files-that-keep-failing). What may pass
in a moment is asked again at once, twice at most, and an api that keeps failing is left alone for a
while ([the rules](operations.md#when-a-call-to-the-api-fails)).

## Files out

The api or the worker enqueues a `transport.deliver` job
([schema](../contracts/jobs/transport-deliver.schema.json)) on `connectors_deliver`, with
the endpoint, the file name and the archive reference. The consumer
(`services/connectors/internal/jobs`: leases, fencing, retries, dead-lettering) sends the
file and completes the job; a transport failure is retried with backoff, then
dead-lettered to `connectors_deliver_dlq`. A job for
an unknown endpoint, of another type or version, or with an invalid payload is
dead-lettered at once. Every job is first checked against the schemas of `contracts/jobs`
(the envelope and the payload, formats and patterns included), embedded in the binary by
`scripts/generate-go.sh` (`internal/jobschema`, #401); its dead letter says where and which
rule, never a value of the job, and a job whose envelope breaks its schema gets no result. A job
over 64 KiB, with two keys that differ only in case (Go would read the one the schema did not
check), or with a number written with an exponent is refused before that.

The file name is one that partners' file systems and tools keep as it is (#472): none of the
characters Windows refuses (`/ \ : * ? " < > |`), no C0 or C1 control, no bidirectional or
zero-width character that could make it read as another name, no space or dot at either end, no
name Windows reserves (`CON`, `NUL`, `COM1`... with or without an extension), and at most 200
bytes of UTF-8: the temporary names a file is written under add up to 36 bytes to it, within the
255 of most file systems. The media type, when there is one, is `type/subtype` with parameters,
of at most 255 characters; a mail attachment keeps its parameters (`charset`). The schema says
it, the connectors check it again (the schema counts characters, not bytes), and the worker
checks the jobs it sends against the same schema. The worker runs no flow whose file names break it:
its messages are `failed` with `FLOW_NOT_CONFIGURED` before they are accepted, with the one rule the
name breaks, never the name. Files that an ERP
drops keep the looser rule of the drop folders: they are its names.

Retries do not duplicate: the SFTP and FTP pushes and the drop
folder find the same bytes already there (and a drop folder in the marker mode gets the
marker a stopped try did not write); webhooks carry a key of the delivery as
`Idempotency-Key`, and mails a Message-ID made of it. The key is the SHA-256 of the message
id, the endpoint, the file name and the archive reference: the same on every retry of one
delivery, and another for each file of a message, so that a receiver that drops a key it
already had never drops the second file of a message.

Deliveries to an SFTP or FTP server that follow each other share a connection, so that a backlog of
thousands of files does not log in once for each. It is closed 2 seconds after the last file, when a
delivery fails, and after a hundred files. At most `deliver.perEndpoint` of them are open at once in
each replica, as before.

A delivery is completed in the database once its file is sent. When that statement fails
(PostgreSQL restarting, a dropped connection), the connectors try it again with the same
claim, every 200 ms up to every 5 s, and keep renewing the job's lease: the job is not taken
again, and its file not sent again, unless the replica stops or another one takes the job
meanwhile. A stopping replica leaves such a job to its lease rather than giving it back at once. The
log line `job done but not completed` says which jobs wait.

An `smtp` endpoint sends the file as an attachment by default (`"body": "attachment"`),
which suits EDI files: the subject is the endpoint's `subject`, or else the file name.
With `"body": "inline-text"` the file **is** the mail, a single `text/plain` part in
UTF-8: that is how alerts reach a mailbox, the worker archiving the text of the alert
under its subject followed by `.txt` (a colon written ` - `, and without the characters a file
name may not have, above), and giving the job the subject itself (`subject`). The subject is
the endpoint's `subject`, or else the job's, or else the file name without `.txt`. The file
must be UTF-8 text of at most 256 KiB, with no control
character but tab, line feed, carriage return and form feed; any other file fails at once,
without a retry, with the code `NOT_TEXT`.

A mail goes to every address of `to`, or to none: when the mail server refuses one of them, nothing
is sent. `to` and `from` take plain addresses, with a name or not
(`Orders <orders@partner.example>`). The login uses `PLAIN`, or `LOGIN` with a server that only
offers that one. The file goes from the archive to the mail server as it is read, never held in
memory. The connectors read it once before they connect, so a file missing or damaged in the archive
is known before anything is sent. A mail over the size the server announces (`SIZE`) is not sent
(`TOO_LARGE`); a mail is a third larger than its file.

**A mail is not sent twice.** SMTP has one moment when the sender cannot know: it sent the end of the
mail, and no answer came. The connectors:

- wait 10 minutes for that answer, as
  [RFC 5321](https://www.rfc-editor.org/rfc/rfc5321#section-4.5.3.2.6) asks, since a server may scan
  a mail or hand it on before it answers. Before that, a server that says nothing for the endpoint's
  `timeout` (30 s) is given up, and so is a mail whose tries take more than 5 minutes in all, and a
  second for each 100 KiB of it;
- check, just before the end of the mail, that the delivery is still theirs, and give it up if not:
  a mail without its end is no mail;
- try again after any failure before that end that may pass (a connection that drops, a 4xx answer),
  and after a 4xx answer to the end itself: the server said it did not take the mail;
- do **not** try again when no answer came, or when the connectors were stopped during that wait and
  none came in the 4 seconds that a stop leaves it: the message fails with the code `UNCONFIRMED`.
  Ask the recipient whether the mail came; if it did not,
  [send the delivery again](operations.md#the-dead-letter-queue).

Once the server has accepted the mail, an error that follows, such as a `QUIT` that fails, is ignored.
The job is marked in the queue just before the end of the mail. So after a crash (a power cut, a
process killed), or a database out of reach for longer than the lease of the job (30 s), the next
claim of the job does not send the mail again either: the message fails as `UNCONFIRMED`, even if the
mail server had just taken it, or had not been sent the end of it yet.

A 5xx answer fails the message at once: `AUTHENTICATION_FAILED` for a refused user or password,
`REJECTED` for the rest.

### Mail servers that take a token instead of a password

Microsoft 365 takes no password over IMAP any more, in any tenant, and plans to stop taking one over
SMTP
([Microsoft](https://learn.microsoft.com/en-us/exchange/clients-and-mobile-in-exchange-online/deprecation-of-basic-authentication-exchange-online)).
An `imap` or `smtp` endpoint has `oauth2` instead of `password` for such a server. The connectors ask
for a token in their own name, without a person (the client credentials grant of OAuth 2.0), and give
it to the mail server with XOAUTH2:

```json
{
  "name": "partner-mail",
  "kind": "imap",
  "imap": {
    "host": "outlook.office365.com",
    "user": "edi@company.example",
    "oauth2": {
      "tokenUrl": "https://login.microsoftonline.com/<tenant id>/oauth2/v2.0/token",
      "clientId": "<application id>",
      "clientSecret": { "file": "/run/secrets/mail_client_secret" },
      "scope": "https://outlook.office365.com/.default"
    },
    "allowedSenders": ["@partner.example"],
    "authServId": "none",
    "errorMailbox": "Errors"
  },
  "poll": { "interval": "1m" }
}
```

To send, the same `oauth2` goes in the `smtp` section, with `smtp.office365.com` and the address of
the mailbox as `user` and in `from`. On the side of Microsoft 365, as
[its documentation](https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth)
describes:

1. Register an application in Microsoft Entra, with a client secret, and give it the application
   permissions of Office 365 Exchange Online that it needs, `IMAP.AccessAsApp` to read and
   `SMTP.SendAsApp` to send; an administrator consents to them.
2. In Exchange Online PowerShell, register its service principal (`New-ServicePrincipal`, with the
   object id of the *enterprise application*), and give it that one mailbox
   (`Add-MailboxPermission -AccessRights FullAccess`, and `Add-RecipientPermission` to send as it).
   Without this step the login is refused; given more mailboxes, the secret opens them all.
3. Note the day the client secret ends: the connectors read it at start, so put the new one in place
   and restart them before.

A token is kept until five minutes before its end (half its life when that is under ten minutes),
and asked for again when the mail server refuses it. When the token server refuses the client
(`invalid_client`, `unauthorized_client`), or the mail server a token just made, a mailbox says so
at each poll and goes on trying, less and less often, up to once an hour; a delivery is tried
again as after any other failure, then fails with `AUTHENTICATION_FAILED`. Permissions just given
in Exchange Online can take a while to be known. The token server is a destination like the others
([below](#outbound-destinations)), and needs a certificate of a public authority. The connection
test does not know `oauth2` yet (#944).

## Outbound destinations

A configured address (an SFTP or FTP host, a mail server, a webhook URL) must not become a
way into the internal network: every connection the endpoints open goes through one
destination guard, `services/connectors/internal/egress`, and so do the certificate checks
and the connection test (`POST /v1/endpoints/test`), which answers `DESTINATION_FORBIDDEN`
at its `tcp` step. The guard is on from start-up, with or without a configuration file.
The api intake and the database are internal by design and do not go through it.

The guard refuses by default the loopback (`127.0.0.0/8`, `::1`), private (RFC 1918
`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, carrier-grade NAT `100.64.0.0/10`, ULA
`fc00::/7`), link-local (`169.254.0.0/16`, `fe80::/10`) and cloud metadata
(`169.254.169.254`, `fd00:ec2::254`) addresses, and the unspecified, documentation,
benchmarking, multicast and reserved ones. IPv4-mapped and NAT64 (`64:ff9b::/96`)
addresses are checked as the IPv4 address they reach.

The check runs in `net.Dialer.Control`, on the address the connection is about to be made
to, after name resolution: a name that resolves to a public address when it is configured
and to an internal one at delivery time (DNS rebinding) is refused just the same. Webhooks
never follow redirects. A refused connection is not retried: the delivery fails at once
with the code `DESTINATION_FORBIDDEN` and a generic text that does not tell which address
the name resolved to.

To reach an ERP or a partner over a private network, list it under `egress.allow`:

```json
"egress": { "allow": ["10.20.0.0/16", "192.168.1.10", "erp.internal"] }
```

A CIDR or an address opens that network whatever name leads to it; a host name is trusted
whatever it resolves to, so name only hosts whose DNS you control. An address is checked
without its IPv6 zone (`fe80::1%eth0` is `fe80::1`), so an entry cannot have one. An invalid
entry stops the start-up like any other configuration error.

In [shadow mode](#shadow-mode) the guard refuses every destination, `egress.allow` included.

An error of a webhook delivery names its scheme and host, never its path, query or user
information, where a receiver's secret often is: the endpoint's name says which one it is.

## Shadow mode

With `LIBREDI_SHADOW_DIR`, the absolute path of a folder, and `"shadow": true` in the
configuration, the connectors send nothing to anyone: the installation processes copies of real
traffic next to the provider it would replace ([shadow pilot](pilot.md#shadow-mode)).
`compose.shadow.yaml` sets the variable, and takes their network to the Internet away.

- A delivery to an endpoint of any kind is written into `<folder>/<environment>/<endpoint>/`
  under the name it would have had, without a marker file. Its `transport.result` is the usual
  one. A name belongs to the first delivery that has it (`<folder>/.names/` says which): another
  one, of the same content or not, gets the start of its key before the name. A job that names no
  destination, or one of the other environment, fails as it always does.
- The secrets of the endpoints are not read, so they need not be there; the rest of the
  configuration is checked as usual.
- Only folders are polled, and the hook and the sweeper of the SFTP gateway run: an `sftp`, `ftp`
  or `imap` source is left alone, with a warning at the start.
- No certificate or host key is checked. A connection test answers the code `SHADOW_MODE`; the one
  of a folder still counts its files, and writes none.
- The destination guard refuses every connection, whatever `egress.allow` says.

Both are read once, at the start: no flow, endpoint, job or call of the api can change them. The
service stops at the start-up (exit code 2) when one is set without the other, so that losing one
never sends anything, when the folder is not there or cannot be written to, and when a polled
folder is inside it. The folder is on a file system of this machine: on one without hard links,
two replicas could replace each other's files. `scripts/check-shadow.sh` checks the mode of an
installation. The log says `shadow mode` at each start, and the gauge
`libredi_connector_shadow_mode` is 1.

## Results

When a delivery job ends, delivered or given up on, the service sends a
`transport.result` job ([schema](../contracts/jobs/transport-result.schema.json)) to the
worker's `worker_events` queue, **in the same transaction** as the end of the delivery job
(the fenced delete of pgmq): a result is never lost and never sent twice, and a replica
that lost the job's lease sends none. The envelope names the message; the payload carries
the `deliveryId` (the id of the `transport.deliver` job in its queue), the file delivered
(`archiveSha256`), the outcome (`delivered` or `failed`), the time and the attempt. A
failure has a code (`UNKNOWN_ENDPOINT`, `WRONG_ENVIRONMENT`, `INVALID_JOB`,
`FILE_UNAVAILABLE`, `ARCHIVE_UNAVAILABLE`, `CONFLICT`, `DESTINATION_FORBIDDEN`, `NOT_TEXT`,
`WORKER_STOPPED`, and the codes below) and a generic text: no data from the file or the partner's
answer, which stays in the debug logs.

| Code | What to do |
| --- | --- |
| `UNREACHABLE`, `UNAVAILABLE` (a webhook that answered 5xx, 408 or 429) | The server was down for the whole of `deliver.retryFor`: once it is back, send the letter of the [dead-letter queue](operations.md#the-dead-letter-queue) again, and do not replay the message too |
| `AUTHENTICATION_FAILED` | Correct the user, the password or the key of the endpoint |
| `HOST_KEY_MISMATCH`, `TLS_UNTRUSTED` | Check with the partner, by another channel, before trusting a new key or certificate ([recovery](operations.md#a-certificate-or-a-host-key)) |
| `FOLDER_MISSING`, `PERMISSION_DENIED`, `DISK_FULL` | The folder of the endpoint, its rights or its room, at the destination |
| `ARCHIVE_UNAVAILABLE` | The disk or the volume of our archive did not answer, and nothing is wrong at the destination: once it is back, send the letter again, as for `UNREACHABLE` |
| `CONFLICT` | Another file has that name there: the partner takes it away, or the flow names its files otherwise |
| `UNCONFIRMED` (a mail) | The mail server did not say whether it took the mail: ask the recipient before sending it again |
| `TOO_LARGE` (a mail) | The mail is over what the mail server takes |
| `REJECTED` | The destination does not want this file: the HTTP status of a webhook is in the text |

A job given back for a retry has no result yet.

## Certificates and host keys

Every 12 hours (`certificateCheck.interval`; `certificateCheck.off` turns it off), under a
lease so that one replica checks, the service connects to each endpoint without logging
in and reads:

- the TLS certificate of FTPS servers (explicit or implicit), webhook receivers (HTTPS)
  and mail servers (SMTP and IMAP, STARTTLS or implicit TLS), verified as a real
  connection verifies it: it alerts **30, 7 and 1 days** before the certificate expires
  (once per certificate and threshold), when it has expired, and when it is not trusted
  (unknown authority, wrong name);
- the SSH host key of SFTP servers, compared with the pinned one: a different key alerts
  once, since the transfers already refuse it.

An endpoint that cannot be reached is logged, not alerted: its polls and deliveries
already fail. The alerts use the envelope of `contracts/alerts` (`type: libredi.alert`,
`version`, a stable `id`, `kind`, `environment`, `since`, `summary`) with an endpoint as
subject (`endpointId`, `notAfter`, `daysLeft`, `hostKeyFingerprint`, a `link` to the
endpoint in the console) and the kinds
`certificate-expiring`, `certificate-expired`, `certificate-untrusted` and
`host-key-changed`; they are written as error log lines until
the alerts of the platform take endpoint incidents.
`libredi_connector_certificate_expiry_timestamp_seconds` gives the time of the expiry per endpoint and
environment, `libredi_connector_certificate_days_left` the days that were left at the last check.

A transfer refused for the host key or the certificate (a poll, a delivery) does not wait for
the next check: the service checks that endpoint at once, at most once a minute, and alerts.
`libredi_connector_endpoint_untrusted{endpoint,environment}` is 1 from the refused transfer on,
even when the check cannot reach the server, and goes back to 0 only when a check finds the key
or the certificate fine (an endpoint refused is checked again every 10 minutes, so soon after it
is fixed). The Prometheus rule `LibrediEndpointUntrusted` alerts on it
([recovery](operations.md#a-certificate-or-a-host-key)). Each replica keeps its own memory of the
alerts it sent: with several replicas, one incident may be alerted once by each replica that
saw a refused transfer.

- **A host key that is not the pinned one:** the endpoint's polling is paused (`polling paused`
  in the logs; each hour, the key is looked at again), and its deliveries fail at once and are
  dead-lettered. Nothing is sent to a server whose key changed without notice, which may be an
  attack.
- **A certificate that is not trusted, or expired:** polls are tried again at every interval,
  and deliveries with their retries. They go through again as soon as the server presents a
  trusted certificate.

**Pinning an SFTP host key.** An SSH server has host keys of several types (a stock OpenSSH
server has Ed25519, ECDSA and RSA ones) and presents the one of the first type the client asks
for. The transfers and this check ask for the pinned key's type, so they see the key you pinned:

- with `hostKeyFingerprint`, write the key's type after the fingerprint, as `ssh-keygen -l`
  prints it: `"SHA256:... (ED25519)"` (`ED25519`, `ECDSA` or `RSA`; the whole line,
  `256 SHA256:... comment (ED25519)`, is read too). Get the fingerprint from the partner, or
  read it with `ssh-keyscan -t ed25519 <host> | ssh-keygen -lf -` and confirm it with them;
- with `knownHostsFile`, the types of the file's lines for the host and port are asked for;
- `hostKeyAlgorithms` (for example `["ssh-ed25519"]`), when set, is asked for instead. An RSA
  key is asked for signed with SHA-2 (`rsa-sha2-512`, `rsa-sha2-256`): a server that only signs
  with SHA-1 needs `"hostKeyAlgorithms": ["ssh-rsa"]`.

A fingerprint without its type gets Go's order, ECDSA first: an Ed25519 fingerprint then refuses
a server that also has an ECDSA key (`host key mismatch for ...: got SHA256:... (ECDSA)`). Add
the type and restart. A key the pin refuses, by fingerprint or by `knownHostsFile` (a host the
file does not have included), and a server that no longer has a key of the pinned type, stop the
endpoint's poller and fail its deliveries for good, until the configuration is fixed and the
service restarted; this check then reads the key the server presents and alerts it.

## When a partner's server misbehaves

- **A server that stops answering** (a network partition, a half-open connection, a firewall
  that drops packets) ends what was under way within the endpoint's `timeout` (30 s by
  default):
  - the connection and the handshake (twice the `timeout` for an FTP login, which takes several
    exchanges), then every read and write;
  - SFTP sessions send keepalives, so a healthy but idle session is not cut.

  The file stays at its source, nothing is delivered or set aside, and the next poll connects
  again. No goroutine stays stuck on the dead connection.
- **A poll is bounded three times:**
  - by `PollTimeout` (10 minutes);
  - by what is read of the listing of the folder: 4 MiB and 50,000 entries
    ([above](#in-compose));
  - by 500 files at most (`remote.DefaultMaxFiles`). A folder of 10,000 files is taken over 20
    polls, each short, a second apart rather than an interval. Each poll starts after the last
    file the one before took, so names that sort first do not keep the others waiting. The
    files after the 500th are still looked at, so they are found stable at the next poll, and a
    listing serves the polls of the minute that follows it: what a backlog costs grows with its
    files, not with their square.
- **An FTP server with MLST** (RFC 3659): each file is checked with MLST, not by listing its
  folder again. A poll of 500 files in a folder of 10,000 reads the folder once. An MLST that
  fails for another reason than the connection (a 5xx, a reply that does not parse, one
  without the file's time) is answered by a listing of the folder, as without MLST.
- **A slow or silent partner server for deliveries:**
  - holds at most `deliver.perEndpoint` workers of each replica (2 by default, 16 at most),
    never all of them (two endpoints on one server that no longer answers can: give a mail server
    one endpoint, or `deliver.concurrency` more workers);
  - the jobs beyond stay in the queue, and the workers take those of the other endpoints, in turn
    (#811): 100,000 deliveries that wait for one server cost the others nothing. One that is
    taken all the same, as a slot goes at the same moment, is given back without its attempts
    running out (`deferred` in `libredi_jobs_total`). It waits 5 to 10 seconds at first, then
    longer the longer the endpoint has been full: a tenth of that time, a minute at most, with as
    much again at random;
  - once no slot of the endpoint was freed for 30 minutes, the endpoint is taken as stuck: a job
    that meets it fails as any other for what may pass (next point). An endpoint that is slow but
    delivers frees its slots, so its jobs only wait, whatever their age.
- **A server that is down for hours** (#664): a delivery that fails for what may pass (a connection
  refused or cut, a 5xx, a disk full) is tried again for `deliver.retryFor` after its job was sent,
  24 hours by default and 7 days at most:
  - it waits a fifth of the time it has failed for, 2 seconds at least and 5 minutes at most, and as
    much again at random, so it goes out within 10 minutes of the server's return or so. The
    receiver of a webhook that answers 408, 429 or 5xx with `Retry-After` is not called before, an
    hour at most;
  - one delivery at a time tries an endpoint that is down, per replica, with one connection. The
    others wait until it is over, 30 seconds at least, without a connection of their own, so a
    thousand messages cost a server that comes back no more than one does. An endpoint is down once
    a delivery failed for what may pass, or ran for 15 minutes without an end, and answers again once
    one went through or was refused for good;
  - at most half of the workers try endpoints that are down, so that servers that hang leave the
    others to the partners that answer;
  - a webhook's receiver that answers 5xx may refuse that file only, such as an ERP that fails on the
    invoices and takes the orders: each delivery has a try of its own before it waits for the others;
  - the alert `LibrediDeliveriesFailing` fires once nothing went through for three hours: long before
    the messages fail;
  - after that time, it has five more tries, then the message is `failed` with the code of the last
    one: `UNREACHABLE` most often. When the endpoint has been down for 30 minutes or more, the
    deliveries past that time end together instead, without a try each.

  What cannot pass fails at once: another file under the same name (`CONFLICT`), a login refused
  (`AUTHENTICATION_FAILED`), a file refused (`REJECTED`), a destination that is not allowed
  (`DESTINATION_FORBIDDEN`).

  One poll runs at a time per endpoint, under its lease.
- **A delivery** is bounded by the job's timeout (15 minutes), its attempt by the endpoint's
  `timeout` while idle: nothing read or written either way, for a webhook too. A mail may take
  longer: a second more for each 100 KiB, and 10 minutes for the last answer of its server
  ([files out](#files-out)). A webhook that reads the file and does not confirm it gets it again,
  under the same `Idempotency-Key`; once it has confirmed it, nothing that goes wrong on the
  connection sends it again. A mail without that answer is not sent again.
- **A file that takes longer than a poll** (10 minutes) goes last in the next one, so that it holds
  no other back, and is set aside after as many failures as another. SFTP downloads ask for 1 MiB at
  a time, so the distance of a server does not bound them.
- **A server that hangs:** the connection is closed at the limit of the poll or the delivery,
  without waiting for the server, and the lease is free for another replica.
- **An answer a library cannot parse** is the failure of its endpoint, or of its delivery (`PANIC` in
  the log), never of the service.
- **An FTP server without MLST** is asked for the size and the time of each file (SIZE, MDTM), not
  for its folder again. Its data connections go to the address of its control connection, whatever
  address it answers, so an endpoint the [egress policy](#outbound-destinations) allows by its name
  works (#676).
- **PostgreSQL that stops answering** with its connections open holds nothing either:
  - each statement of the delivery queue ends within a third of the lease of a job (10 s), and
    the connectors take and give back jobs again once it answers;
  - a replica that stops waits for it a second for a claim under way, and a second, past the grace
    period of the deliveries (10 s), to give its jobs back, all at once; then it leaves them to their
    leases: the log line `jobs stopped` counts them (`left`). A file that has left has four seconds
    more to hear from its destination, and a mail three more to end (`completing` counts those that
    did not);
  - a delivery whose lease could not be renewed for its whole length (30 s) is cancelled, since
    another replica may have the job by then, and runs again. One that was sent and waits for
    its completion is not: it is completed with its claim once PostgreSQL answers. Nor is a mail
    that waits for the last answer of its server: no other replica sends it.
- **A file written again under the same name** while the intake records it, on a partner's
  server or in a drop folder, is another file: it stays where it is, and is taken once stable. In
  the marker mode, the connectors remove the marker that announced the first file, unless it was
  written again too: the second file waits for its own marker (`scan failed` says so once). That
  holds once the api has recorded the first file. An ERP that may export again before that, such as
  while the api is down, removes the marker before it writes the file again (#987).

`services/connectors/internal/outages/outages_test.go` puts every transport in front of a server that
refuses, says nothing, answers something else, resets, or sends a byte now and then for ever: each
call ends in its time, and leaves no goroutine behind.
`services/connectors/internal/remote/resilience_test.go` cuts the network in front of the
SFTP and FTPS test servers, before, during and after the connection, and in the middle of a
download or an upload. The `*fault_test.go` files serve FTP, IMAP, SMTP and webhook servers
that cut a transfer, lie about its size or never confirm it, and `internal/jobs/stall_test.go`
cuts the network in front of a real PostgreSQL. `scripts/test-connectors-resilience.sh` does
the same with real partner servers in containers.

## Observability

The connectors follow the conventions of the TypeScript services (`docs/observability.md`):

- **Logs**: one JSON object per line, `time`, `level`, `msg` and `service` first, then
  `traceId`, `spanId`, `messageId` and `correlationId` for the work of a job (read from its
  envelope) or of a received file (a new trace). `LOG_LEVEL` is `debug`, `info` (default),
  `warn` or `error`. An error is logged by its kind only (`errorName`, `errorCode`); its
  text, which can quote a partner's file or answer, is written at the debug level only.
- **Traces**: a job continues the trace of its `traceparent`; the `transport.result` it
  sends carries a span of the same trace; a received file starts a trace, sent to the
  intake as a `traceparent` header.
- **Metrics**: set `METRICS_PORT` and `GET /metrics` answers there, in the Prometheus text
  format, on a port of its own.

| Metric | Type | Labels |
| --- | --- | --- |
| `libredi_jobs_total` | counter | `queue`, `type`, `outcome` (`succeeded`, `retried`, `deferred`, `dead_lettered`) |
| `libredi_job_duration_seconds` | histogram | `queue`, `type` |
| `libredi_job_wait_seconds` | histogram | `queue`, `type` |
| `libredi_queue_depth` | gauge | `queue`: jobs ready to be taken (read every 15 s) |
| `libredi_queue_oldest_message_age_seconds` | gauge | `queue`: how long the one ready the longest has waited |
| `libredi_connector_files_received_total` | counter | `endpoint`, `environment` |
| `libredi_connector_files_delivered_total` | counter | `endpoint`, `environment` |
| `libredi_connector_delivery_errors_total` | counter | `endpoint`, `environment`: each attempt that failed (alert `LibrediDeliveriesFailing`) |
| `libredi_connector_last_poll_timestamp_seconds` | gauge | `endpoint`, `environment`: the last poll that went through its whole listing, or the start (alert `LibrediEndpointNotPolled`) |
| `libredi_connector_last_clean_poll_timestamp_seconds` | gauge | `endpoint`, `environment`: the last one in which no file failed (alert `LibrediEndpointFilesFailing`) |
| `libredi_connector_poll_interval_seconds` | gauge | `endpoint`, `environment` |
| `libredi_connector_poll_errors_total` | counter | `endpoint`, `environment` |
| `libredi_connector_files_too_large_total` | counter | `endpoint`, `environment` (alert `LibrediFilesSetAside`) |
| `libredi_connector_files_changing` | gauge | `endpoint`, `environment`: files that changed at every poll for an hour or more, and ten polls, so that they are not taken. Each replica counts from its own polls: read the `max` of them |
| `libredi_connector_files_quarantined_total` | counter | `endpoint`, `environment`, `code` (`FAILED`, `REFUSED`, `TOO_LARGE`, `MAIL`, and `DAMAGED` over AS2; alert `LibrediFilesSetAside`) |
| `libredi_connector_mails_refused_total` | counter | `endpoint`, `environment`, `reason` ([files in](#files-in); alert `LibrediMailsRefused` on any but `sender_not_allowed`) |
| `libredi_connector_mails_own_results_let_in_total` | counter | `endpoint`, `environment`: mails read that came with an `Authentication-Results` header of the mail server's own id ([files in](#files-in)) |
| `libredi_connector_certificate_expiry_timestamp_seconds` | gauge | `endpoint`, `environment`: when the certificate expires, as the last check that reached the server read (alert `LibrediCertificateExpiring`) |
| `libredi_connector_certificate_days_left` | gauge | `endpoint`, `environment`: the days that were left at that check |
| `libredi_connector_endpoint_untrusted` | gauge | `endpoint`, `environment` (1 while its host key or certificate is refused) |
| `libredi_connector_shadow_mode` | gauge | 1 in [shadow mode](#shadow-mode), 0 otherwise |
| `libredi_connector_endpoint_disabled` | gauge | `endpoint`, `environment`: 1 for an endpoint left off at start, or whose server refuses the connectors, which try it again every hour (alert `LibrediEndpointDisabled`) |
| `libredi_connector_intake_refusals_total` | counter | `endpoint`, `environment`: files left at their source, at each poll, because the api refused the connectors rather than the file (alert `LibrediIntakeRefused`) |
| `libredi_connector_last_intake_refusal_timestamp_seconds` | gauge | `endpoint`, `environment`: when it last did |
| `libredi_connector_intake_turned_off_total` | counter | `endpoint`, `environment`: files left at their source, at each poll, because an administrator turned the endpoint or its partner off in the api (no alert) |
| `libredi_sftp_gateway_uploads_total` | counter | `outcome` (`recorded`, `refused`, `unnamed`, `failed`, `crowded`, `denied`, `invalid`, `skipped`): the calls of the hook ([many uploads at once](sftp-gateway.md#from-an-upload-to-a-libredi-message)) |
| `libredi_sftp_gateway_swept_total` | counter | `outcome` (`recorded`, `rejected`, `failed`) |
| `libredi_sftp_gateway_waiting_files` | gauge | none: the files that wait to be sent again after the last sweep, of the users the sweeper looks at; 0 on the replicas that do not sweep |
| `libredi_sftp_gateway_oldest_waiting_seconds` | gauge | none: the age of the oldest of them, 0 when none waits |
| `libredi_sftp_gateway_last_sweep_timestamp_seconds`, `libredi_sftp_gateway_last_clean_sweep_timestamp_seconds`, `libredi_sftp_gateway_sweep_interval_seconds` | gauge | none: the last sweep that read a user's folder, the last without an error (alerts `LibrediSftpGatewayFailing`, `LibrediSftpGatewayFilesLeft`) |
| `libredi_sftp_gateway_files_left` | gauge | none: files in an `in/` folder for more than a day (alert `LibrediSftpGatewayFilesLeft`) |
| `libredi_sftp_gateway_sweep_errors_total` | counter | none |
| `libredi_sftp_gateway_unswept_users` | gauge | none: the users the sweeper cannot look at, SFTPGo refusing it or having no `in/` of theirs (alert `LibrediSftpGatewayUsersNotSwept`) |
| `libredi_as2_endpoint_ready` | gauge | `endpoint`, `environment`: 0 for an AS2 endpoint the gateway was not given (alert `LibrediAs2EndpointNotReady`) |
| `libredi_as2_certificate_days_left` | gauge | `as2_id`, `environment`: the current certificate of an identifier in use, from 90 days before its end, negative after (alerts `LibrediAs2CertificateExpiring`, `LibrediAs2CertificateEnding`) |
| `libredi_as2_oldest_file_age_seconds` | gauge | `direction` (`to_send`, `received`): the folders shared with the AS2 gateway (alert `LibrediAs2FilesWaiting`) |
| `libredi_as2_configuration_errors_total` | counter | none: the configuration of the AS2 gateway could not be read or written |
| `process_uptime_seconds`, `process_resident_memory_bytes`, `go_goroutines`, `go_heap_inuse_bytes` | gauge | |

`endpoint` is the name from the configuration, never a value a partner sends, and always goes with
its environment, as a name may be used in both. Their
series exist from the start, at zero, so that an alert sees the first error. A job type that does not
match the envelope's pattern is counted as `unknown`. A metric by endpoint keeps every endpoint of the
configuration (500 partners, in and out, are 15,000 series and 1.5 MB a reading); any other keeps at
most 1000 label sets and counts the others in `libredi_metric_series_dropped_total`.

## Testing an endpoint

The console's "test the connection" button goes through the api, which calls the
connectors' `POST /v1/endpoints/test` ([contract](../contracts/openapi/connectors.yaml)) on
the internal network, with the deployment's shared service secret as a bearer token: set
`CONNECTORS_API_SECRET`, or `CONNECTORS_API_SECRET_FILE` for a mounted secret, in both
services. Without it, the route refuses every call.

The request is the endpoint's kind and settings, secrets by reference, plus `write` to
also check the right to write, and `endpointId` (the api's id) when a secret is `stored`.
The connectors run the steps a transfer would, and stop at the first failure: `dns`, `tcp`,
then `tls` (certificate trusted, its expiry and days left) or `ssh-host-key` (the
fingerprint presented, against the pinned one),
`authentication`, `list` (the number of files, never their names), and `write` (a
`.libredi-test-*` file created then removed). Each step has its duration and, when it
fails, a code and a generic message; the whole test takes at most 10 seconds. Webhook
endpoints are only checked up to TLS: a test request would reach the ERP as a delivery.
The SFTP gateway's folders and AS2 cannot be tested from the connectors.

The request comes from the api, but the connectors do not trust the paths in it: every
file it names (a secret by `file`, a `caFile`, a `knownHostsFile`) and the folder of a
`local-folder` test must lie under one of `connectionTest.allowedDirs`, once the symbolic
links are resolved (`/run/secrets` only, without the setting). Anything else is refused
with a 400 that is the same whether the path exists or not, so that a request can neither
read a file elsewhere on the host nor learn that it exists. A link inside an allowed
folder that points outside is refused too, and so is a path with ".." anywhere in it.

A secret by environment variable (`{"env": "NAME"}`) or by file (`{"file": "/run/secrets/x"}`)
that an endpoint of the loaded configuration uses is read only for a test of that endpoint: the
request names the endpoint's `id` (the api always does) and connects where, and as, it does,
with the same kind, host, port and user, the same TLS mode and CA file, and for SFTP the same
host key settings. Testing an existing endpoint needs no setting, and a test cannot send its
secret anywhere else. The configuration holds the endpoints of every environment, and an id
belongs to one: a test uses the secrets of its own endpoint, never those of another endpoint
that connects to the same place, in its environment or another. An endpoint without an `id`
cannot be tested with its secrets. A file is the same under any of its names, compared when
the test runs: another spelling, a link, a hard link or another mount of it. The drop folder of
a `folder` endpoint is listed, and written to, only by a test of that endpoint. A variable no
endpoint uses is read if it starts with one of `connectionTest.allowedEnvPrefixes` (none by
default), to test an endpoint before it is configured, for example `["LIBREDI_ENDPOINT_"]`:
give the prefixes to such variables only.

The secrets of the service itself are always refused, whatever the lists say: the variables
`LIBREDI_DATABASE_URL`, `DATABASE_URL`, `PG*`, `CONNECTORS_API_SECRET*`, `LIBREDI_MASTER_KEYS*` and
`LIBREDI_SEAL*` (the sealing keys), the file of `CONNECTORS_API_SECRET_FILE`, and every variable or
file the configuration names outside its endpoints (the intake token, the SFTP gateway's credentials
and its sweeper's API key, the database). Without this, a request could send the database URL or the
service secret, as a password, to a server it names. A refused variable is never read; the 400 is
the same whether it is set or not, and no value is ever logged.

A stored secret (`{"stored": "password"}`) lets the console test an endpoint without ever
seeing its password, but a request must not be able to send it elsewhere. It is opened only if
the request has an `endpointId` and the connectors' configuration has an endpoint with that `id`,
and only if the request reaches that endpoint the way the configuration does: the same kind,
host (ASCII, case and a final dot aside) and port, the same user, the same TLS mode and CA file,
and for SFTP the same pinned host key settings (for a webhook, the same scheme too), so that a
request cannot turn TLS off or pin another key. Anything else is a 400 with the same generic
text, so a caller cannot send a stored password to a server of its choice, nor learn which
endpoints and fields exist. A secret that is not stored for that field, or does not open, is the
step `authentication` failing with `SECRET_UNAVAILABLE`. Without `LIBREDI_SEAL_PRIVATE_KEYS` and
`database`, every request with a stored secret is refused.

## Stopping

On `SIGTERM` the service stops polling, lets running jobs finish for 10 seconds, gives the others
back to the queue for another replica, and ends: within 18 seconds, where `compose.yaml` allows 20.
A delivery whose file has left has 4 seconds more to hear from its destination
([what happens then](operations.md#stopping-and-starting)).

## Not there yet

- S3 archives: the Go side reads and writes the filesystem layout only.
