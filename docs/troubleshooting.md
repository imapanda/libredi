# Troubleshooting

What to do when something goes wrong, starting from what you see:
[installing](#installing), [checking a file](#libredi-inspect-checking-an-edifact-file) and
[testing a mapping](#libredi-test-testing-a-mapping) on the command line, the
[local MCP server](#local-mcp-server), the [Compose stack](#the-compose-stack), and on a running
installation: [a service that does not start](#a-service-that-does-not-start),
[a message that failed](#a-message-that-failed), [a delivery that failed](#a-delivery-that-failed),
[a file that never became a message](#a-file-that-never-became-a-message) and
[the connection test](#the-connection-test-of-an-endpoint). An alert has its entry in the
[runbook](runbook.md). For the meaning of every validation code, see the
[catalogue of validation errors](validation-errors.md); for the limits of the mapping sandbox, the
[mapping runner](../packages/mapping/README.md#what-a-mapping-cannot-do).

## Installing

| You see | Cause | Fix |
| --- | --- | --- |
| `ERR_PNPM_UNSUPPORTED_ENGINE` on `pnpm install` | Another major version of Node.js or pnpm than the pinned ones (`engine-strict`) | Install Node.js 26.15.1 and pnpm 12.15.0, as `.nvmrc` and `package.json` pin them ([development](development.md#prerequisites)) |
| `sh: tsc: not found`, `vitest: not found` | The install stopped before the end | Fix the error of `pnpm install` and run it again |
| A dependency newer than a week is not installed | `minimumReleaseAge`: pnpm ignores versions published less than 7 days ago | Wait, or pin the older version; this cooldown is a protection, not a fault |
| `required variable LIBREDI_UID is missing a value: LIBREDI_UID is missing from .env, run scripts/init-env.sh`, or the same for `LIBREDI_API_DB_PASSWORD` and the other passwords, when starting Compose | No `.env` (Compose stops at the first required variable it reads), or a `.env` from before the login roles of the services | `scripts/init-env.sh` |
| `install: cannot talk to Docker` | Docker is not running, or your user may not use it | `sudo systemctl start docker`; `sudo usermod -aG docker $USER`, then log in again |
| `install: Docker Compose 2.x is too old` | The Compose of your distribution's packages | Install Docker Engine and its Compose plugin from Docker's own repository |
| `install: ... exists and is not a Libredi installation` | `--dir` names a folder that holds something else | Choose another `--dir` |
| `install: Libredi vX (release) is installed in ...` | Another version is installed there | `--upgrade`, with `--backup-recipients` ([install](install.md#upgrades)) |
| `install: --upgrade backs up first, encrypted` | No key to encrypt the backup to | `--backup-recipients <file>` ([backup](backup.md)), or `--backup-plaintext` |
| `install: the project ... already runs on this machine` | Another installation, in another folder, has the same Compose project | `--project <name>` for the second one ([install](install.md#the-stack-with-docker-compose)) |
| `install: the volume ... holds the database of an earlier installation` | Its `.env`, with the passwords of that database, is not in the folder | Put the kept `.env` and `config/` in the folder ([disaster recovery](disaster-recovery.md)); remove the volume only if nothing of it is needed |
| `install: the database has the migration N, and ... knows them up to M` | An older version, on the database of a newer one | Restore a backup of the older version first ([rolling back](upgrades.md#rolling-back)) |
| `install: cannot pull the images X.Y.Z` | No outbound HTTPS to `ghcr.io`, or no such release | Check the network and the [releases](https://github.com/imapanda/libredi/releases) |
| `install: could not check that ... is signed by ...` | No outbound HTTPS to `ghcr.io` or `*.sigstore.dev`, or a file or an image that we did not make: the lines above say which | Open the network and run it again. If the network is open, install nothing and [report it](../SECURITY.md) ([signatures](install.md#signatures)) |
| `libredi-migrate: services of the version before are still connected` | An upgrade was started without stopping the services; the database has not changed | `docker compose stop api worker connectors`, then start again ([upgrades](upgrades.md#why-the-services-stop)) |
| `libredi-migrate: a newer release has migrated this database` | An older version was started on the database of a newer one | Start the newer version again, or [roll back](upgrades.md#rolling-back) |
| `install: the stack did not start` | A service is not healthy | `docker compose ps`, then `docker compose logs <service>`; `migrate` first |
| `skipped: the bootstrap token is used up or expired` | It was used, or is older than 24 hours | `scripts/new-admin-token.sh`, `docker compose up --detach api`, run `install.sh` again |
| No certificate: `docker compose logs proxy-tls` shows a failed challenge | The DNS record does not point to the machine, or port 80 is closed | Fix the record or the firewall ([install](install.md#dns-and-https)); Let's Encrypt limits retries |

## `libredi inspect` (checking an EDIFACT file)

Exit status 0: no error; 1: the file has errors; 2: the command line is wrong; 3: a file, a
registry or a document of overrides cannot be read or is not valid; 4: anything else.

| You see | Cause | Fix |
| --- | --- | --- |
| `No registry: only the file and its envelopes were checked` | No `--registry`: there is no default one | Build the registry of your directories once ([registry generator](registry-generator.md)) and give its folder with `--registry` |
| `MESSAGE_NOT_CHECKED` warning | The registries given do not describe the directory of the message (`D.96A`, `D.01B`...) | Build and give the registry of that directory |
| Exit status 3 naming a registry | Not a registry of `contracts/registry`, two registries for one directory, or a file that is not JSON | Give the folder `libredi registry build` wrote, or one file per directory |
| Exit status 3 naming overrides | The document does not follow `contracts/overrides`, or names what the registry does not have | Read the problems shown (up to three) and [Partner overrides](partner-overrides.md) |
| `INVALID_CHARACTER` | A character the character set of UNB does not allow: lowercase in UNOA, an accent in UNOA or UNOB, broken UTF-8 in UNOW | Ask the partner which character set it sends, and check that UNB says the same (UNOC for accents in ISO 8859-1, UNOW for UTF-8) |
| `SUSPECT_ENCODING` warning, and `Ã©` where an `é` should be | The file is in UTF-8 and its UNB names UNOC | Ask the partner to write the file in ISO 8859-1, or to name UNOW |
| `UNNEEDED_RELEASE_CHARACTER` warning | A `?` in a text that the partner does not double: it is left out of the value | Ask the partner to write `??` for a question mark |
| `UNEXPECTED_END_OF_FILE` | The file is cut off | Get the whole file again: a transfer stopped, or a mail client cut it |
| `UNT_COUNT_MISMATCH`, `UNZ_COUNT_MISMATCH` | A count in the trailer is wrong | A tool of the partner counts wrongly; their hint says how to count |
| `UNZ_REFERENCE_MISMATCH`, `UNT_REFERENCE_MISMATCH` | The trailer does not close what the header opened | The partner's software reuses or mixes references |
| `UNKNOWN_CODE` that the partner uses on purpose | The partner adds codes of its own | Allow them in the partner's [overrides](partner-overrides.md), not in the registry |
| Strange characters in the output of the terminal | A value that holds control characters | They are shown as `?` on purpose, so that a file cannot act on your terminal; `--json` gives the exact value |

## `libredi test` (testing a mapping)

Exit status 0: every fixture passes; 1: a fixture fails; 2: the command line is wrong; 3: the
mapping cannot be read, is not YAML, does not follow its schema, or has an expression that does
not parse or calls an unavailable function; 4: anything else.

| You see | Cause | Fix |
| --- | --- | --- |
| `not a valid mapping: ...` | The file does not follow `mapping.schema.json`; the message names the place | Start the file with `# yaml-language-server: $schema=...` so that your editor shows the problem as you type |
| `INVALID_MAPPING` | A field has both an expression and fields, or neither, or a lookup table holds something else than text | The message names the field |
| `INVALID_EXPRESSION` | An expression is not valid JSONata | The caret points at the character; a quote or a bracket is often missing |
| `UNAVAILABLE_FUNCTION` | `$eval`, `$now`, `$millis`, `$random` or `$shuffle` | A mapping must depend on its input alone: pass a date in through the input |
| `EXPRESSION_FAILED` | An expression failed: `$error`, `$number` of something that is not a number, a function given a wrong value | The message says what was read, what it gave and what to write instead; [each reason](validation-errors.md#errors-of-a-mapping) is explained |
| `TIMEOUT`, `TOO_DEEP`, `TOO_LONG`, `OUT_OF_MEMORY` | A limit of the sandbox | A recursion without end, a range such as `[1..n]` with a huge `n`, a string built in a loop; rewrite the expression |
| `lines[1]: missing, expected ...` | The output has nothing where the fixture expects a value | The expression gave nothing: a wrong path, a qualifier that does not match, a hyphen without backticks (`` `order-number` ``) |
| `... not expected, got ...` | The output has a value the fixture does not expect | Update the fixture if the value is right, or filter the expression |
| `expected "10", got 10` | A number where the target is text, or the other way round | Canonical amounts and quantities are text: do not use `$number` there |
| A lookup never matches | YAML read a key as a number (`01` becomes `1`) | Quote every key and value of a lookup table |
| `FIXTURE_INVALID: input/... is 21, not text` | The input of an inbound EDIFACT mapping holds a number, a boolean or `null`: the reader gives text only | Quote the value (`"21"`), and compare with text in the expression (`c1 = "21"`) |
| `FIXTURE_INVALID: expected.lines[0]...: it is ...` | The canonical side of the fixture (`expected` inbound, `input` outbound) is not a valid canonical document | Give the whole document, with its required properties, and amounts and quantities as text (`"2.50"`) |
| `Low confidence, to review before promotion: ...` | Fields of `low` confidence | Not an error: a person reviews them, then raises or removes the confidence |

## Local MCP server

| You see | Cause | Fix |
| --- | --- | --- |
| The assistant does not list the tools, or says the server failed | Node.js is not 26, or a path in the configuration is relative | Use absolute paths, and the absolute path of Node.js 26 in Claude Desktop ([local MCP server](mcp-local.md)) |
| `... is outside the folders this server may read` | The file is not inside a folder the server was started with | Start the server with that folder, or copy the file into one |
| `... does not exist or cannot be read` | A wrong path, or a relative path that no folder of the server has | Give an absolute path, or one relative to a folder of the server |
| Accents are wrong in a file given as content | Content is read as UTF-8 | Give a file that is not UTF-8 (UNOC is Latin-1) by path |

## The Compose stack

| You see | Cause | Fix |
| --- | --- | --- |
| HTTP 421 Misdirected Request | The host name of the request is not in `LIBREDI_HOSTS` | Add it to `.env` and restart the proxy: `docker compose up --wait` |
| `curl: (7) Failed to connect to 127.0.0.1 port 8080` | The stack is not up, or `LIBREDI_PORT` is another port | `docker compose ps`; check `.env` |
| `port is already allocated` | Another program uses `LIBREDI_PORT` | Choose another port in `.env` |
| A service stays `unhealthy`, or restarts | It failed to start, or what it needs does not answer | [A service that does not start](#a-service-that-does-not-start) |
| A promoted flow, or a new mapping version, takes up to a minute to run | The worker does not hear the database's notifications: `LIBREDI_DATABASE_URL` goes through a pooler in transaction mode, which drops `LISTEN` | Point the worker at PostgreSQL or a pooler in session mode ([worker](../services/worker/README.md#the-flows-it-runs)); until then a change runs within a minute |
| A message fails with `FLOW_NOT_CONFIGURED` | Its flow cannot run as stored: the message says why (no ERP format or destination endpoint, a partner's rule that is not valid, a draft or retired version in production, a disabled flow; or no registry of its directory), or it had none when its file came | For a registry, build it and restart the worker. Else fix the flow in test (`libredi flow import`), promote it, then replay the message ([operations](operations.md#a-failed-message-and-replay)) |
| The same file uploaded again after a fix gives a message in the state `duplicate`, and nothing runs | The api has its content already: a file received again is recorded, never processed twice | Replay the first message: its page in the console, or `POST /environments/<environment>/messages/<id>/replay` ([operations](operations.md#a-failed-message-and-replay)) |
| Files wait at their source or in a partner's `in/`, and the connectors' log has `INTAKE_TOKEN_REFUSED` or `INTAKE_REFUSED` | The api refuses the connectors: their token expired or was revoked, or `connectors.json` names an endpoint or a partner the api does not have | [LibrediIntakeRefused](runbook.md#librediintakerefused): the files are taken once it is fixed |
| The database password was lost | `.env` was deleted after the first start | The data volume keeps the old password: restore `.env` from the copy kept apart (it is never in a backup, [backup](backup.md)), or start again with `docker compose down --volumes` (which deletes the data) |

## A service that does not start

`docker compose ps` shows it `unhealthy`, `restarting`, `exited` or never started, and
`docker compose logs --tail 50 <service>` says why, in its last lines.

| You see | Cause | Fix |
| --- | --- | --- |
| `service "migrate" didn't complete successfully`, and the api, the worker and the connectors stay down | They wait for the migrations, which failed | `docker compose logs migrate`. A password that `must be 16 to 128 letters, digits…`: correct it in `.env` ([configuration](install.md#configuration-and-data)). `connection refused`: PostgreSQL first. `was applied, then changed`: files of another version than the database's, take those of your release |
| `the database also has <versions>, from a newer release`, in the log of `migrate` | An older version was started on the database of a newer one | Go back to the newer version, or [roll back](upgrades.md#rolling-back) with its backup |
| The api, the worker or the connectors: `waiting for the database to start` | PostgreSQL is not there yet. They wait for it, 5 minutes at most, then start again | Nothing at a start. If it lasts: `docker compose ps postgres` and `docker compose logs --tail 50 postgres` |
| The api is `unhealthy`, and every call is a 503; or it is `healthy`, and only the calls about a file are | It cannot use its database; or its archive | Its lines `request refused: a dependency is unavailable` name the `dependency` and the `fault` ([failure modes](failure-modes.md#the-api)); then `docker compose ps postgres` and `docker compose logs --tail 50 postgres`. `exhausted` is [no connection left](operations.md#connections), or a full disk |
| worker: one `error` line that names a file or a variable, and it restarts | `config/alerts/alerts.json`, `config/retention/retention.json` or `.env` is not valid | The line says what is wrong: fix it, `docker compose restart worker` |
| worker: `the database cannot be used: the worker stops, and is started again until it can` | PostgreSQL went away | PostgreSQL's logs. The worker goes on by itself once it is back |
| worker: `PostgreSQL has fewer connections free than this replica takes` | Too many replicas for `max_connections` | [Connections](operations.md#connections) |
| connectors: `invalid configuration` | `config/connectors/connectors.json`, whose errors are all in the line | Correct them all, then `docker compose restart connectors` ([connectors](connectors.md)) |
| connectors: `LIBREDI_SEAL_PUBLIC_KEY is not the public key of the current key` | The two halves of the sealing key pair do not match | Replace the line of `.env` with the one that `docker compose run --rm --no-deps connectors seal-public-key` prints, then `docker compose up --detach api connectors` |
| connectors: `cannot start the connectors`, `stored secret "password" (NOT_STORED)` | The endpoint names a secret that nobody stored | Store it in the console (*Endpoints*, *Secrets*), then restart the connectors |
| The same with `MALFORMED` or `UNKNOWN_KEY` | It was sealed by a version before 1.0, or to a private key that is no longer in `LIBREDI_SEAL_PRIVATE_KEYS` | Put the old key back after the new one, or store the secret again ([the sealing keys](operations.md#the-sealing-keys-of-the-secrets)) |
| The same with `OTHER_ENVIRONMENT` | The `id` of the entry is that of an endpoint of the other environment | Give it the id of the endpoint of its own environment |
| connectors: `endpoint disabled`, `SENDER_CHECK_NOT_CONFIGURED` | A mailbox without `authServId`; the other endpoints run | Name the authserv-id of your mail server ([email](install.md#email-and-webhooks)), then restart the connectors |

## A message that failed

Its page in the console gives the code, a sentence and, for an EDIFACT file, the place. A code that
is not here is one of the file: [validation errors](validation-errors.md). **Fix the cause, then
replay the message** from its page: the same file sent again is a `duplicate`, and nothing runs.

| Code | What happened | What to do |
| --- | --- | --- |
| `SENDER_NOT_PARTNER`, `SENDER_AMBIGUOUS` | The sender in the file (UNB) is not an identifier of the partner it came from, or could be two partners' | *Partners*: add the identifier, with its qualifier, or give each partner its own ([details](validation-errors.md#sender_not_partner)) |
| `TEST_IN_PRODUCTION` | The partner marked the interchange as a test (UNB 0035) and sent it to production: the file is not processed | Ask the partner whether it is a test. If the indicator is a mistake, ask for the file again without it ([details](validation-errors.md#test_in_production)) |
| `TOO_MANY_SENDERS` | The interchanges of one file name more than 50 senders: it gathers the files of several companies, and gets no CONTRL | Ask for one file per company, each through its own endpoint ([details](validation-errors.md#too_many_senders)) |
| `FLOW_NOT_CONFIGURED` | The flow cannot run as it is stored; the sentence says what it lacks | [A failed message](operations.md#a-failed-message-and-replay). `The message has no flow`: create or enable the flow, then replay the message, which runs it |
| `MESSAGE_NOT_READ` | The partner's [rules](partner-overrides.md) in the flow make the file valid, and hide an error on something the mapping cannot see | Allow it in the rules (`maxOccurs`) rather than hide the error, or ask the partner to leave it out ([details](validation-errors.md#message_not_read)) |
| `UNEXPECTED_MESSAGE` | The file is valid, and no flow of the partner reads its type and version (an INVOIC, and a flow for the ORDERS only; D.01B for D.96A), or it mixes types | [A flow for that type](starting-flows.md#which-flow-a-file-runs), on the same endpoint, or ask the partner |
| `MISSING_PARTY`, `UNEXPECTED_PARTY` | A message names no expected party, or another one ([expected parties](partner-onboarding.md#7-put-it-in-test-and-promote-it)) | Correct the list of the flow, or ask the partner which party is right |
| `INTERCHANGE_RECEIVED_ALREADY` | The file repeats some interchanges received before, among new ones | [Interchanges received again](operations.md#interchanges-received-again) |
| `MAPPING_FAILED`, and the codes of [`libredi test`](#libredi-test-testing-a-mapping) | The mapping failed on this document, in the field the sentence names. With `CANONICAL_INVALID`, it ran, and the canonical document it gave breaks its schema or the [rules between its fields](../contracts/canonical/README.md#rules-between-fields): a date left as the ERP writes it, totals that are not those of the lines | Add the document to the fixtures, fix the mapping, import it again, promote, then replay. If the file itself is wrong, ask for a corrected one |
| `ERP_FILE_NOT_WRITTEN` | The ERP format requires what the mapping did not give | The mapping, or the format; if the partner left the value out, the partner |
| `ERP_FILE_INVALID`, `ERP_FILE_EMPTY` | Outbound: the file of the ERP does not follow its format, or holds no document | The export of the ERP, which sends a new file |
| `TOO_MANY_DOCUMENTS` | Outbound: one file of the ERP gives more than 10,000 documents | Have the ERP write several files |
| `EINVOICE_NOT_WRITTEN` | The invoice lacks data its format asks for, or its amounts do not add up: the message lists each problem with its code and its place in the canonical invoice | For a missing datum, add it to the `data` of the flow's [e-invoice format](../contracts/erp-formats/README.md#e-invoice), or have the sender put it in the INVOIC; for amounts, ask the sender for a corrected invoice. Then replay the message. [What each code means](../packages/einvoice/README.md#what-is-checked-before-writing) |
| `DOCUMENT_NOT_EDIFACT`, `EDIFACT_NOT_WRITTEN` | Outbound: the mapping gave something that is no EDIFACT message, or the envelope of the flow cannot be written | The mapping (`libredi test`), or `envelope` in the flow. No interchange number was spent |
| `CONTRL_REJECTED` | The partner's CONTRL rejected what was sent; the sentence says why | Fix the mapping or the envelope, then replay: the partner gets a new interchange |
| `CONTRL_NOT_MATCHED` | A CONTRL names an interchange that was not sent to this partner (or that retention removed since), or says the contrary of an earlier one; the sentence says which. Its other answers were applied | Ask the partner which interchange it means, or which of its two answers holds |
| `CONTRL_MIXED` | One file holds CONTRLs and other messages: neither was processed | Ask for the CONTRLs in files of their own, and for the file again without them ([details](validation-errors.md#contrl_mixed)) |
| `CONTRL_NOT_UNDERSTOOD` | The CONTRL does not say accepted, rejected or received of each interchange it names: none of it was applied, as it could be a rejection | Ask the partner what it means, and for a correct one ([details](validation-errors.md#contrl_not_understood)) |
| `CONTRL_NO_PARTNER`, `CONTRL_SENDER_NOT_PARTNER`, `CONTRL_SENDER_AMBIGUOUS` | The CONTRL came through an endpoint of no partner, or its sender is not (only) that partner's | *Endpoints* or *Partners*, as for a file, then replay the CONTRL |
| `NOT_A_CONTRL`, `EMPTY_INTERCHANGE` | Nothing in the file can be read as what it says it is | Ask the partner for the file again |
| `TOO_MANY_INTERCHANGES` | More than 500 interchanges of one file ask for a CONTRL, and the flow sends them: the file is not processed, and gets none | Ask for several files ([details](validation-errors.md#too_many_interchanges)) |
| `TOO_MANY_MESSAGES` | More than 10,000 interchanges, groups and messages in one file | Ask for several files ([details](validation-errors.md#too_many_messages)) |
| `ARCHIVE_FILE_MISSING` | A file of this message is not in the archive, or is damaged there (`ARCHIVE_FILE_DAMAGED`), at three attempts; the others go on | [Get it out of a backup](day-2.md#one-file-out-of-a-backup), replay, and find out why: the disk, or a folder restored by hand |
| `PROCESSING_STOPPED` | A step failed 16 times on this message, over about 50 minutes, or at once on what no retry changes; or what it needs (the translator, the archive) was away for three days. The sentence ends with the reason | Repair it, then replay. Many at once: *Messages*, state `failed`, select, *Replay* ([details](operations.md#a-letter-of-the-workers-pipeline-messages_dlq)) |

The code `UNKNOWN` says that the message failed and that no reason was kept with it: look at the
worker's log of that moment, then replay the message.

## A delivery that failed

The file is ready and did not leave. The message is `failed` with one of these codes, and its
delivery is in the dead-letter queue. **Once the cause is fixed, [send the delivery
again](operations.md#the-dead-letter-queue)**, rather than replay the message: a replay makes a new
file with a new number, and the other side may then get two. A delivery sent again is the same as it
was, its file name included: after a change of the flow or of its ERP format, replay.

| Code | What happened | What to do |
| --- | --- | --- |
| `UNREACHABLE` | The server did not answer for a day (`deliver.retryFor`) | *Endpoints*, *Test the connection*: it says at which step. Then the partner, the firewall, the DNS; then send the delivery again |
| `UNAVAILABLE` | A webhook's server answered for a day that it could not take the file now (HTTP 5xx, 408, 429) | Whoever runs it; then send the delivery again |
| `HOST_KEY_MISMATCH`, `TLS_UNTRUSTED` | The server shows another key than the pinned one, or a certificate that is not trusted or has expired: nothing was sent | Ask the partner, by another channel, before you trust a new one ([a certificate or a host key](operations.md#a-certificate-or-a-host-key)) |
| `FOLDER_MISSING`, `PERMISSION_DENIED`, `DISK_FULL` | The folder of the endpoint is not there, not open to its account, or full | `push.dir` of the endpoint, or whoever runs the server |
| `AUTHENTICATION_FAILED` | The server refused the user, the password or the key of the endpoint | Correct them ([a password or a key](day-2.md#change-a-password-or-a-key-of-a-partners-server)), then send the delivery again |
| `REJECTED` | The server answered and refused this file: a mail or a webhook refused for good; the HTTP status of a webhook is in the sentence | The connectors' log has the cause (`docker compose logs connectors \| grep '"level":"error"'`), and the connection test |
| `UNCONFIRMED` | A mail was sent, and the mail server never said whether it took it: it is not sent again, as it may have arrived | Ask the recipient. If it did not come, send the delivery again |
| `CONFLICT` | Another file has that name at the destination, with other content | Look at both: the connectors never overwrite. Move the one that is there and send the delivery again; or change the file name in the ERP format, and replay |
| `AS2_NOT_READY` | The AS2 gateway was not given the endpoint: a certificate that is missing or has ended, a setting it cannot use | The connectors' log says which ([runbook](runbook.md#libredias2endpointnotready)); [change the certificate](as2-gateway.md#changing-a-certificate) |
| `AS2_REFUSED` | The partner answered that it did not take the message; its reason follows | `decryption-failed`, `authentication-failed`, `integrity-check-failed`: one of the two sides has the wrong certificate. `duplicate-document`: it has the file from an earlier try, so ask it, and send nothing again ([what a message says](as2-gateway.md#what-a-message-says)) |
| `AS2_RECEIPT_INVALID` | The partner's receipt proves nothing: not signed by the partner, or the digest of another content | Ask the partner for its certificate, and whether it changes the files it receives |
| `AS2_NO_RECEIPT` | No receipt came: the partner may have the file | Ask the partner before you send it again |
| `AS2_HTTP_ERROR` | The partner's AS2 server answered with an error | The partner's side; then send the delivery again |
| `AS2_GATEWAY_STOPPED` | The AS2 gateway stopped while it sent, at every attempt: the partner may have the file | `docker compose logs as2-gateway`: its memory, its disk. Sent again, the file has the same Message-ID, by which the partner knows one it has |
| `UNKNOWN_ENDPOINT`, `WRONG_ENVIRONMENT` | `connectors.json` has no endpoint of that name, or only one of the other environment | Add the endpoint, with the `environment` of the message, and restart the connectors |
| `DESTINATION_FORBIDDEN` | The address is inside your network | `egress.allow`, if it is meant ([connectors](connectors.md)) |
| `FILE_UNAVAILABLE` | The file is missing from the archive, or damaged | [Get it out of a backup](day-2.md#one-file-out-of-a-backup), and find out why: the disk, or a folder restored by hand |
| `ARCHIVE_UNAVAILABLE` | The archive did not answer, at any attempt: the file is not known to be lost | The disk or the store of the archive; then send the delivery again |
| `TOO_LARGE` | The mail is larger than the mail server takes | Another way to send it: an SFTP folder, or a larger limit at the server |
| `NOT_TEXT` | A mail endpoint that sends the file as its text got a file that is no UTF-8 text, or too large | Send it as an attachment |
| `WORKER_STOPPED` | The delivery stopped its service, or met a bug (`PANIC` in the log), at every attempt | The connectors' log and memory, then an issue |
| `INVALID_JOB` | The job breaks its contract: services of two versions, or a file name that partners' systems do not keep (`: * ? " < > \|`, a space at the end, more than 200 bytes) | One version for every service; or another file name in the ERP format, and replay |
| `DELIVERY_FAILED` | It failed without a reason | The connectors' log |

## A file that never became a message

The partner says it sent it, and *Messages* does not show it.

| Where it is, or what the connectors log | Cause | Fix |
| --- | --- | --- |
| In the partner's `in/.waiting/` on the SFTP gateway | The call to the connectors failed: their sweeper sends it again within minutes | If it stays: the `error` lines of the connectors, and the next row |
| The codes `INTAKE_TOKEN_REFUSED`, `INTAKE_REFUSED` in the connectors' log | The api refuses the connectors, not the file: their token expired or was revoked, or it does not have the endpoint or the partner that `connectors.json` names. Every file waits where it is | [A new token](day-2.md#rotate-the-connectors-intake-token), or the right name. The files are then taken by themselves |
| The code `INTAKE_TURNED_OFF` in the connectors' log | An administrator turned the endpoint or the partner off: its files wait where they are | Turn it on again: they are then taken by themselves ([what is turned off](operations.md#what-is-turned-off-takes-no-file)) |
| In the partner's `in/` on the gateway | A name that ends in `.tmp`, `.part` or `.filepart` waits for its rename. Another was left there by rules of an earlier version, and the sweeper takes it after 10 minutes | [Load the rules](sftp-gateway.md#files-left-in-in) of this version |
| In `in/.rejected/` on the gateway | It is empty, over what the partner may send, or over 50 MiB | The audit log (`message.refused`), [what a partner may send](operations.md#what-a-partner-may-send); then [move it back](sftp-gateway.md#files-left-in-in) to `in/`, or ask for it in parts |
| `a file set aside`, code `REFUSED` | Over what the partner may send, on a server the connectors poll or in a drop folder | Raise the limit or have it sent in parts, then [release the file](connectors.md#files-that-keep-failing) |
| `a file set aside`, code `FAILED` | The file itself failed 5 times in a row: it cannot be read, or changes while it is read | Ask the partner for it again; or release it |
| `a file set aside`, code `TOO_LARGE`, or `a file over the maximum of its endpoint` | Over `maxFileBytes` of the endpoint (50 MiB) | Raise it, or ask for smaller files |
| `polling paused: the endpoint refuses the connectors` | The server refused the login or the host key: the connectors try again an hour later only, so as not to lock the account | Test the connection, correct it, `docker compose restart connectors` |
| `the folder of an endpoint holds more than one listing may`, or `poll failed`, code `ANSWER_TOO_LONG` | The folder of the server holds more than about 25,000 files: the first are taken, then the others, unless those in front are never to be taken | Move these elsewhere, and have the files processed moved too (`poll.moveTo`, [limits](connectors.md#endpoints)) |
| `mail refused`, code `SENDER_NOT_ALLOWED` | The sender is not in `allowedSenders`. The mail is with the processed ones | Add it, restart the connectors, mark the mail as unread (or move it back) |
| `mail refused`, code `SENDER_NOT_AUTHENTICATED` | Your mail server did not say that the mail passed DMARC (or DKIM), or `authServId` is not its name. The mail is in `errorMailbox`, or marked as read when the endpoint names none | Compare the mail's first `Authentication-Results` header with `authServId` ([email](connectors.md#files-in)) |
| Code `MAIL_NESTED_TOO_DEEP` | The parts of a mail are nested deeper than the connectors read. It went to `errorMailbox` unread, or is marked as read | Ask for the file in a plain mail, as an attachment |
| Code `MAIL_HEADERS_TOO_LONG`, `MAIL_TOO_MANY_PARTS`, `MAIL_MALFORMED`, `MAIL_CHANGED` | The mail has more headers or parts than the connectors read, is not written as a mail is, or its server gave it in two versions. It went to `errorMailbox`, or is marked as read | Ask for the file in a plain mail, as an attachment. For `MAIL_CHANGED`, ask whoever runs the mail server |
| In `data/as2/set-aside/`, for a partner over AS2 | The partner has its receipt, but the file is not the one its message described (`DAMAGED` in the log), or the api refuses it for good (`REFUSED`) | Fix the cause, then [move both halves back](as2-gateway.md#a-file-set-aside) |
| `poll failed`, code `FILE_REFUSED` | The api refused a file of the mail for good. The mail is in `errorMailbox`, or marked as read | As `REFUSED` |
| A `duplicate` in *Messages* | The same file was received before | Nothing, or [replay the first one](operations.md#a-failed-message-and-replay) |

An answer **429** or **503** of the intake is a wait, not a loss: the connectors keep the file and
send it again.

## The connection test of an endpoint

*Endpoints*, *Test the connection* stops at the first step that fails. It tests SFTP and FTP
servers, drop folders, mailboxes and webhooks (to which it posts nothing), from the connectors.

| Step and code | Cause | Fix |
| --- | --- | --- |
| First step, `SHADOW_MODE` | The installation is in [shadow mode](pilot.md): it reaches no endpoint | Nothing during the pilot |
| Name resolution, `DNS_FAILED` | The name does not resolve from the connectors | The name; the DNS of the machine |
| Connection, `CONNECT_FAILED` | Nothing listens there, or a firewall refuses | The port; whether the partner has opened it to your address |
| Connection, `DESTINATION_FORBIDDEN` | The address is inside your network | `egress.allow`, if it is meant |
| Any step, `TIMEOUT` | No answer in time | Often a firewall that drops: the partner |
| Any step, `ANSWER_TOO_LONG` | A folder with more than about 25,000 files, or not a server of this kind | Sort the folder out at its source; the host and the port |
| TLS, `TLS_EXPIRED`, `TLS_UNTRUSTED` | The certificate has ended; or it has an unknown authority or another name | The partner; `caFile` for an authority of its own |
| TLS, `TLS_FAILED` | No TLS there, or another kind | `tls` and the port: 993 and 990 speak TLS at once, 143 and 21 after a command |
| SSH host key, `HOST_KEY_MISMATCH` | The server shows another key than the pinned one | Ask the partner, by another channel, before you change the pin ([a host key](operations.md#a-certificate-or-a-host-key)) |
| SSH host key, `SSH_FAILED` | No common algorithm, or no SSH server on that port | The port; the type of the key in the pin |
| Authentication, `SECRET_UNAVAILABLE` | The secret is not stored, or the connectors may not read its file or variable; also a private key or a `knownHostsFile` they cannot read | Store it, or [give it to the test](connectors.md#testing-an-endpoint) |
| Authentication, `AUTHENTICATION_FAILED` | The user, the password or the key is refused | The partner has the same public key, or password? |
| Folder, `FOLDER_MISSING`, `PERMISSION_DENIED`, `LIST_FAILED` | The folder or the mailbox is not there, or not open to this account | `dir` or `mailbox`; the rights at the server |
| Writing, `WRITE_FAILED` | The test file could not be written, then removed | The right to write **and** to delete; the disk |

`The connectors cannot be reached` and `refused the api's service secret` are about your own
stack: `docker compose ps connectors`, and the same `CONNECTORS_API_SECRET` for both (restart both).

## Still stuck

Search the [issues](https://github.com/imapanda/libredi/issues) and the
[discussions](https://github.com/imapanda/libredi/discussions), and open one with the command, the
exit status and the message. Never attach a real partner file: make an anonymized copy that shows
the problem. A vulnerability goes to the private channel of [SECURITY.md](../SECURITY.md).
