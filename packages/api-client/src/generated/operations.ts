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
  /** Liveness of the process. */
  getHealth(options?: CallOptions): Promise<Schemas["Health"]>;
  /** This OpenAPI document. */
  getOpenApi(options?: CallOptions): Promise<{ readonly [key: string]: unknown }>;
  /** Readiness to serve requests. */
  getReadiness(options?: CallOptions): Promise<Schemas["Readiness"]>;
}

export function bindOperations(transport: Transport): LibrediApi {
  return {
    getHealth: (options) => transport.call({ method: "GET", path: "/healthz", statuses: [200] }, undefined, options),
    getOpenApi: (options) => transport.call({ method: "GET", path: "/openapi.json", statuses: [200] }, undefined, options),
    getReadiness: (options) => transport.call({ method: "GET", path: "/readyz", statuses: [200, 503] }, undefined, options),
  };
}
