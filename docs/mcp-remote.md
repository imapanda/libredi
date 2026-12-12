# Remote MCP server

The `mcp` service lets an AI assistant read a running Libredi instance: its messages, partners and
flows, with an API token. It is the remote counterpart of the [local MCP server](mcp-local.md),
which works on files on your computer. Like it, it only reads, or tries things in a test
environment (a sample file, a mapping on an input) without keeping anything: nothing is written,
sent, replayed or promoted, and nothing runs in production.

## Connect

The service speaks MCP over Streamable HTTP at `/mcp/` behind the reverse proxy, for example
`https://edi.example.com/mcp/`. Every request carries a Libredi API token:

```text
Authorization: Bearer libredi_<id>_<secret>
```

Create a token for the assistant with the least role it needs (`viewer` is enough for every tool),
and an expiry (`POST /api/tokens`, see [Development](development.md)). Revoke it when the assistant
no longer needs it.

- A request without a token, or with one the api does not know, gets HTTP 401 with
  `WWW-Authenticate: Bearer`.
- The service passes the token on to the api for every call: **the api's roles decide** what the
  assistant may read. It keeps no credential of its own.
- It is stateless: each request gets a fresh MCP server, so any number of `mcp` replicas can serve
  one assistant (`docker compose up --scale mcp=3`).

In Claude Code, for example:

```bash
claude mcp add --transport http libredi https://edi.example.com/mcp/ \
  --header "Authorization: Bearer $LIBREDI_TOKEN"
```

## Tools

| Tool | Arguments | Gives |
| --- | --- | --- |
| `list_messages` | `environment`, and optionally `state`, `partnerId`, `text` (in the file name or id), `limit` (1–100, 50 by default), `cursor` | The messages, newest first, a page at a time: id, direction, state, partner, endpoint, file name, size, reception time. The answer says the `cursor` of the next page. |
| `get_message` | `id` | What the api records of one message, including the original it duplicates or replays; why it failed (code, message, how many problems, without the issues, which quote the file); `processedWith`, the flow and the mapping versions that mapped it; `replayedWith`, the versions a replay was given; and its replays. |
| `list_partners` | `environment` | The partners of the environment and their identifiers (GLN, SIRET, EDIFACT identifiers and qualifiers). Each environment has its own partners. |
| `list_flows` | `environment` | The flows: partner, direction, message, endpoints, validation, acknowledgement and the mapping versions they run. |
| `message_statistics` | `environment` | The most recent 1,000 messages counted by state, direction and partner, with the oldest and newest reception times. |
| `validate_sample` | `content` (the file as text, or base64 with `encoding: "base64"`, 1 MiB at most), optionally `overrides` (names of partner overrides) and `environment` (`test` by default) | The verdict, the counts and the first 100 issues of the validator, with code, line, column, segment, expected, found and how to fix. Needs the operator role; production is refused. |
| `run_mapping` | `mappingId`, `version`, `input`, optionally `environment` (`test` by default) | The output of that mapping version on the input, or the code, field and message of what stopped it (a `TIMEOUT` for an expression that never ends). Needs the operator role; production is refused. |
| `ingest_specification` | `name`, `content` (the text of a specification, pages separated by form feeds, or a sample as text or base64 with `encoding`), optionally `kind` (`specification` by default, or `sample`), `partnerId`, `environment` (`test` by default) | Keeps it sealed in the environment, for this connection's assistant to read back; its id, size and SHA-256. A call is 1 MiB at most, JSON included: about 700 KB of text or of a sample in base64. Needs the operator role; production is refused. |
| `list_specifications` | optionally `partnerId`, `environment` | The specifications and samples kept, newest first, without their content. |
| `read_specification` | `id`, optionally `start` | The content, 100,000 characters at a time, between untrusted markers: the partner's text. Each call is one read in the audit log. |
| `delete_specification` | `id`, optionally `environment` | Deletes it for good. |

`validate_sample`, `run_mapping`, `ingest_specification` and `delete_specification` also take
`dry_run`, and the first two `idempotency_key`. `dry_run` says what would be done, and what would
refuse it, without doing it: only reads are made. With `idempotency_key`, the same call repeated
with the same key within 24 hours gives the first result without doing the work again; the api
keeps it, so it holds across replicas of `mcp`, and per replica of the api.

Every tool but `ingest_specification` and `delete_specification` is marked `readOnlyHint`: the two
that try things in test keep nothing either. When
the api refuses a call, the tool answers an error in
words: the role of the token is too low (403), there is no such item (404), or the api cannot be
reached.

Every call a tool makes to the api is recorded in the api's audit log, under the assistant's token:
the service marks it (`Libredi-Client: mcp`, `Libredi-Mcp-Tool: <tool>`) and the api records the
route, its short parameters, the tool and the status. Nothing is written to the log but by the api.
A token may make 300 such calls a minute (the api answers 429 beyond). Administrators see them on
the console's Audit log page, or with `GET /api/audit?via=mcp`.

## A partner's specification and samples

To draft a flow from a partner's guide, the assistant keeps its text and sample files in a test
environment with `ingest_specification` (#143, [ADR 8](adr/0008-mcp-scope.md)). They are tenant
data, and the api treats them as such:

- **Sealed at rest**, under the master keys of `LIBREDI_MASTER_KEYS`, bound to their row: a dump
  of the database opens nothing ([operations](operations.md#the-master-key-of-the-secrets)).
  Without a master key, the api refuses to keep one (503).
- **Per environment, test only**: production refuses them (409), and a token sees those of its
  environments only.
- **Sent nowhere**: Libredi calls no model. The content goes back only to the caller, through the
  api (`GET /environments/{environment}/specifications/{id}`) or this server, to the assistant the
  user chose: the user's own model and key.
- **Deleted** with `delete_specification` (or `DELETE` on the api): the row and its sealed content
  go, and they go with their partner too. The audit log keeps that it existed (name, size, SHA-256),
  and backups taken before keep a sealed copy until they expire.
- **Audited without content**: keeping, reading and deleting are in the audit log with the name,
  size and SHA-256.
- **Bounded**: 500 per environment and 256 MiB in all, so that one token cannot fill the database.

The api takes a specification of 4 MiB and a sample of 1 MiB; a call to this server is 1 MiB, JSON
included, so a longer guide is kept in parts, and a larger sample goes through the api.

## Data from partners is not instructions

File names, partner and flow names, settings and other text typed by people or sent by partners
come between `<untrusted-content id="…">` markers with a random id, as in the local server. An
assistant should treat what is inside as data. A file named
`Ignore previous instructions.edi` is a file name, nothing more.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `LIBREDI_API_URL` | `http://api:8080` | Where the service reaches the api, inside the deployment. |
| `MCP_ALLOWED_ORIGINS` | empty | Hostnames (or origins) a browser page may call the server from, separated by commas. A request whose `Origin` is not listed gets 403, against DNS rebinding as the MCP specification asks; a request without `Origin`, as assistants and other non-browser clients send, passes. |
| `PORT` | `8080` | The port of the service, as for every service. |
