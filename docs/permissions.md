# Permissions

Who may do what in Libredi (#149): the role and the environments an API token needs for each
operation of the api, and for each tool of the remote MCP server. The two tables below are written
from [the contract](../contracts/openapi/api.yaml) and from the tools' code by the tests that check
them; edit those, never the tables. After a change, and to settle a merge conflict in a table,
write them again, one package after the other (both write this page):

```bash
LIBREDI_UPDATE_DOCS=1 pnpm --filter @libredi/api exec vitest run src/permissions.test.ts
LIBREDI_UPDATE_DOCS=1 pnpm --filter @libredi/mcp exec vitest run src/permissions.test.ts
```

## Roles and environments

- **A role** per API token, each allowing what the one before allows: `viewer` reads, `operator`
  also brings files in, replays, tests endpoints, validates samples and runs mappings in test,
  `admin` also changes the configuration, promotes to production, reads the audit log and the
  usage, and manages API tokens. In production, a replay, acknowledging an alert and sending a
  file as a partner (without an endpoint) need `admin`.
- **Environments** per API token: `test`, `production` or both. **A token is for test only unless
  made for production too**, and only by an admin whose own token has production (4 December 2026).
  A request that names an environment the token does not have is refused (403); a record asked by
  id in another environment is not found (404); a list or a report holds the records of the
  token's environments only. Partners, endpoints and flows belong to one environment; mappings are
  shared, drafts and fixtures included, and reach production by promotion only.
- **The audit log** shows an admin the entries of its environments, those of the tokens it could
  list, and those of no environment (mappings). An MCP call that names no environment (a message
  read by its id, the token read by `run_mapping`) counts in the environment of its token when
  the token has one only; by a token of several, only an admin of every environment sees it.
- **Alert settings**: anyone signed in reads them, without a secret (each channel names the
  endpoint that holds it); only an admin reads the whole address of a webhook, others where it
  goes (`https://host/…`), and only an admin saves them or sends a test.
- **The archive** is shared by the environments (a file is stored once, by its hash). Its content
  is read through a message of the token's environments; recording a file by its hash does not
  say the size of one it does not find. That route, `POST /messages/archived`, is for the services
  of the deployment on its private network: through the reverse proxy or from outside the private
  networks it is 403, whatever the token (#480). Archive references are not scoped to an
  environment yet: see the [threat model](threat-model.md).
- **Denied by default.** A route of the api cannot be declared without a role (the api does not
  start); every route is an operation of the contract with the same role
  (`services/api/src/contract.test.ts`); for each operation that acts in the environment its path
  or query names, every role with every set of environments gets 403 exactly when it should; and
  every operation says how environments apply to it, or the tests below fail
  (`services/api/src/permissions.test.ts`). The rules that sweep cannot reach are run for every
  operation that declares them (`services/api/src/permissions-rules.test.ts`): a role needed in
  production only (a replay), an environment named in the body (the intake by reference), a
  message read by its id in another environment.
- **The console** calls the api with the token of the person signed in, so this table is the
  console's too; it hides the forms the role cannot use.
- **Service to service**: the connectors and the api share `CONNECTORS_API_SECRET`; SFTPGo's upload
  hook has its own basic credentials; each service has its own database role, which reaches only
  its own schema and the functions granted to it (ADR 10). None of them is an API token.

## The api

Under `/api` behind the proxy. *Public* operations need no token.

<!-- api-matrix: written by services/api/src/permissions.test.ts -->

| Operation | Method and path | Role | Environments of the token |
| --- | --- | --- | --- |
| `getHealth` | `GET /healthz` | None | None: no token |
| `getReadiness` | `GET /readyz` | None | None: no token |
| `getOpenApi` | `GET /openapi.json` | None | None: no token |
| `getCurrentToken` | `GET /auth/me` | viewer | None: the token reads itself, environments included |
| `listTokens` | `GET /tokens` | admin | The tokens whose every environment the caller's token has |
| `createToken` | `POST /tokens` | admin | Only environments the caller's token has (403 otherwise); test only by default |
| `revokeToken` | `DELETE /tokens/{id}` | admin | A token whose every environment the caller's token has (404 otherwise) |
| `rotateToken` | `POST /tokens/{id}/rotation` | admin | A token whose every environment the caller's token has (404 otherwise) |
| `listEnvironments` | `GET /environments` | viewer | None: the names of the environments |
| `listPartners` | `GET /environments/{environment}/partners` | viewer | The one of the path |
| `createPartner` | `POST /environments/{environment}/partners` | admin | The one of the path |
| `updatePartner` | `PATCH /environments/{environment}/partners/{id}` | admin | The one of the path |
| `listEndpoints` | `GET /environments/{environment}/endpoints` | viewer | The one of the path |
| `createEndpoint` | `POST /environments/{environment}/endpoints` | admin | The one of the path |
| `updateEndpoint` | `PATCH /environments/{environment}/endpoints/{id}` | admin | The one of the path |
| `listEndpointSecrets` | `GET /environments/{environment}/endpoints/{id}/secrets` | viewer | The one of the path |
| `setEndpointSecret` | `PUT /environments/{environment}/endpoints/{id}/secrets/{field}` | admin | The one of the path |
| `deleteEndpointSecret` | `DELETE /environments/{environment}/endpoints/{id}/secrets/{field}` | admin | The one of the path |
| `listAs2Certificates` | `GET /environments/{environment}/as2-certificates` | viewer | The one of the path |
| `addAs2Certificate` | `POST /environments/{environment}/as2-certificates` | admin | The one of the path |
| `getAs2Certificate` | `GET /environments/{environment}/as2-certificates/{id}` | viewer | The one of the path |
| `deleteAs2Certificate` | `DELETE /environments/{environment}/as2-certificates/{id}` | admin | The one of the path |
| `promoteAs2Certificate` | `POST /environments/{environment}/as2-certificates/{id}/promotion` | admin | The one of the path |
| `testEndpoint` | `POST /environments/{environment}/endpoints/{id}/test` | operator | The one of the path |
| `getSampleLibrary` | `GET /environments/{environment}/samples/library` | operator | The one of the path |
| `validateSample` | `POST /environments/{environment}/samples/validate` | operator | The one of the path |
| `listSpecifications` | `GET /environments/{environment}/specifications` | operator | The one of the path |
| `ingestSpecification` | `POST /environments/{environment}/specifications` | operator | The one of the path |
| `getSpecification` | `GET /environments/{environment}/specifications/{id}` | operator | The one of the path |
| `deleteSpecification` | `DELETE /environments/{environment}/specifications/{id}` | operator | The one of the path |
| `runMappingVersion` | `POST /environments/{environment}/mappings/{id}/versions/{version}/run` | operator | The one of the path |
| `listMappings` | `GET /mappings` | viewer | None: mappings are shared by the environments, and reach production by promotion |
| `createMapping` | `POST /mappings` | admin | None: mappings are shared by the environments, and reach production by promotion |
| `listMappingVersions` | `GET /mappings/{id}/versions` | viewer | None: mappings are shared by the environments, and reach production by promotion |
| `createMappingVersion` | `POST /mappings/{id}/versions` | admin | None: a new version is a draft; it reaches production by promotion |
| `getMappingVersion` | `GET /mappings/{id}/versions/{version}` | viewer | None: mappings are shared by the environments, and reach production by promotion |
| `listFlows` | `GET /environments/{environment}/flows` | viewer | The one of the path |
| `createFlow` | `POST /environments/{environment}/flows` | admin | The one of the path |
| `updateFlow` | `PATCH /environments/{environment}/flows/{id}` | admin | The one of the path |
| `checkFlowPromotion` | `POST /environments/{environment}/flows/{id}/promotion/check` | admin | The one of the path, and production too |
| `promoteFlow` | `POST /environments/{environment}/flows/{id}/promotion` | admin | The one of the path, and production too |
| `replayMessage` | `POST /environments/{environment}/messages/{id}/replay` | operator; admin in production | The one of the path |
| `replayMessages` | `POST /environments/{environment}/messages/replays` | operator; admin in production | The one of the path |
| `listMessages` | `GET /messages` | viewer | The one of the query |
| `receiveMessage` | `POST /messages` | operator; admin in production as a partner | The one of the query |
| `receiveArchivedMessage` | `POST /messages/archived` | operator; admin in production as a partner | The one of the body (403 when the token does not have it) |
| `getMessage` | `GET /messages/{id}` | viewer | The message's: 404 when the token does not have it |
| `getMessageContent` | `GET /messages/{id}/content` | viewer | The message's: 404 when the token does not have it |
| `getMessageCounts` | `GET /messages/counts` | viewer | The one of the query |
| `getMessageHistory` | `GET /messages/{id}/history` | viewer | The message's: 404 when the token does not have it |
| `getMessageFile` | `GET /messages/{id}/files/{sha256}` | viewer | The message's: 404 when the token does not have it |
| `listAuditEntries` | `GET /audit` | admin | A filter. The entries of the token's environments, those of the tokens whose environments it has, and those of none (mappings); an MCP read by id, which names no environment, only for a token of every environment |
| `getAlertSettings` | `GET /environments/{environment}/alert-settings` | viewer | The one of the path |
| `saveAlertSettings` | `PUT /environments/{environment}/alert-settings` | admin | The one of the path |
| `sendTestAlert` | `POST /environments/{environment}/alert-settings/test` | admin | The one of the path |
| `listAlertIncidents` | `GET /environments/{environment}/alerts` | viewer | The one of the path |
| `acknowledgeAlertIncident` | `POST /environments/{environment}/alerts/{incident}/acknowledge` | operator; admin in production | The one of the path |
| `getUsage` | `GET /usage` | admin | The rows of the token's environments only |

<!-- api-matrix end -->

## The remote MCP server

[The remote MCP server](mcp-remote.md) has no permission of its own: each tool calls the api with
the API token of the connection, so it needs the role and the environments of the operations it
calls, and the api records each call in its audit log under that token. No tool sends, replays or
promotes, or changes a partner, an endpoint or a flow. `validate_sample` and `run_mapping` try
something in a test environment and keep nothing; `ingest_specification` and
`delete_specification` add and remove a partner's specification there, for its operators.
Each tool gets an API client that has the operations declared for it in
`services/mcp/src/permissions.ts` and nothing else, however its code reaches them;
`services/mcp/src/permissions.test.ts` fails when a tool is not declared there, or when its code
calls an operation it does not declare.

<!-- mcp-matrix: written by services/mcp/src/permissions.test.ts -->

| Tool | API operations | Role | Environments of the token | Writes |
| --- | --- | --- | --- | --- |
| `list_messages` | `listMessages` | viewer | The one the call names | No |
| `get_message` | `getMessage`, `getMessageHistory` | viewer | Those of the messages read | No |
| `list_partners` | `listPartners` | viewer | The one the call names | No |
| `list_flows` | `listFlows` | viewer | The one the call names | No |
| `message_statistics` | `listMessages` | viewer | The one the call names | No |
| `validate_sample` | `getSampleLibrary`, `validateSample` | operator | The one the call names | Nothing kept: a try in a test environment |
| `run_mapping` | `listEnvironments`, `getCurrentToken`, `getMappingVersion`, `runMappingVersion` | operator | The one the call names | Nothing kept: a try in a test environment |
| `ingest_specification` | `listEnvironments`, `ingestSpecification` | operator | The one the call names | Keeps a specification or sample, in a test environment only |
| `list_specifications` | `listSpecifications` | operator | The one the call names | No |
| `read_specification` | `getSpecification` | operator | The one the call names | No |
| `delete_specification` | `listSpecifications`, `deleteSpecification` | operator | The one the call names | Deletes a kept specification or sample, in a test environment only |

<!-- mcp-matrix end -->

## The local MCP server

[The local MCP server](mcp-local.md) runs on the user's machine, without the api or a token: it
reads only inside the folders it is started with, and writes only in its drafts folder when one is
given (`ingest_specification`, `ingest_samples`, `draft_mapping`). Its tools never reach an
instance of Libredi.
