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
  goes (`https://host/…`), and only an admin saves them or sends a test. So do the settings of the
  endpoints: every address in them (`https://…`, `sftp://…`, `//…`) is whole for an admin only, and
  the host, the user and the folder that have a setting of their own are read by everyone.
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

| Operation | Method and path | Role | Environments of the token | An assistant |
| --- | --- | --- | --- | --- |
| `getHealth` | `GET /healthz` | None | None: no token | Yes |
| `getReadiness` | `GET /readyz` | None | None: no token | Yes |
| `getOpenApi` | `GET /openapi.json` | None | None: no token | Yes |
| `getCurrentToken` | `GET /auth/me` | viewer | None: the token reads itself, environments included | Yes |
| `listTokens` | `GET /tokens` | admin | The tokens whose every environment the caller's token has | Yes |
| `createToken` | `POST /tokens` | admin | Only environments the caller's token has (403 otherwise); test only by default | No |
| `revokeToken` | `DELETE /tokens/{id}` | admin | A token whose every environment the caller's token has (404 otherwise) | No |
| `rotateToken` | `POST /tokens/{id}/rotation` | admin | A token whose every environment the caller's token has (404 otherwise) | No |
| `listEnvironments` | `GET /environments` | viewer | None: the names of the environments | Yes |
| `listPartners` | `GET /environments/{environment}/partners` | viewer | The one of the path | Yes |
| `createPartner` | `POST /environments/{environment}/partners` | admin | The one of the path | In test |
| `getPartner` | `GET /environments/{environment}/partners/{id}` | viewer | The one of the path | Yes |
| `updatePartner` | `PATCH /environments/{environment}/partners/{id}` | admin | The one of the path | In test |
| `getPartnerNumbering` | `GET /environments/{environment}/partners/{id}/numbering` | viewer | The one of the path | Yes |
| `setPartnerNumbering` | `PUT /environments/{environment}/partners/{id}/numbering` | admin | The one of the path | In test |
| `listEndpoints` | `GET /environments/{environment}/endpoints` | viewer | The one of the path | Yes |
| `createEndpoint` | `POST /environments/{environment}/endpoints` | admin | The one of the path | In test |
| `getEndpoint` | `GET /environments/{environment}/endpoints/{id}` | viewer | The one of the path | Yes |
| `updateEndpoint` | `PATCH /environments/{environment}/endpoints/{id}` | admin | The one of the path | In test |
| `listEndpointSecrets` | `GET /environments/{environment}/endpoints/{id}/secrets` | viewer | The one of the path | Yes |
| `setEndpointSecret` | `PUT /environments/{environment}/endpoints/{id}/secrets/{field}` | admin | The one of the path | No |
| `deleteEndpointSecret` | `DELETE /environments/{environment}/endpoints/{id}/secrets/{field}` | admin | The one of the path | No |
| `listAs2Certificates` | `GET /environments/{environment}/as2-certificates` | viewer | The one of the path | Yes |
| `addAs2Certificate` | `POST /environments/{environment}/as2-certificates` | admin | The one of the path | No |
| `getAs2Certificate` | `GET /environments/{environment}/as2-certificates/{id}` | viewer | The one of the path | Yes |
| `deleteAs2Certificate` | `DELETE /environments/{environment}/as2-certificates/{id}` | admin | The one of the path | No |
| `promoteAs2Certificate` | `POST /environments/{environment}/as2-certificates/{id}/promotion` | admin | The one of the path | No |
| `testEndpoint` | `POST /environments/{environment}/endpoints/{id}/test` | operator | The one of the path | In test |
| `getSampleLibrary` | `GET /environments/{environment}/samples/library` | operator | The one of the path | Yes |
| `validateSample` | `POST /environments/{environment}/samples/validate` | operator | The one of the path | In test |
| `listSpecifications` | `GET /environments/{environment}/specifications` | operator | The one of the path | Yes |
| `ingestSpecification` | `POST /environments/{environment}/specifications` | operator | The one of the path | In test |
| `getSpecification` | `GET /environments/{environment}/specifications/{id}` | operator | The one of the path | Yes |
| `deleteSpecification` | `DELETE /environments/{environment}/specifications/{id}` | operator | The one of the path | In test |
| `runMappingVersion` | `POST /environments/{environment}/mappings/{id}/versions/{version}/run` | operator | The one of the path | In test |
| `listMappings` | `GET /mappings` | viewer | None: mappings are shared by the environments, and reach production by promotion | Yes |
| `createMapping` | `POST /mappings` | admin | None: mappings are shared by the environments, and reach production by promotion | Drafts |
| `getMapping` | `GET /mappings/{id}` | viewer | None: mappings are shared by the environments, and reach production by promotion | Yes |
| `listMappingVersions` | `GET /mappings/{id}/versions` | viewer | None: mappings are shared by the environments, and reach production by promotion | Yes |
| `createMappingVersion` | `POST /mappings/{id}/versions` | admin | None: a new version is a draft; it reaches production by promotion | Drafts |
| `getMappingVersion` | `GET /mappings/{id}/versions/{version}` | viewer | None: mappings are shared by the environments, and reach production by promotion | Yes |
| `listFlows` | `GET /environments/{environment}/flows` | viewer | The one of the path | Yes |
| `createFlow` | `POST /environments/{environment}/flows` | admin | The one of the path | In test |
| `getFlow` | `GET /environments/{environment}/flows/{id}` | viewer | The one of the path | Yes |
| `updateFlow` | `PATCH /environments/{environment}/flows/{id}` | admin | The one of the path | In test |
| `checkFlowPromotion` | `POST /environments/{environment}/flows/{id}/promotion/check` | admin | The one of the path, and production too | Yes |
| `promoteFlow` | `POST /environments/{environment}/flows/{id}/promotion` | admin | The one of the path, and production too | No |
| `replayMessage` | `POST /environments/{environment}/messages/{id}/replay` | operator; admin in production | The one of the path | In test |
| `resendAcknowledgement` | `POST /environments/{environment}/messages/{id}/acknowledgements/{sha256}/resend` | operator; admin in production | The one of the path | No |
| `replayMessages` | `POST /environments/{environment}/messages/replays` | operator; admin in production | The one of the path | In test |
| `listMessages` | `GET /messages` | viewer | The one of the query | Yes |
| `receiveMessage` | `POST /messages` | operator; admin in production as a partner | The one of the query | In test |
| `receiveArchivedMessage` | `POST /messages/archived` | operator; admin in production as a partner | The one of the body (403 when the token does not have it) | No |
| `getMessage` | `GET /messages/{id}` | viewer | The message's: 404 when the token does not have it | Yes |
| `getMessageContent` | `GET /messages/{id}/content` | viewer | The message's: 404 when the token does not have it | Yes |
| `getMessageCounts` | `GET /messages/counts` | viewer | The one of the query | Yes |
| `getMessageHistory` | `GET /messages/{id}/history` | viewer | The message's: 404 when the token does not have it | Yes |
| `getMessageFile` | `GET /messages/{id}/files/{sha256}` | viewer | The message's: 404 when the token does not have it | Yes |
| `listAuditEntries` | `GET /audit` | admin | A filter. The entries of the token's environments, those of the tokens whose environments it has, and those of none (mappings); an MCP read by id, which names no environment, only for a token of every environment | Yes |
| `getAlertSettings` | `GET /environments/{environment}/alert-settings` | viewer | The one of the path | Yes |
| `saveAlertSettings` | `PUT /environments/{environment}/alert-settings` | admin | The one of the path | In test |
| `sendTestAlert` | `POST /environments/{environment}/alert-settings/test` | admin | The one of the path | In test |
| `listAlertIncidents` | `GET /environments/{environment}/alerts` | viewer | The one of the path | Yes |
| `acknowledgeAlertIncident` | `POST /environments/{environment}/alerts/{incident}/acknowledge` | operator; admin in production | The one of the path | In test |
| `getUsage` | `GET /usage` | admin | The rows of the token's environments only | Yes |

<!-- api-matrix end -->

## The remote MCP server

[The remote MCP server](mcp-remote.md) has no permission of its own: each tool calls the api with
the API token of the connection, so it needs the role and the environments of the operations it
calls, and the api records each call in its audit log under that token.

- **An assistant changes nothing in production** ([ADR 8](adr/0008-mcp-scope.md)): the api refuses
  (403) every call of the MCP server that is not a read and acts on a production environment, named
  by the call or changed by a promotion, whatever the role of its token, and records the refusal.
  The api knows an assistant by its token, when it was made for one (`assistant`), or by the header
  this server sends (`Libredi-Client: mcp`). With a token made for an assistant, the rule holds
  whatever program calls; with another, it holds for the calls of this server only. Give an assistant
  a token for test only, and another one to read production when it must: a single token for both can
  carry a file of production into test.
- **What is a person's is refused to an assistant in test too**: to promote a flow; to create, rotate
  or revoke a token; to store or remove a secret, or to name one by a variable or a file of the
  connectors; to save the first alert settings, or the address of the console they link to. An
  operation that changes something is open to an assistant only when the contract says so
  (`x-libredi-assistant`, the last column of the table above); a new one is closed until it does.
- **Addresses are masked for an assistant's token too**: of the addresses in the settings of an
  endpoint and of the webhook of an alert, it reads where they go, whatever its role. Given back as
  it was read, and where it was read, an address is kept; anywhere else it is refused.
- **A tool calls the operations it declares**: it gets an API client that has the operations of
  `services/mcp/src/permissions.ts` and nothing else, however its code reaches them.
  `services/mcp/src/access.test.ts` calls every tool against the api with every role and set of
  environments: each works exactly when the api lets that token do it, and calls what it declares.
  The dry run of a tool that acts also reads the token and the environments (`getCurrentToken`,
  `listEnvironments`), which the table leaves out.
- **Every operation of the api has a tool, or a reason to have none**: the second table below. A
  new route without either fails `services/mcp/src/permissions.test.ts`.

<!-- mcp-matrix: written by services/mcp/src/permissions.test.ts -->

| Tool | API operations | Role | Environments of the token | Writes |
| --- | --- | --- | --- | --- |
| `get_connection` | `getCurrentToken`, `listEnvironments` | viewer | None | No |
| `list_tokens` | `listTokens` | admin | None | No |
| `list_audit_log` | `listAuditEntries` | admin | A filter of the entries the token may read | No |
| `get_usage` | `getUsage` | admin | None | No |
| `list_messages` | `listMessages` | viewer | The one the call names | No |
| `get_message` | `getMessage`, `getMessageHistory` | viewer | Those of the messages read | No |
| `get_message_history` | `getMessageHistory` | viewer | Those of the messages read | No |
| `read_message_file` | `getMessage`, `getMessageHistory`, `getMessageContent`, `getMessageFile` | viewer | Those of the messages read | No |
| `message_statistics` | `getMessageCounts`, `listPartners` | viewer | The one the call names | No |
| `replay_messages` | `getMessage`, `getMappingVersion`, `replayMessages`, `replayMessage` | operator | The one the call names | Replays messages, in a test environment only |
| `send_test_file` | `listPartners`, `receiveMessage` | operator | The one the call names | Sends a file as a partner, in a test environment only |
| `list_incidents` | `listAlertIncidents` | viewer | The one the call names | No |
| `acknowledge_incident` | `listAlertIncidents`, `acknowledgeAlertIncident` | operator | The one the call names | Acknowledges an incident, in a test environment only |
| `get_alert_settings` | `getAlertSettings` | viewer | The one the call names | No |
| `save_alert_settings` | `getAlertSettings`, `saveAlertSettings` | admin | The one the call names | Replaces the alert settings of a test environment only |
| `send_test_alert` | `getAlertSettings`, `sendTestAlert` | admin | The one the call names | Sends a test alert from a test environment only |
| `list_partners` | `listPartners` | viewer | The one the call names | No |
| `create_partner` | `listPartners`, `createPartner` | admin | The one the call names | Creates a partner, in a test environment only |
| `update_partner` | `listPartners`, `updatePartner` | admin | The one the call names | Changes a partner, in a test environment only |
| `get_partner_numbering` | `getPartnerNumbering` | viewer | The one the call names | No |
| `set_partner_numbering` | `getPartnerNumbering`, `setPartnerNumbering` | admin | The one the call names | Sets the numbers of the interchanges to a partner, in a test environment only |
| `list_endpoints` | `listEndpoints` | viewer | The one the call names | No |
| `get_endpoint` | `getEndpoint`, `listEndpointSecrets` | viewer | The one the call names | No |
| `list_as2_certificates` | `listAs2Certificates` | viewer | The one the call names | No |
| `create_endpoint` | `listEndpoints`, `listPartners`, `createEndpoint` | admin | The one the call names | Creates an endpoint, in a test environment only |
| `update_endpoint` | `listEndpoints`, `updateEndpoint` | admin | The one the call names | Changes an endpoint, in a test environment only |
| `test_endpoint` | `listEndpoints`, `testEndpoint` | operator | The one the call names | Connects to an endpoint, in a test environment only; `write` adds a file there and removes it |
| `read_reference` | None | viewer | None | No |
| `list_mappings` | `listMappings` | viewer | None | No |
| `list_mapping_versions` | `listMappingVersions` | viewer | None | No |
| `get_mapping_version` | `getMappingVersion` | viewer | None | No |
| `create_mapping` | `listMappings`, `createMapping` | admin | None | Creates a mapping without a version |
| `create_mapping_version` | `listMappingVersions`, `getMappingVersion`, `createMappingVersion` | admin | None | Adds a draft version, which runs in test only until a person promotes it |
| `run_mapping` | `getMappingVersion`, `runMappingVersion` | operator | The one the call names | Nothing kept: a try in a test environment |
| `list_flows` | `listFlows` | viewer | The one the call names | No |
| `get_flow` | `getFlow` | viewer | The one the call names | No |
| `create_flow` | `listFlows`, `listPartners`, `listEndpoints`, `getMappingVersion`, `createFlow` | admin | The one the call names | Creates a flow, in a test environment only |
| `update_flow` | `listFlows`, `listEndpoints`, `getMappingVersion`, `updateFlow` | admin | The one the call names | Changes a flow, in a test environment only |
| `check_promotion` | `checkFlowPromotion`, `listMappingVersions`, `getMappingVersion` | admin | The one the call names, and production too | Nothing: the checks of a promotion, without promoting |
| `validate_sample` | `getSampleLibrary`, `validateSample` | operator | The one the call names | Nothing kept: a try in a test environment |
| `ingest_specification` | `listSpecifications`, `ingestSpecification` | operator | The one the call names | Keeps a specification or sample, in a test environment only |
| `list_specifications` | `listSpecifications` | operator | The one the call names | No |
| `read_specification` | `getSpecification` | operator | The one the call names | No |
| `delete_specification` | `listSpecifications`, `deleteSpecification` | operator | The one the call names | Deletes a kept specification or sample, in a test environment only |

<!-- mcp-matrix end -->

What of the api an assistant reaches, and what ADR 8 leaves to a person:

<!-- mcp-coverage: written by services/mcp/src/permissions.test.ts -->

| Operation | Tools | Why none |
| --- | --- | --- |
| `getHealth` | None | A probe of the deployment, or the contract itself: nothing an operator does. |
| `getReadiness` | None | A probe of the deployment, or the contract itself: nothing an operator does. |
| `getOpenApi` | None | A probe of the deployment, or the contract itself: nothing an operator does. |
| `getCurrentToken` | `get_connection` | - |
| `listTokens` | `list_tokens` | - |
| `createToken` | None | An API token decides what an assistant may do, and belongs to no test environment: a person manages tokens in the console (ADR 8: write tools act on test only). |
| `revokeToken` | None | An API token decides what an assistant may do, and belongs to no test environment: a person manages tokens in the console (ADR 8: write tools act on test only). |
| `rotateToken` | None | An API token decides what an assistant may do, and belongs to no test environment: a person manages tokens in the console (ADR 8: write tools act on test only). |
| `listEnvironments` | `get_connection` | - |
| `listPartners` | `message_statistics`, `send_test_file`, `list_partners`, `create_partner`, `update_partner`, `create_endpoint`, `create_flow` | - |
| `createPartner` | `create_partner` | - |
| `getPartner` | None | `list_partners` gives each with its identifiers. |
| `updatePartner` | `update_partner` | - |
| `getPartnerNumbering` | `get_partner_numbering`, `set_partner_numbering` | - |
| `setPartnerNumbering` | `set_partner_numbering` | - |
| `listEndpoints` | `list_endpoints`, `create_endpoint`, `update_endpoint`, `test_endpoint`, `create_flow`, `update_flow` | - |
| `createEndpoint` | `create_endpoint` | - |
| `getEndpoint` | `get_endpoint` | - |
| `updateEndpoint` | `update_endpoint` | - |
| `listEndpointSecrets` | `get_endpoint` | - |
| `setEndpointSecret` | None | A secret would pass through the assistant and its model: a person enters it in the console (ADR 8: what an assistant reads goes to the model of its user). |
| `deleteEndpointSecret` | None | No tool can store a secret, so none removes one that only a person can put back. |
| `listAs2Certificates` | `list_as2_certificates` | - |
| `addAs2Certificate` | None | It decides who is believed to be the partner, or holds our private key: a person does it, once the fingerprint was compared with the partner by another channel (docs/as2-gateway.md). |
| `getAs2Certificate` | None | `list_as2_certificates` gives what there is to read of a certificate; its text is for the software of a partner. |
| `deleteAs2Certificate` | None | It decides who is believed to be the partner, or holds our private key: a person does it, once the fingerprint was compared with the partner by another channel (docs/as2-gateway.md). |
| `promoteAs2Certificate` | None | It decides who is believed to be the partner, or holds our private key: a person does it, once the fingerprint was compared with the partner by another channel (docs/as2-gateway.md). |
| `testEndpoint` | `test_endpoint` | - |
| `getSampleLibrary` | `validate_sample` | - |
| `validateSample` | `validate_sample` | - |
| `listSpecifications` | `ingest_specification`, `list_specifications`, `delete_specification` | - |
| `ingestSpecification` | `ingest_specification` | - |
| `getSpecification` | `read_specification` | - |
| `deleteSpecification` | `delete_specification` | - |
| `runMappingVersion` | `run_mapping` | - |
| `listMappings` | `list_mappings`, `create_mapping` | - |
| `createMapping` | `create_mapping` | - |
| `getMapping` | None | `list_mappings` gives each with its newest version. |
| `listMappingVersions` | `list_mapping_versions`, `create_mapping_version`, `check_promotion` | - |
| `createMappingVersion` | `create_mapping_version` | - |
| `getMappingVersion` | `replay_messages`, `get_mapping_version`, `create_mapping_version`, `run_mapping`, `create_flow`, `update_flow`, `check_promotion` | - |
| `listFlows` | `list_flows`, `create_flow`, `update_flow` | - |
| `createFlow` | `create_flow` | - |
| `getFlow` | `get_flow` | - |
| `updateFlow` | `update_flow` | - |
| `checkFlowPromotion` | `check_promotion` | - |
| `promoteFlow` | None | A promotion to production is always a person's action, in the console or the api (ADR 8); `check_promotion` says whether the flow is ready. |
| `replayMessage` | `replay_messages` | - |
| `resendAcknowledgement` | None | What leaves for a partner again is a person's action, once its server or its endpoint is fixed; `get_message` says which acknowledgement did not arrive, and why. |
| `replayMessages` | `replay_messages` | - |
| `listMessages` | `list_messages` | - |
| `receiveMessage` | `send_test_file` | - |
| `receiveArchivedMessage` | None | For the services of the deployment, on its private network; `send_test_file` sends a file in test. |
| `getMessage` | `get_message`, `read_message_file`, `replay_messages` | - |
| `getMessageContent` | `read_message_file` | - |
| `getMessageCounts` | `message_statistics` | - |
| `getMessageHistory` | `get_message`, `get_message_history`, `read_message_file` | - |
| `getMessageFile` | `read_message_file` | - |
| `listAuditEntries` | `list_audit_log` | - |
| `getAlertSettings` | `get_alert_settings`, `save_alert_settings`, `send_test_alert` | - |
| `saveAlertSettings` | `save_alert_settings` | - |
| `sendTestAlert` | `send_test_alert` | - |
| `listAlertIncidents` | `list_incidents`, `acknowledge_incident` | - |
| `acknowledgeAlertIncident` | `acknowledge_incident` | - |
| `getUsage` | `get_usage` | - |

<!-- mcp-coverage end -->

## The local MCP server

[The local MCP server](mcp-local.md) runs on the user's machine, without the api or a token: it
reads only inside the folders it is started with, and writes only in its drafts folder when one is
given (`ingest_specification`, `ingest_samples`, `draft_mapping`). Its tools never reach an
instance of Libredi.
