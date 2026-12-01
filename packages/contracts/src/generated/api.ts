/**
 * Types of the schemas of the REST API.
 *
 * Generated from components.schemas of contracts/openapi/api.yaml by src/generate-types.ts.
 * Do not edit: change the contract, then run `pnpm --filter @libredi/contracts generate`.
 * The tests fail when this file is out of date.
 */

export interface Components {
  schemas: {
    Health: Health;
    Readiness: Readiness;
    Problem: Problem;
  };
}
export interface Health {
  status: "ok";
  /**
   * Name of the service that answered.
   */
  service: string;
}
export interface Readiness {
  status: "ready" | "not_ready";
  /**
   * Name of the service that answered.
   */
  service: string;
  /**
   * Result of each dependency check, by name.
   */
  checks: {
    [k: string]: "ok" | "failed";
  };
}
/**
 * Problem details for HTTP APIs (RFC 9457).
 */
export interface Problem {
  /**
   * URI reference that identifies the problem type.
   */
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
  /**
   * Identifier of the request, as in the X-Request-Id header.
   */
  requestId?: string;
  /**
   * Each part of the request that does not match the schema (status 400).
   */
  errors?: {
    location: "body" | "querystring" | "params" | "headers";
    /**
     * JSON Pointer to the offending value.
     */
    path?: string;
    message: string;
  }[];
  [k: string]: unknown;
}
