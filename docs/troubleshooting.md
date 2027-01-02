# Troubleshooting

What to do when something goes wrong with what Libredi can do today: installing, checking an
EDIFACT file, testing a mapping, the local MCP server and the Compose stack. Each entry starts
from what you see. For the meaning of every validation code, see the
[catalogue of validation errors](validation-errors.md); for the limits of the mapping sandbox, the
[mapping runner](../packages/mapping/README.md#what-a-mapping-cannot-do).

On an installation, start with `scripts/diagnose.sh`: it checks the services, the database, the
networks, HTTPS, the SFTP gateway, the endpoints, the disks and the backups, and says what to do about
each thing it finds ([diagnose an installation](operations.md#diagnose-an-installation)). Still stuck:
`scripts/support-bundle.sh` makes an archive you can send to someone who helps you, without your
secrets, your partners' names or their documents ([a support bundle](operations.md#a-support-bundle)).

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
| A service stays `unhealthy` | It cannot reach PostgreSQL, or failed to start | `docker compose logs <service>`: each service logs JSON lines with the reason |
| A promoted flow, or a new mapping version, takes up to a minute to run | The worker does not hear the database's notifications: `LIBREDI_DATABASE_URL` goes through a pooler in transaction mode, which drops `LISTEN` | Point the worker at PostgreSQL or a pooler in session mode ([worker](../services/worker/README.md#the-flows-it-runs)); until then a change runs within a minute |
| A message fails with `EINVOICE_NOT_WRITTEN` | The invoice lacks data its format asks for, or its amounts do not add up: the message lists each problem with its code and its place in the canonical invoice | For a missing datum, add it to the `data` of the flow's [e-invoice format](../contracts/erp-formats/README.md#e-invoice), or have the sender put it in the INVOIC; for amounts, ask the sender for a corrected invoice. Then replay the message. [What each code means](../packages/einvoice/README.md#what-is-checked-before-writing) |
| A message fails with `FLOW_NOT_CONFIGURED` | Its flow cannot run as stored: the message says why (no ERP format or destination endpoint, a draft or retired version in production, a disabled flow) or it had none when its file came | Fix the flow in test (`libredi flow import`), promote it, then replay the message ([operations](operations.md#a-failed-message-and-replay)) |
| The same file uploaded again after a fix gives a message in the state `duplicate`, and nothing runs | The api has its content already: a file received again is recorded, never processed twice | Replay the first message: its page in the console, or `POST /environments/<environment>/messages/<id>/replay` ([operations](operations.md#a-failed-message-and-replay)) |
| Files wait at their source or in a partner's `in/`, and the connectors' log has `INTAKE_TOKEN_REFUSED` or `INTAKE_REFUSED` | The api refuses the connectors: their token expired or was revoked, or `connectors.json` names an endpoint or a partner the api does not have | [LibrediIntakeRefused](runbook.md#librediintakerefused): the files are taken once it is fixed |
| The database password was lost | `.env` was deleted after the first start | The data volume keeps the old password: restore `.env` from the copy kept apart (it is never in a backup, [backup](backup.md)), or start again with `docker compose down --volumes` (which deletes the data) |

## Still stuck

Search the [issues](https://github.com/imapanda/libredi/issues) and the
[discussions](https://github.com/imapanda/libredi/discussions), and open one with the command, the
exit status and the message. Never attach a real partner file: make an anonymized copy that shows
the problem. A vulnerability goes to the private channel of [SECURITY.md](../SECURITY.md).
