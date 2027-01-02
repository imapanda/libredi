import type { LibrediApi } from "@libredi/api-client";

/**
 * The API operations each tool of the remote MCP server calls (#149). A tool has no permission of
 * its own: it calls the API with the token of the connection, so the API's role and environments
 * decide, operation by operation, and a tool needs the highest role of its operations.
 * permissions.test.ts checks that each is an operation of the contract and writes the tables of
 * docs/permissions.md; access.test.ts calls every tool against the real api, with every role, and
 * fails when a tool is not here, or declares an operation it does not call.
 */
export const TOOL_OPERATIONS = {
  get_connection: ["getCurrentToken", "listEnvironments"],
  list_tokens: ["listTokens"],
  list_audit_log: ["listAuditEntries"],
  get_usage: ["getUsage"],
  list_messages: ["listMessages"],
  get_message: ["getMessage", "getMessageHistory"],
  get_message_history: ["getMessageHistory"],
  read_message_file: ["getMessage", "getMessageHistory", "getMessageContent", "getMessageFile"],
  message_statistics: ["getMessageCounts", "listPartners"],
  replay_messages: acting("getMessage", "getMappingVersion", "replayMessages", "replayMessage"),
  send_test_file: acting("listPartners", "receiveMessage"),
  list_incidents: ["listAlertIncidents"],
  acknowledge_incident: acting("listAlertIncidents", "acknowledgeAlertIncident"),
  get_alert_settings: ["getAlertSettings"],
  save_alert_settings: acting("getAlertSettings", "saveAlertSettings"),
  send_test_alert: acting("getAlertSettings", "sendTestAlert"),
  list_partners: ["listPartners"],
  create_partner: acting("listPartners", "createPartner"),
  update_partner: acting("listPartners", "updatePartner"),
  get_partner_numbering: ["getPartnerNumbering"],
  set_partner_numbering: acting("getPartnerNumbering", "setPartnerNumbering"),
  list_endpoints: ["listEndpoints"],
  get_endpoint: ["getEndpoint", "listEndpointSecrets"],
  list_as2_certificates: ["listAs2Certificates"],
  create_endpoint: acting("listEndpoints", "listPartners", "createEndpoint"),
  update_endpoint: acting("listEndpoints", "updateEndpoint"),
  test_endpoint: acting("listEndpoints", "testEndpoint"),
  // A text of the server itself: no operation of the api gives it.
  read_reference: [],
  list_mappings: ["listMappings"],
  list_mapping_versions: ["listMappingVersions"],
  get_mapping_version: ["getMappingVersion"],
  create_mapping: ["getCurrentToken", "listMappings", "createMapping"],
  create_mapping_version: [
    "getCurrentToken",
    "listMappingVersions",
    "getMappingVersion",
    "createMappingVersion",
  ],
  run_mapping: acting("getMappingVersion", "runMappingVersion"),
  list_flows: ["listFlows"],
  get_flow: ["getFlow"],
  create_flow: acting(
    "listFlows",
    "listPartners",
    "listEndpoints",
    "getMappingVersion",
    "createFlow",
  ),
  update_flow: acting("listFlows", "listEndpoints", "getMappingVersion", "updateFlow"),
  check_promotion: ["checkFlowPromotion", "listMappingVersions", "getMappingVersion"],
  validate_sample: acting("getSampleLibrary", "validateSample"),
  ingest_specification: acting("listSpecifications", "ingestSpecification"),
  list_specifications: ["listSpecifications"],
  read_specification: ["getSpecification"],
  delete_specification: acting("listSpecifications", "deleteSpecification"),
} as const satisfies Record<string, readonly (keyof LibrediApi)[]>;

/** The operations of a tool that acts in an environment: its dry run reads the token and them. */
function acting<const Operations extends readonly (keyof LibrediApi)[]>(
  ...operations: Operations
): readonly ["getCurrentToken", "listEnvironments", ...Operations] {
  return ["getCurrentToken", "listEnvironments", ...operations];
}

/** What each tool that calls a writing operation leaves behind, for docs/permissions.md. */
export const TOOL_EFFECTS: Partial<Record<ToolName, string>> = {
  replay_messages: "Replays messages, in a test environment only",
  send_test_file: "Sends a file as a partner, in a test environment only",
  acknowledge_incident: "Acknowledges an incident, in a test environment only",
  save_alert_settings: "Replaces the alert settings of a test environment only",
  send_test_alert: "Sends a test alert from a test environment only",
  create_partner: "Creates a partner, in a test environment only",
  update_partner: "Changes a partner, in a test environment only",
  set_partner_numbering:
    "Sets the numbers of the interchanges to a partner, in a test environment only",
  create_endpoint: "Creates an endpoint, in a test environment only",
  update_endpoint: "Changes an endpoint, in a test environment only",
  test_endpoint:
    "Connects to an endpoint, in a test environment only; `write` adds a file there and removes it",
  create_mapping: "Creates a mapping without a version",
  create_mapping_version:
    "Adds a draft version, which runs in test only until a person promotes it",
  run_mapping: "Nothing kept: a try in a test environment",
  create_flow: "Creates a flow, in a test environment only",
  update_flow: "Changes a flow, in a test environment only",
  check_promotion: "Nothing: the checks of a promotion, without promoting",
  validate_sample: "Nothing kept: a try in a test environment",
  ingest_specification: "Keeps a specification or sample, in a test environment only",
  delete_specification: "Deletes a kept specification or sample, in a test environment only",
};

const SECRET =
  "A secret would pass through the assistant and its model: a person enters it in the console (ADR 8: what an assistant reads goes to the model of its user).";
const CREDENTIAL =
  "An API token decides what an assistant may do, and belongs to no test environment: a person manages tokens in the console (ADR 8: write tools act on test only).";
const AS2_CERTIFICATE =
  "It decides who is believed to be the partner, or holds our private key: a person does it, once the fingerprint was compared with the partner by another channel (docs/as2-gateway.md).";
const PROBE = "A probe of the deployment, or the contract itself: nothing an operator does.";

/**
 * The API operations no tool calls, and why: what ADR 8 leaves to a person, and what is no
 * operator's work. permissions.test.ts fails when an operation of the contract is in neither
 * list, so that a new route comes with its tool, or with the reason it has none.
 */
export const WITHOUT_TOOL: Partial<Record<keyof LibrediApi, string>> = {
  promoteFlow:
    "A promotion to production is always a person's action, in the console or the api (ADR 8); `check_promotion` says whether the flow is ready.",
  createToken: CREDENTIAL,
  rotateToken: CREDENTIAL,
  revokeToken: CREDENTIAL,
  setEndpointSecret: SECRET,
  deleteEndpointSecret:
    "No tool can store a secret, so none removes one that only a person can put back.",
  getAs2Certificate:
    "`list_as2_certificates` gives what there is to read of a certificate; its text is for the software of a partner.",
  addAs2Certificate: AS2_CERTIFICATE,
  promoteAs2Certificate: AS2_CERTIFICATE,
  deleteAs2Certificate: AS2_CERTIFICATE,
  resendAcknowledgement:
    "What leaves for a partner again is a person's action, once its server or its endpoint is fixed; `get_message` says which acknowledgement did not arrive, and why.",
  getPartner: "`list_partners` gives each with its identifiers.",
  getMapping: "`list_mappings` gives each with its newest version.",
  receiveArchivedMessage:
    "For the services of the deployment, on its private network; `send_test_file` sends a file in test.",
  getHealth: PROBE,
  getReadiness: PROBE,
  getOpenApi: PROBE,
};

export type ToolName = keyof typeof TOOL_OPERATIONS;

/** A tool asked for an API operation it does not declare. */
export class UndeclaredOperation extends Error {
  override readonly name = "UndeclaredOperation";
}

/** The operations a tool declares; throws for a tool that declares none. */
export function operationsOf(tool: string): readonly string[] {
  const declared: readonly string[] | undefined = Object.hasOwn(TOOL_OPERATIONS, tool)
    ? (TOOL_OPERATIONS as Record<string, readonly string[]>)[tool]
    : undefined;
  if (declared === undefined) {
    throw new UndeclaredOperation(`The tool ${tool} declares no API operation in permissions.ts.`);
  }
  return declared;
}

/**
 * The API client of one tool, which gives it the operations the tool declares and nothing else,
 * however its code reaches them (a call, an alias, a helper, the keys or descriptors of the
 * client): what this list says a tool needs is all it can do (#149). The client holds the declared
 * operations only, and asking it for another throws. A tool that declares nothing cannot be
 * registered.
 */
export function restrictedTo(api: LibrediApi, tool: string): LibrediApi {
  const allowed = operationsOf(tool);
  const declared: Readonly<Record<string, unknown>> = Object.freeze(
    Object.fromEntries(
      allowed.map((operation) => [operation, api[operation as keyof LibrediApi]] as const),
    ),
  );
  return new Proxy(declared, {
    get(target, property) {
      if (typeof property === "string" && !Object.hasOwn(target, property)) {
        throw new UndeclaredOperation(
          `The tool ${tool} uses ${property}, which permissions.ts does not declare for it.`,
        );
      }
      return Reflect.get(target, property);
    },
  }) as unknown as LibrediApi;
}
