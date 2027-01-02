/**
 * Operations of the Libredi REST API.
 *
 * Generated from contracts/openapi/api.yaml (through @libredi/contracts/openapi) by src/generate.ts.
 * Do not edit: change the contract, then run `pnpm --filter @libredi/contracts generate` and
 * `pnpm --filter @libredi/api-client generate`. The tests fail when this file is out of date.
 */

import type { Components } from "@libredi/contracts/api";
import type { CallOptions, Transport } from "../transport.ts";

type Schemas = Components["schemas"];

export interface LibrediApi {
  /** List the audit log. */
  listAuditEntries(input?: { query?: { action?: Schemas["AuditAction"]; tokenId?: string; environment?: string; via?: Schemas["AuditVia"]; limit?: string; cursor?: string } }, options?: CallOptions): Promise<Schemas["AuditList"]>;
  /** The token of the caller. */
  getCurrentToken(options?: CallOptions): Promise<Schemas["ApiToken"]>;
  /** List the environments. */
  listEnvironments(options?: CallOptions): Promise<Schemas["EnvironmentList"]>;
  /** Read the alert settings of an environment. */
  getAlertSettings(input: { params: { environment: "test" | "production" } }, options?: CallOptions): Promise<Schemas["AlertSettingsView"]>;
  /** Save the alert settings of an environment. */
  saveAlertSettings(input: { params: { environment: "test" | "production" }; body: Schemas["AlertSettingsUpdate"] }, options?: CallOptions): Promise<Schemas["AlertSettingsView"]>;
  /** Send a test alert. */
  sendTestAlert(input: { params: { environment: "test" | "production" } }, options?: CallOptions): Promise<Schemas["AlertTestResult"]>;
  /** List what waits for a person. */
  listAlertIncidents(input: { params: { environment: "test" | "production" }; query?: { limit?: string } }, options?: CallOptions): Promise<Schemas["AlertIncidentList"]>;
  /** Say "I am on it" for an incident. */
  acknowledgeAlertIncident(input: { params: { environment: "test" | "production"; incident: string }; body: Schemas["AlertAcknowledge"] }, options?: CallOptions): Promise<Schemas["AlertIncident"]>;
  /** The certificates of the AS2 gateway. */
  listAs2Certificates(input: { params: { environment: string } }, options?: CallOptions): Promise<Schemas["As2CertificateList"]>;
  /** Add a certificate to an AS2 identifier. */
  addAs2Certificate(input: { params: { environment: string }; body: Schemas["NewAs2Certificate"] }, options?: CallOptions): Promise<Schemas["As2CertificateDetail"]>;
  /** One certificate, with its PEM. */
  getAs2Certificate(input: { params: { environment: string; id: string } }, options?: CallOptions): Promise<Schemas["As2CertificateDetail"]>;
  /** Remove a certificate, and its private key. */
  deleteAs2Certificate(input: { params: { environment: string; id: string } }, options?: CallOptions): Promise<void>;
  /** Make a certificate the current one of its identifier. */
  promoteAs2Certificate(input: { params: { environment: string; id: string } }, options?: CallOptions): Promise<Schemas["As2CertificateDetail"]>;
  /** List the endpoints of an environment. */
  listEndpoints(input: { params: { environment: string }; query?: { name?: string; partnerId?: string; limit?: string; cursor?: string } }, options?: CallOptions): Promise<Schemas["EndpointList"]>;
  /** Create an endpoint. */
  createEndpoint(input: { params: { environment: string }; body: Schemas["NewEndpoint"] }, options?: CallOptions): Promise<Schemas["Endpoint"]>;
  /** Read an endpoint of an environment. */
  getEndpoint(input: { params: { environment: string; id: string } }, options?: CallOptions): Promise<Schemas["Endpoint"]>;
  /** Change an endpoint. */
  updateEndpoint(input: { params: { environment: string; id: string }; body: Schemas["EndpointUpdate"] }, options?: CallOptions): Promise<Schemas["Endpoint"]>;
  /** Which secrets of an endpoint are stored. */
  listEndpointSecrets(input: { params: { environment: string; id: string } }, options?: CallOptions): Promise<Schemas["EndpointSecretList"]>;
  /** Store a secret of an endpoint, sealed. */
  setEndpointSecret(input: { params: { environment: string; id: string; field: string }; body: Schemas["NewEndpointSecret"] }, options?: CallOptions): Promise<Schemas["EndpointSecret"]>;
  /** Remove a secret of an endpoint. */
  deleteEndpointSecret(input: { params: { environment: string; id: string; field: string } }, options?: CallOptions): Promise<void>;
  /** Test the connection to an endpoint. */
  testEndpoint(input: { params: { environment: string; id: string }; query?: { write?: "true" | "false" } }, options?: CallOptions): Promise<Schemas["EndpointTestResult"]>;
  /** List the flows of an environment. */
  listFlows(input: { params: { environment: string }; query?: { name?: string; partnerId?: string; endpointId?: string; limit?: string; cursor?: string } }, options?: CallOptions): Promise<Schemas["FlowList"]>;
  /** Create a flow. */
  createFlow(input: { params: { environment: string }; body: Schemas["NewFlow"] }, options?: CallOptions): Promise<Schemas["Flow"]>;
  /** Read a flow of an environment. */
  getFlow(input: { params: { environment: string; id: string } }, options?: CallOptions): Promise<Schemas["Flow"]>;
  /** Change a flow. */
  updateFlow(input: { params: { environment: string; id: string }; body: Schemas["FlowUpdate"] }, options?: CallOptions): Promise<Schemas["Flow"]>;
  /** Promote a flow to production. */
  promoteFlow(input: { params: { environment: string; id: string }; body: Schemas["PromotionRequest"] }, options?: CallOptions): Promise<Schemas["PromotionResult"]>;
  /** Check a promotion without promoting. */
  checkFlowPromotion(input: { params: { environment: string; id: string } }, options?: CallOptions): Promise<Schemas["PromotionReport"]>;
  /** Run a mapping version on an input in test. */
  runMappingVersion(input: { params: { environment: string; id: string; version: string }; headers?: { "Idempotency-Key"?: string }; body: Schemas["MappingRunInput"] }, options?: CallOptions): Promise<Schemas["MappingRunResult"]>;
  /** Replay several messages, each as a new message. */
  replayMessages(input: { params: { environment: string }; headers: { "Idempotency-Key": string }; body: Schemas["MessageBulkReplay"] }, options?: CallOptions): Promise<Schemas["MessageBulkReplayResult"]>;
  /** Send an acknowledgement again. */
  resendAcknowledgement(input: { params: { environment: string; id: string; sha256: string } }, options?: CallOptions): Promise<Schemas["MessageAcknowledgements"]>;
  /** Replay a message, as a new message. */
  replayMessage(input: { params: { environment: string; id: string }; headers: { "Idempotency-Key": string }; body: Schemas["MessageReplay"] }, options?: CallOptions): Promise<Schemas["Message"]>;
  /** List the partners of an environment. */
  listPartners(input: { params: { environment: string }; query?: { name?: string; limit?: string; cursor?: string } }, options?: CallOptions): Promise<Schemas["PartnerList"]>;
  /** Create a partner in an environment. */
  createPartner(input: { params: { environment: string }; body: Schemas["NewPartner"] }, options?: CallOptions): Promise<Schemas["Partner"]>;
  /** Read a partner of an environment. */
  getPartner(input: { params: { environment: string; id: string } }, options?: CallOptions): Promise<Schemas["Partner"]>;
  /** Change a partner of an environment. */
  updatePartner(input: { params: { environment: string; id: string }; body: Schemas["PartnerUpdate"] }, options?: CallOptions): Promise<Schemas["Partner"]>;
  /** Say how the interchanges to a partner are numbered. */
  getPartnerNumbering(input: { params: { environment: string; id: string } }, options?: CallOptions): Promise<Schemas["InterchangeNumbering"]>;
  /** Set how the interchanges to a partner are numbered. */
  setPartnerNumbering(input: { params: { environment: string; id: string }; body: Schemas["NewInterchangeNumbering"] }, options?: CallOptions): Promise<Schemas["InterchangeNumbering"]>;
  /** What samples are validated against. */
  getSampleLibrary(input: { params: { environment: string } }, options?: CallOptions): Promise<Schemas["SampleLibraryView"]>;
  /** Validate a sample file in test. */
  validateSample(input: { params: { environment: string }; headers?: { "Idempotency-Key"?: string }; body: Schemas["SampleToValidate"] }, options?: CallOptions): Promise<Schemas["SampleValidationResult"]>;
  /** The specifications and samples kept in test. */
  listSpecifications(input: { params: { environment: string }; query?: { partnerId?: string } }, options?: CallOptions): Promise<Schemas["SpecificationList"]>;
  /** Keep a partner's specification or sample privately, in test. */
  ingestSpecification(input: { params: { environment: string }; body: Schemas["SpecificationToIngest"] }, options?: CallOptions): Promise<Schemas["Specification"]>;
  /** Read a kept specification or sample. */
  getSpecification(input: { params: { environment: string; id: string } }, options?: CallOptions): Promise<Schemas["SpecificationContent"]>;
  /** Delete a kept specification or sample for good. */
  deleteSpecification(input: { params: { environment: string; id: string } }, options?: CallOptions): Promise<void>;
  /** Liveness of the process. */
  getHealth(options?: CallOptions): Promise<Schemas["Health"]>;
  /** List the mappings. */
  listMappings(input?: { query?: { name?: string; limit?: string; cursor?: string } }, options?: CallOptions): Promise<Schemas["MappingList"]>;
  /** Create a mapping. */
  createMapping(input: { body: Schemas["NewMapping"] }, options?: CallOptions): Promise<Schemas["Mapping"]>;
  /** Read a mapping. */
  getMapping(input: { params: { id: string } }, options?: CallOptions): Promise<Schemas["Mapping"]>;
  /** List the versions of a mapping. */
  listMappingVersions(input: { params: { id: string }; query?: { limit?: string; cursor?: string } }, options?: CallOptions): Promise<Schemas["MappingVersionList"]>;
  /** Add a version to a mapping. */
  createMappingVersion(input: { params: { id: string }; body: Schemas["NewMappingVersion"] }, options?: CallOptions): Promise<Schemas["MappingVersion"]>;
  /** Read a version of a mapping. */
  getMappingVersion(input: { params: { id: string; version: string } }, options?: CallOptions): Promise<Schemas["MappingVersion"]>;
  /** List messages. */
  listMessages(input: { query: { environment: string; state?: "received" | "duplicate" | "parsed" | "validated" | "mapped" | "delivered" | "acknowledged" | "failed"; partnerId?: string; receivedFrom?: string; receivedTo?: string; q?: string; limit?: string; cursor?: string } }, options?: CallOptions): Promise<Schemas["MessageList"]>;
  /** Receive a file. */
  receiveMessage(input: { query: { environment: string; partnerId: string; fileName?: string }; headers?: { "Idempotency-Key"?: string }; body: Blob | Uint8Array<ArrayBuffer> | string }, options?: CallOptions): Promise<Schemas["Message"]>;
  /** Record a file already in the archive. */
  receiveArchivedMessage(input: { body: Schemas["ArchivedFile"] }, options?: CallOptions): Promise<Schemas["Message"]>;
  /** Count the messages per partner and state. */
  getMessageCounts(input: { query: { environment: string; days?: string } }, options?: CallOptions): Promise<Schemas["MessageCounts"]>;
  /** Read a message. */
  getMessage(input: { params: { id: string } }, options?: CallOptions): Promise<Schemas["Message"]>;
  /** Read the file of a message. */
  getMessageContent(input: { params: { id: string } }, options?: CallOptions): Promise<Uint8Array<ArrayBuffer>>;
  /** Read a document or an output file of a message. */
  getMessageFile(input: { params: { id: string; sha256: string } }, options?: CallOptions): Promise<Uint8Array<ArrayBuffer>>;
  /** Read what happened to a message. */
  getMessageHistory(input: { params: { id: string } }, options?: CallOptions): Promise<Schemas["MessageHistory"]>;
  /** This OpenAPI document. */
  getOpenApi(options?: CallOptions): Promise<{ readonly [key: string]: unknown }>;
  /** Readiness to serve requests. */
  getReadiness(options?: CallOptions): Promise<Schemas["Readiness"]>;
  /** List the API tokens. */
  listTokens(options?: CallOptions): Promise<Schemas["ApiTokenList"]>;
  /** Create an API token. */
  createToken(input: { body: Schemas["NewApiToken"] }, options?: CallOptions): Promise<Schemas["CreatedApiToken"]>;
  /** Revoke an API token. */
  revokeToken(input: { params: { id: string } }, options?: CallOptions): Promise<void>;
  /** Replace an API token by a new one, without downtime. */
  rotateToken(input: { params: { id: string }; body: Schemas["TokenRotation"] }, options?: CallOptions): Promise<Schemas["RotatedApiToken"]>;
  /** Usage counters per day, environment and direction. */
  getUsage(input?: { query?: { from?: string; to?: string } }, options?: CallOptions): Promise<Schemas["UsageReport"]>;
}

export function bindOperations(transport: Transport): LibrediApi {
  return {
    listAuditEntries: (input, options) => transport.call({ method: "GET", path: "/audit", statuses: [200] }, input, options),
    getCurrentToken: (options) => transport.call({ method: "GET", path: "/auth/me", statuses: [200] }, undefined, options),
    listEnvironments: (options) => transport.call({ method: "GET", path: "/environments", statuses: [200] }, undefined, options),
    getAlertSettings: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/alert-settings", statuses: [200] }, input, options),
    saveAlertSettings: (input, options) => transport.call({ method: "PUT", path: "/environments/{environment}/alert-settings", statuses: [200] }, input, options),
    sendTestAlert: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/alert-settings/test", statuses: [202] }, input, options),
    listAlertIncidents: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/alerts", statuses: [200] }, input, options),
    acknowledgeAlertIncident: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/alerts/{incident}/acknowledge", statuses: [200, 201] }, input, options),
    listAs2Certificates: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/as2-certificates", statuses: [200] }, input, options),
    addAs2Certificate: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/as2-certificates", statuses: [201] }, input, options),
    getAs2Certificate: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/as2-certificates/{id}", statuses: [200] }, input, options),
    deleteAs2Certificate: (input, options) => transport.call({ method: "DELETE", path: "/environments/{environment}/as2-certificates/{id}", statuses: [204] }, input, options),
    promoteAs2Certificate: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/as2-certificates/{id}/promotion", statuses: [200] }, input, options),
    listEndpoints: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/endpoints", statuses: [200] }, input, options),
    createEndpoint: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/endpoints", statuses: [201] }, input, options),
    getEndpoint: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/endpoints/{id}", statuses: [200] }, input, options),
    updateEndpoint: (input, options) => transport.call({ method: "PATCH", path: "/environments/{environment}/endpoints/{id}", statuses: [200] }, input, options),
    listEndpointSecrets: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/endpoints/{id}/secrets", statuses: [200] }, input, options),
    setEndpointSecret: (input, options) => transport.call({ method: "PUT", path: "/environments/{environment}/endpoints/{id}/secrets/{field}", statuses: [200] }, input, options),
    deleteEndpointSecret: (input, options) => transport.call({ method: "DELETE", path: "/environments/{environment}/endpoints/{id}/secrets/{field}", statuses: [204] }, input, options),
    testEndpoint: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/endpoints/{id}/test", statuses: [200] }, input, options),
    listFlows: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/flows", statuses: [200] }, input, options),
    createFlow: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/flows", statuses: [201] }, input, options),
    getFlow: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/flows/{id}", statuses: [200] }, input, options),
    updateFlow: (input, options) => transport.call({ method: "PATCH", path: "/environments/{environment}/flows/{id}", statuses: [200] }, input, options),
    promoteFlow: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/flows/{id}/promotion", statuses: [200] }, input, options),
    checkFlowPromotion: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/flows/{id}/promotion/check", statuses: [200] }, input, options),
    runMappingVersion: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/mappings/{id}/versions/{version}/run", statuses: [200], idempotent: true }, input, options),
    replayMessages: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/messages/replays", statuses: [200], idempotent: true }, input, options),
    resendAcknowledgement: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/messages/{id}/acknowledgements/{sha256}/resend", statuses: [200] }, input, options),
    replayMessage: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/messages/{id}/replay", statuses: [200, 201], idempotent: true }, input, options),
    listPartners: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/partners", statuses: [200] }, input, options),
    createPartner: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/partners", statuses: [201] }, input, options),
    getPartner: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/partners/{id}", statuses: [200] }, input, options),
    updatePartner: (input, options) => transport.call({ method: "PATCH", path: "/environments/{environment}/partners/{id}", statuses: [200] }, input, options),
    getPartnerNumbering: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/partners/{id}/numbering", statuses: [200] }, input, options),
    setPartnerNumbering: (input, options) => transport.call({ method: "PUT", path: "/environments/{environment}/partners/{id}/numbering", statuses: [200] }, input, options),
    getSampleLibrary: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/samples/library", statuses: [200] }, input, options),
    validateSample: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/samples/validate", statuses: [200], idempotent: true }, input, options),
    listSpecifications: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/specifications", statuses: [200] }, input, options),
    ingestSpecification: (input, options) => transport.call({ method: "POST", path: "/environments/{environment}/specifications", statuses: [200, 201] }, input, options),
    getSpecification: (input, options) => transport.call({ method: "GET", path: "/environments/{environment}/specifications/{id}", statuses: [200] }, input, options),
    deleteSpecification: (input, options) => transport.call({ method: "DELETE", path: "/environments/{environment}/specifications/{id}", statuses: [204] }, input, options),
    getHealth: (options) => transport.call({ method: "GET", path: "/healthz", statuses: [200] }, undefined, options),
    listMappings: (input, options) => transport.call({ method: "GET", path: "/mappings", statuses: [200] }, input, options),
    createMapping: (input, options) => transport.call({ method: "POST", path: "/mappings", statuses: [201] }, input, options),
    getMapping: (input, options) => transport.call({ method: "GET", path: "/mappings/{id}", statuses: [200] }, input, options),
    listMappingVersions: (input, options) => transport.call({ method: "GET", path: "/mappings/{id}/versions", statuses: [200] }, input, options),
    createMappingVersion: (input, options) => transport.call({ method: "POST", path: "/mappings/{id}/versions", statuses: [201] }, input, options),
    getMappingVersion: (input, options) => transport.call({ method: "GET", path: "/mappings/{id}/versions/{version}", statuses: [200] }, input, options),
    listMessages: (input, options) => transport.call({ method: "GET", path: "/messages", statuses: [200] }, input, options),
    receiveMessage: (input, options) => transport.call({ method: "POST", path: "/messages", statuses: [200, 201], body: "binary", idempotent: true }, input, options),
    receiveArchivedMessage: (input, options) => transport.call({ method: "POST", path: "/messages/archived", statuses: [200, 201] }, input, options),
    getMessageCounts: (input, options) => transport.call({ method: "GET", path: "/messages/counts", statuses: [200] }, input, options),
    getMessage: (input, options) => transport.call({ method: "GET", path: "/messages/{id}", statuses: [200] }, input, options),
    getMessageContent: (input, options) => transport.call({ method: "GET", path: "/messages/{id}/content", statuses: [200], result: "binary" }, input, options),
    getMessageFile: (input, options) => transport.call({ method: "GET", path: "/messages/{id}/files/{sha256}", statuses: [200], result: "binary" }, input, options),
    getMessageHistory: (input, options) => transport.call({ method: "GET", path: "/messages/{id}/history", statuses: [200] }, input, options),
    getOpenApi: (options) => transport.call({ method: "GET", path: "/openapi.json", statuses: [200] }, undefined, options),
    getReadiness: (options) => transport.call({ method: "GET", path: "/readyz", statuses: [200, 503] }, undefined, options),
    listTokens: (options) => transport.call({ method: "GET", path: "/tokens", statuses: [200] }, undefined, options),
    createToken: (input, options) => transport.call({ method: "POST", path: "/tokens", statuses: [201] }, input, options),
    revokeToken: (input, options) => transport.call({ method: "DELETE", path: "/tokens/{id}", statuses: [204] }, input, options),
    rotateToken: (input, options) => transport.call({ method: "POST", path: "/tokens/{id}/rotation", statuses: [201] }, input, options),
    getUsage: (input, options) => transport.call({ method: "GET", path: "/usage", statuses: [200] }, input, options),
  };
}
