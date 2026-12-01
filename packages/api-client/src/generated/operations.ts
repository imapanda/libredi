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
  /** The token of the caller. */
  getCurrentToken(options?: CallOptions): Promise<Schemas["ApiToken"]>;
  /** Liveness of the process. */
  getHealth(options?: CallOptions): Promise<Schemas["Health"]>;
  /** List messages. */
  listMessages(input: { query: { environment: string; state?: "received" | "duplicate" | "parsed" | "validated" | "mapped" | "delivered" | "acknowledged" | "failed"; partnerId?: string; receivedFrom?: string; receivedTo?: string; q?: string; limit?: string; cursor?: string } }, options?: CallOptions): Promise<Schemas["MessageList"]>;
  /** Receive a file. */
  receiveMessage(input: { query: { environment: string; partnerId?: string; fileName?: string }; headers?: { "Idempotency-Key"?: string }; body: Blob | Uint8Array<ArrayBuffer> | string }, options?: CallOptions): Promise<Schemas["Message"]>;
  /** Record a file already in the archive. */
  receiveArchivedMessage(input: { body: Schemas["ArchivedFile"] }, options?: CallOptions): Promise<Schemas["Message"]>;
  /** Read a message. */
  getMessage(input: { params: { id: string } }, options?: CallOptions): Promise<Schemas["Message"]>;
  /** Read the file of a message. */
  getMessageContent(input: { params: { id: string } }, options?: CallOptions): Promise<Uint8Array<ArrayBuffer>>;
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
}

export function bindOperations(transport: Transport): LibrediApi {
  return {
    getCurrentToken: (options) => transport.call({ method: "GET", path: "/auth/me", statuses: [200] }, undefined, options),
    getHealth: (options) => transport.call({ method: "GET", path: "/healthz", statuses: [200] }, undefined, options),
    listMessages: (input, options) => transport.call({ method: "GET", path: "/messages", statuses: [200] }, input, options),
    receiveMessage: (input, options) => transport.call({ method: "POST", path: "/messages", statuses: [200, 201], body: "binary" }, input, options),
    receiveArchivedMessage: (input, options) => transport.call({ method: "POST", path: "/messages/archived", statuses: [200, 201] }, input, options),
    getMessage: (input, options) => transport.call({ method: "GET", path: "/messages/{id}", statuses: [200] }, input, options),
    getMessageContent: (input, options) => transport.call({ method: "GET", path: "/messages/{id}/content", statuses: [200], result: "binary" }, input, options),
    getOpenApi: (options) => transport.call({ method: "GET", path: "/openapi.json", statuses: [200] }, undefined, options),
    getReadiness: (options) => transport.call({ method: "GET", path: "/readyz", statuses: [200, 503] }, undefined, options),
    listTokens: (options) => transport.call({ method: "GET", path: "/tokens", statuses: [200] }, undefined, options),
    createToken: (input, options) => transport.call({ method: "POST", path: "/tokens", statuses: [201] }, input, options),
    revokeToken: (input, options) => transport.call({ method: "DELETE", path: "/tokens/{id}", statuses: [204] }, input, options),
  };
}
