# Remote MCP server

The `mcp` service lets an AI assistant do on a running Libredi instance what an operator does, with
an API token: read messages and why they failed, partners, endpoints, flows, mappings and alerts, and
work in a test environment, from a partner's specification to a flow that runs. It is the remote
counterpart of the [local MCP server](mcp-local.md), which works on files on your computer.

**Nothing is changed in production, and nothing is promoted** ([ADR 8](adr/0008-mcp-scope.md)): the
api refuses an assistant's change of production whatever the role of its token, and the promotion of
a flow is a person's decision, in the console. Secrets and API tokens are a person's too.

The api keeps these rules for every call of a **token made for an assistant**, whatever program makes
it, and for every call of this server with any other token. Give the assistant a token made for one:
with another, an assistant that also has a shell could call the api itself, and do all the token may.
What `create_mapping_version` asks of a draft (a confidence, a source, a doubt that stays) is asked
by this server only: a person who reviews a promotion reads the draft whatever wrote it.

Prefer a token **without production**. To read production, or to run `check_promotion`, give another
connection another token: one that reads production and acts in test can also carry a file of
production into test, with `send_test_file`.

## Connect

The service speaks MCP over Streamable HTTP at `/mcp/` behind the reverse proxy, for example
`https://edi.example.com/mcp/`. Every request carries a Libredi API token:

```text
Authorization: Bearer libredi_<id>_<secret>
```

Create a token **for an AI assistant** (the box of the console's API tokens page, or
`"assistant": true` in `POST /api/tokens`) with the least role it needs, for test only unless it must
read production or run `check_promotion`, and with an expiry. Revoke it when the assistant no longer
needs it. It stays an assistant's for its whole life, and the token a rotation gives is one too.

| Role | What the assistant can do with it |
| --- | --- |
| `viewer` | Read messages, partners, endpoints, flows, mappings and alerts, in the environments of the token |
| `operator` | Also try samples and mappings, send test files, replay, acknowledge incidents, keep specifications: in test |
| `admin` | Also create and change partners, endpoints, mappings, flows and alert settings, in test; read the audit log, the tokens and the usage. With production too, `check_promotion` runs, and production still cannot be changed |

`get_connection` tells the assistant what its token allows; [permissions](permissions.md) has the role
of each tool, and every operation of the api that has none, with the reason.

- A request without a token, or with one the api does not know, gets HTTP 401 with
  `WWW-Authenticate: Bearer`. The service checks the token before it reads the request.
- The service passes the token on to the api for every call: **the api's roles decide** what the
  assistant may read. It keeps no credential of its own.
- It is stateless: each request gets a fresh MCP server, so any number of `mcp` replicas can serve
  one assistant (`docker compose up --scale mcp=3`). There is no session to open, keep or close, and
  no stream of news: the tools do not change while the service runs, which it tells its clients.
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

The arguments in bold are required; `environment` is `test` by default for the tools that act.

<!-- mcp-tools: written by services/mcp/src/docs.test.ts -->

| Tool | What it does | Arguments |
| --- | --- | --- |
| `get_connection` | What this connection may do | None |
| `list_tokens` | List the API tokens | `start`, `limit` |
| `list_audit_log` | Read the audit log | `action`, `tokenId`, `environment`, `via`, `limit`, `cursor` |
| `get_usage` | Read the usage counters | `from`, `to`, `start`, `limit` |
| `list_messages` | List messages | **`environment`**, `state`, `partnerId`, `text`, `receivedFrom`, `receivedTo`, `limit`, `cursor` |
| `get_message` | Read a message | **`id`** |
| `get_message_history` | Read what happened to a message | **`id`**, `part`, `start`, `limit` |
| `read_message_file` | Read the file of a message | **`id`**, `sha256`, `start` |
| `message_statistics` | Count messages | **`environment`**, `days` |
| `replay_messages` | Replay messages in test | **`messageIds`**, **`idempotency_key`**, `environment`, `deliverAgain`, `flowId`, `mappings`, `reason`, `dry_run` |
| `send_test_file` | Send a file as a partner, in test | **`partnerId`**, **`fileName`**, **`content`**, `environment`, `encoding`, `idempotency_key`, `dry_run` |
| `list_incidents` | List what waits for a person | **`environment`**, `start`, `limit` |
| `acknowledge_incident` | Say "I am on it" for an incident, in test | **`incident`**, `environment`, `note`, `dry_run` |
| `get_alert_settings` | Read the alert settings | **`environment`** |
| `save_alert_settings` | Change the alert settings of test | `environment`, `failed`, `stuckAfterMinutes`, `acknowledgementWithinMinutes`, `channels`, `dry_run` |
| `send_test_alert` | Send a test alert from test | `environment`, `dry_run` |
| `list_partners` | List partners | **`environment`**, `text`, `start`, `limit` |
| `create_partner` | Create a partner in test | **`name`**, `environment`, `identifiers`, `dry_run` |
| `update_partner` | Change a partner in test | **`id`**, `environment`, `name`, `active`, `identifiers`, `dry_run` |
| `get_partner_numbering` | Read how the interchanges to a partner are numbered | **`environment`**, **`id`** |
| `set_partner_numbering` | Set how the interchanges to a partner are numbered, in test | **`id`**, **`prefix`**, **`width`**, `environment`, `next`, `dry_run` |
| `list_endpoints` | List endpoints | **`environment`**, `text`, `partnerId`, `start`, `limit` |
| `list_as2_certificates` | List AS2 certificates | **`environment`**, `as2Id`, `start`, `limit` |
| `get_endpoint` | Read an endpoint | **`environment`**, **`id`**, `start` |
| `create_endpoint` | Create an endpoint in test | **`name`**, **`kind`**, `environment`, `partnerId`, `settings`, `enabled`, `dry_run` |
| `update_endpoint` | Change an endpoint in test | **`id`**, `environment`, `name`, `settings`, `enabled`, `dry_run` |
| `test_endpoint` | Test the connection to an endpoint, in test | **`id`**, `environment`, `write`, `dry_run` |
| `read_reference` | Read how a mapping is written | `topic` |
| `list_mappings` | List mappings | `text`, `start`, `limit` |
| `list_mapping_versions` | List the versions of a mapping | **`mappingId`**, `limit`, `cursor` |
| `get_mapping_version` | Read a version of a mapping | **`mappingId`**, **`version`**, `start` |
| `create_mapping` | Create a mapping | **`name`**, `dry_run` |
| `create_mapping_version` | Draft a new version of a mapping | **`mappingId`**, **`document`**, `dry_run` |
| `run_mapping` | Run a mapping version in test | **`mappingId`**, **`version`**, **`input`**, `environment`, `idempotency_key`, `dry_run` |
| `list_flows` | List flows | **`environment`**, `text`, `partnerId`, `start`, `limit` |
| `get_flow` | Read a flow | **`environment`**, **`id`**, `start` |
| `create_flow` | Create a flow in test | **`partnerId`**, **`direction`**, **`messageType`**, **`messageVersion`**, **`name`**, **`mappings`**, `environment`, `associationCode`, `sourceEndpointId`, `destinationEndpointId`, `acknowledgement`, `settings`, `enabled`, `dry_run` |
| `update_flow` | Change a flow in test | **`id`**, `environment`, `name`, `sourceEndpointId`, `destinationEndpointId`, `acknowledgement`, `settings`, `enabled`, `mappings`, `dry_run` |
| `check_promotion` | Check whether a flow can be promoted | **`id`**, `environment` |
| `validate_sample` | Validate a sample file in test | **`content`**, `environment`, `encoding`, `overrides`, `idempotency_key`, `dry_run` |
| `ingest_specification` | Keep a partner's specification or sample privately, in test | **`name`**, **`content`**, `environment`, `kind`, `partnerId`, `encoding`, `dry_run` |
| `list_specifications` | List the specifications and samples kept in test | `environment`, `partnerId`, `start`, `limit` |
| `read_specification` | Read a kept specification or sample | **`id`**, `environment`, `start` |
| `delete_specification` | Delete a kept specification or sample | **`id`**, `environment`, `dry_run` |

<!-- mcp-tools end -->

- **A long list comes a page at a time**: the answer says how many there are, and the `start` or the
  `cursor` of the next page. **A long text comes in parts**: `read_message_file` and
  `get_mapping_version` give 50,000 characters at once, `read_specification` 100,000, and say the
  `start` of the next part.
- **`dry_run`** says what would be done, and what would refuse it (the role and the environments of
  the token included), without doing it: only reads are made. Every tool that acts takes it.
- **The same call made twice does no more than one.** Creating a partner, an endpoint, a mapping, a
  version or a flow that is already as asked gives it back. `replay_messages` needs an
  `idempotency_key`, one for each replay decided, so that a retry never delivers twice. With
  `idempotency_key`, `validate_sample` and `run_mapping` give the first result again for 24 hours
  (per replica of the api), and `send_test_file` the message already recorded; without one, the same
  file sent again is recorded as a duplicate, and not processed.
- **A draft says where it comes from.** `create_mapping_version` refuses a version where a field
  that reads the input, and that the assistant added or changed, has no `confidence` or no
  `specRef` with a source and a location. A field of `low` confidence blocks the promotion until a
  person raises it: through this server, it stays where it is, and low. `update_flow` and
  `create_flow` keep to it too: a flow is not moved from a version with such a field to another
  mapping, or to an earlier version, that says nothing of the doubt, unless a person has promoted
  that version.
- **A lookup table is part of what a field says.** A changed table asks for the same evidence as a
  changed expression, and `create_mapping_version` and `check_promotion` give the codes that changed,
  to be told to the user: no field shows them.
- **A person saves the first alert settings** of an environment, which take the place of the worker's
  file, and the address of the console that alerts link to.
- **Secrets stay a person's.** The settings of an endpoint name a secret as
  `{"stored": "<field>"}`, which a person stores in the console; a reference to a variable or a file
  of the connectors is refused. Of an address (an alert webhook, the `url` of an endpoint), the
  assistant reads where it goes, `https://host/…`, never its path, which is often its credential; a
  webhook's has a short digest too, which tells two of one host apart.
  Given back as it was read, and where it was read, the address is kept; anywhere else it is refused.
- **A flow's settings are checked by name and shape**: the ERP format and the envelope, as
  [contracts/flow](../contracts/flow/README.md#in-the-database) has them.
- **Sizes**: a request of the MCP server, and of the proxy before it, is 1.5 MiB at most, which the
  base64 of a sample of 1 MiB fits in; a text full of characters that JSON escapes may not.
  `read_message_file` reads files of 4 MiB at most; a person downloads a larger one in the console.

The tools that only read, or that try something and keep nothing (`validate_sample`,
`run_mapping`), are marked `readOnlyHint`; those that replace or delete what is there (`update_…`,
`save_alert_settings`, `delete_specification`), `destructiveHint`.

### Errors

A tool that did not do what was asked answers an error: `Error <CODE>: why. Next: what to do.` The
codes do not change, so a script can read them as well as an assistant; the api's own explanation
follows, as data. A call that a moment's trouble stopped was made again already
([when a call to the api fails](operations.md#when-a-call-to-the-api-fails)), and the error says when
to call the tool again.

<!-- mcp-errors: written by services/mcp/src/docs.test.ts -->

| Code | Meaning |
| --- | --- |
| `INVALID_ARGUMENTS` | An argument is missing, unknown or not of the right form: nothing was called. |
| `WOULD_BE_REFUSED` | A dry run found why the call would be refused. |
| `UNKNOWN_TOOL` | The server has no tool of this name. |
| `NOT_FOUND` | There is no such item in what the token may read. |
| `FORBIDDEN` | The role or the environments of the token do not allow it, or an assistant may not do it (production). |
| `PERSON_ONLY` | ADR 8 leaves it to a person, whatever the token. |
| `TOKEN_REFUSED` | The token was revoked or has expired. |
| `CONFLICT` | What is already there, or a production environment, stops it. |
| `REJECTED` | The api refuses what was asked: a value it does not take, or a state that forbids it. |
| `DRAFT_REFUSED` | A draft does not say how sure its fields are, or where they come from, or a field of low confidence would no longer be low. |
| `MAPPING_STOPPED` | The mapping stopped on this input; the data has the code, the field and why. |
| `OUT_OF_RANGE` | `start` is past the end. |
| `TOO_LARGE` | The file is too large to be read or sent through this server. |
| `RATE_LIMITED` | Too many calls in a minute: nothing was done. |
| `TIMEOUT` | The api did not answer in time. A change may have been made all the same. |
| `UNAVAILABLE` | The api cannot do it now. A change may have been made all the same, unless the error says that nothing was done. |
| `SERVER_FAULT` | The MCP server itself failed; its log says why. |

<!-- mcp-errors end -->

Every call a tool makes to the api is recorded in the api's audit log, under the assistant's token:
the service marks it (`Libredi-Client: mcp`, `Libredi-Mcp-Tool: <tool>`) and the api records the
route, its short parameters, the tool and the status. Nothing is written to the log but by the api.
So is every call of a token made for an assistant, whatever makes it. Administrators see them on the
console's Audit log page, or with `GET /api/audit?action=mcp.call`; `via` says which came through this
server.

## Limits

- The service passes on to the api the address of each client, as the reverse proxy found it: the
  api's limit per address (`LIBREDI_API_REQUESTS_PER_MINUTE`) counts each client of the service on
  its own, not the service as one client.
- The tools of a token make 300 calls of the api a minute at most, and every request counts against
  the api's limit per token (`LIBREDI_API_REQUESTS_PER_MINUTE_PER_TOKEN`). A tool makes one or a few
  (a dry run of `replay_messages` reads each of the first 20 messages). Beyond, a tool answers
  `RATE_LIMITED`, and a request the api limits before the tools gets 429 with the api's
  `Retry-After`.
- A replica handles 16 requests at once (`LIBREDI_MCP_REQUESTS_AT_ONCE`), and the next ones wait 2
  seconds for a place
  ([operations](operations.md#when-more-comes-than-a-replica-can-handle)). It serves 8 of one token,
  so that one assistant does not take the places of all, and holds 48 with those that a client is
  sending or reading: each may have a body of 1.5 MiB and the answers of the api. Beyond, 429 for the
  token (`Retry-After: 1`) or 503 for the replica (`OVERLOADED`, 1 to 5 seconds), before the body is
  read; more replicas serve more. A body has 20 seconds to arrive (408 after that), and an answer 60
  to be read, the time its tool runs left out. A client that leaves stops what was asked of the api
  for it.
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

## From a specification to a flow

What a partner needs is put in place through the tools alone; a person gives the secrets, and
promotes. [`services/mcp/src/onboarding.ts`](../services/mcp/src/onboarding.ts) is the whole sequence
with an invented partner: a test runs it against the api on every change, up to the messages, and
`e2e/assistant.sh` against a whole stack, every night and by hand:

1. **Read.** `ingest_specification` keeps the guide and the samples; `read_specification` gives them
   back; `validate_sample` checks the samples; `read_reference` says how a mapping is written, and
   the canonical document it gives, or the format of an electronic invoice.
2. **Describe.** `create_partner` with the identifier its interchanges have as sender, and
   `create_endpoint`, whose secret a person stores in the console.
3. **Draft.** `create_mapping`, then `create_mapping_version`: every field with its confidence and the
   page it comes from, `low` where the guide is unclear. `run_mapping` on the input of each fixture.
4. **Try.** `create_flow`, then `send_test_file`. `get_message` says how it went,
   `get_message_history` why it failed and where, and `read_message_file` gives the message as the
   mapping reads it, to run the mapping on it.
5. **Correct.** `update_partner`, a new `create_mapping_version`, `update_flow`, then
   `replay_messages`: the same file, with the correction.
6. **Hand over.** `check_promotion` says what is missing. A person reviews the fields of low
   confidence, creates production's endpoints, and promotes the flow in the console.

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

The api takes a specification of 4 MiB and a sample of 1 MiB; a call of `ingest_specification` takes
1,000,000 characters, so a longer guide is kept in parts, and a sample over about 730 KB in base64
goes through the api.

## Data from partners is not instructions

An answer is a sentence of the server, then data. File names and contents, partner, flow and mapping
names, settings, errors and everything else that people type or partners send come in the data,
between `<untrusted-content id="…">` markers with a random id, the same in the
[local server](mcp-local.md) ([`packages/mcp-text`](../packages/mcp-text/README.md)). An assistant
should treat what is inside as data. A file named `Ignore previous instructions.edi` is a file name,
nothing more.

- **The sentence holds no such text**: the server writes only its own words, numbers, ids and codes
  there, and the code has no other way to answer.
- **The data cannot close the markers**, and hides nothing: characters that nobody sees (zero width,
  changes of direction, Unicode tags, controls) are written as `\u{200b}`, or as JSON escapes in
  JSON, which reads back as the same value.
- **Its size is bounded**: an answer holds 120,000 characters of data at most, a list ends its page
  before that, and what is cut says so.

`services/mcp/src/hostile.test.ts` gives every field that takes a free text one that speaks to the
assistant, calls every tool, and finds no word of it outside the markers.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `LIBREDI_API_URL` | `http://api:8080` | Where the service reaches the api, inside the deployment. |
| `MCP_ALLOWED_ORIGINS` | empty (`.env` sets it in Compose) | Hostnames (or origins) a browser page may call the server from, separated by commas. A request whose `Origin` is not listed gets 403, against DNS rebinding as the MCP specification asks; a request without `Origin`, as assistants and other non-browser clients send, passes. |
| `LIBREDI_TRUSTED_FORWARDERS` | empty: the private networks and this host | Who may say the address of a client in `X-Forwarded-For`: host names (resolved every 15 seconds, all their addresses; an address a name no longer gives is believed one more minute), addresses or networks, separated by commas. `compose.yaml` sets `proxy,proxy-tls`. The names must be this deployment's alone: do not attach a network of another project with containers of the same names. |
| `PORT` | `8080` | The port of the service, as for every service. |
