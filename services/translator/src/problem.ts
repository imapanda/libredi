import type { ServerResponse } from "node:http";
import type { LimitName, MappingErrorCode } from "@libredi/mapping";

/** The problem types of the contract (contracts/openapi/translator.yaml). */
export type ProblemType =
  | "invalid-request"
  | "method-not-allowed"
  | "unsupported-media-type"
  | "payload-too-large"
  | "archive-object-not-found"
  | "input-too-large"
  | "input-not-json"
  | "mapping-failed"
  | "overloaded"
  | "worker-failed"
  | "archive-unavailable"
  | "archive-not-configured"
  | "archive-corrupted"
  | "internal-error";

export interface Problem {
  readonly type: ProblemType;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly code?: MappingErrorCode;
  /** The limit that stopped a mapping, by the name of its setting. */
  readonly limit?: LimitName;
  readonly field?: string | null;
  readonly position?: number | null;
  readonly errors?: readonly { path: string; message: string }[];
  /** Seconds to wait before trying again: a 503 is worth repeating. */
  readonly retryAfter?: number;
}

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

export function sendProblem(response: ServerResponse, problem: Problem): void {
  const { retryAfter, type, ...rest } = problem;
  const body = JSON.stringify({ type: `urn:libredi:problem:${type}`, ...rest });
  response.writeHead(problem.status, {
    "content-type": "application/problem+json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...(retryAfter === undefined ? {} : { "retry-after": String(retryAfter) }),
  });
  response.end(body);
}
