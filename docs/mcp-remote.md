# Remote MCP server

The `mcp` service lets an AI assistant read a running Libredi instance: its messages, partners and
flows, with an API token. It is the remote counterpart of the [local MCP server](mcp-local.md),
which works on files on your computer. Like it, it only reads, or tries things in a test
environment (a sample file, a mapping on an input) without keeping anything. The one thing it
keeps is a partner's specification or sample that you give it, in a test environment, until you
delete it. Nothing is sent, replayed or promoted, and nothing runs in production.

## Connect

The service speaks MCP over Streamable HTTP at `/mcp/` behind the reverse proxy, for example
`https://edi.example.com/mcp/`. Every request carries a Libredi API token:

```text
Authorization: Bearer libredi_<id>_<secret>
```

Create a token for the assistant with the least role it needs (`viewer` for the tools that read
messages, partners and flows; `operator` of the test environment for `validate_sample`,
`run_mapping` and the specifications: the [permissions](permissions.md) of each tool), for test
only unless it must read production, and with an expiry (`POST /api/tokens`, see
[Development](development.md)). Revoke it when the assistant no longer needs it.

- A request without a token, or with one the api does not know, gets HTTP 401 with
  `WWW-Authenticate: Bearer`. The service checks the token before it reads the request.
- The service passes the token on to the api for every call: **the api's roles decide** what the
  assistant may read. It keeps no credential of its own.
- It is stateless: each request gets a fresh MCP server, so any number of `mcp` replicas can serve
  one assistant (`docker compose up --scale mcp=3`).
- It takes the methods of Streamable HTTP, `GET`, `POST` and `DELETE`; any other gets 405,
  `OPTIONS` included: it answers no CORS preflight, so a page of another origin cannot call it. A
  request it cannot finish (a client that leaves in the middle of its request) is closed and
  logged, and the service goes on serving the others.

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
| `validate_sample` | `content` (the file as text, or base64 with `encoding: "base64"`, 1 MiB at most: a request of the MCP server, and of the proxy before it, is 1.5 MiB at most, which the base64 of 1 MiB fits in; a text full of characters that JSON escapes may not), optionally `overrides` (names of partner overrides) and `environment` (`test` by default) | The verdict, the counts and the first 100 issues of the validator, with code, line, column, segment, expected, found and how to fix. Needs the operator role; production is refused. |
| `run_mapping` | `mappingId`, `version`, `input`, optionally `environment` (`test` by default) | The output of that mapping version on the input, or the code, field and message of what stopped it (a `TIMEOUT` for an expression that never ends). Needs the operator role; production is refused. |
| `ingest_specification` | `name`, `content` (the text of a specification, pages separated by form feeds, or a sample as text or base64 with `encoding`), optionally `kind` (`specification` by default, or `sample`), `partnerId`, `environment` (`test` by default) | Keeps it, as given, in the environment, for this connection's assistant to read back; its id, size and SHA-256. A call is 1 MiB at most, JSON included: about 700 KB of text or of a sample in base64. Needs the operator role; production is refused. |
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
reached, and then in how long to call the tool again. A call that a moment's trouble stopped was
made again already ([when a call to the api fails](operations.md#when-a-call-to-the-api-fails)).

Every call a tool makes to the api is recorded in the api's audit log, under the assistant's token:
the service marks it (`Libredi-Client: mcp`, `Libredi-Mcp-Tool: <tool>`) and the api records the
route, its short parameters, the tool and the status. Nothing is written to the log but by the api.
Administrators see them on the console's Audit log page, or with `GET /api/audit?via=mcp`.

## Limits

- The service passes on to the api the address of each client, as the reverse proxy found it: the
  api's limit per address (`LIBREDI_API_REQUESTS_PER_MINUTE`) counts each client of the service on
  its own, not the service as one client.
- A token may make 300 tool calls a minute, and every request counts against the api's limit per
  token (`LIBREDI_API_REQUESTS_PER_MINUTE_PER_TOKEN`). Beyond, a tool answers an error with the
  api's explanation, and a request the api limits before the tools gets 429 with the api's
  `Retry-After`.
- The service remembers for 30 seconds a token the api refused, and refuses it again without asking
  the api; a client that retries a revoked token is checked once every 30 seconds. At most 20
  tokens it does not know of one address reach the api in a minute, however many come at once;
  beyond, and once the api refused 20 of them, the address gets 429 until the minute is over. A
  token the api accepted in the last hour still passes (the api checks it on every call), so the
  users of an office are not stopped by made-up tokens from the same address; what does not even
  have the form of a token is refused without asking the api, and does not count. The service
  counts an IPv6 address by its /56, as the reverse proxy does.
- It believes the address of a client (`X-Forwarded-For`) only from the forwarders named in
  `LIBREDI_TRUSTED_FORWARDERS` (in `compose.yaml`, the proxies), and the api only from the proxies
  and the MCP server: no other service of the private networks chooses the address a client is
  counted by.

## A partner's specification and samples

To draft a flow from a partner's guide, the assistant keeps its text and sample files in a test
environment with `ingest_specification` (#143, [ADR 8](adr/0008-mcp-scope.md)). They are tenant
data, and the api treats them as such:

- **Kept as given, behind the api's roles**: operators of the environment only, as its messages
  and files are. They are not sealed: the api holds no key that opens what it seals (#509), and
  they are read back through it. The encrypted volumes and backups protect them at rest
  ([threat model](threat-model.md)).
- **Per environment, test only**: production refuses them (409), and a token sees those of its
  environments only.
- **Sent nowhere**: Libredi calls no model. The content goes back only to the caller, through the
  api (`GET /environments/{environment}/specifications/{id}`) or this server, to the assistant the
  user chose: the user's own model and key.
- **Deleted** with `delete_specification` (or `DELETE` on the api): the row and its content go,
  and they go with their partner too. The audit log keeps that it existed (name, size, SHA-256),
  and backups taken before keep a copy until they expire.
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
| `LIBREDI_TRUSTED_FORWARDERS` | empty: the private networks and this host | Who may say the address of a client in `X-Forwarded-For`: host names (resolved every 15 seconds, all their addresses; an address a name no longer gives is believed one more minute), addresses or networks, separated by commas. `compose.yaml` sets `proxy,proxy-tls`. The names must be this deployment's alone: do not attach a network of another project with containers of the same names. |
| `PORT` | `8080` | The port of the service, as for every service. |
