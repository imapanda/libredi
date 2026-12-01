import type { IncomingMessage } from "node:http";
import type { Mapping } from "@libredi/mapping";
import { z } from "zod";

// What contracts/openapi/translator.yaml says a request is. The contract is the source of truth,
// and contract.test.ts checks that this and the contract accept and refuse the same requests.

const reference = z.looseObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/, "must be a SHA-256 in lower-case hexadecimal"),
});

const fieldNode = z.looseObject({
  expression: z.string().optional(),
  forEach: z.string().optional(),
  get fields() {
    return z.record(z.string(), fieldNode).optional();
  },
  confidence: z.enum(["high", "medium", "low"]).optional(),
});

const runMappingRequest = z.looseObject({
  mapping: z.looseObject({
    lookups: z.record(z.string(), z.record(z.string(), z.string())).optional(),
    fields: z.record(z.string(), fieldNode),
  }),
  input: reference,
});

export interface RunMappingRequest {
  readonly mapping: Mapping;
  readonly input: { readonly sha256: string };
}

export type Parsed =
  | { readonly ok: true; readonly value: RunMappingRequest }
  | { readonly ok: false; readonly errors: { path: string; message: string }[] };

const MOST_ERRORS = 20;

export function parseRunMappingRequest(body: unknown): Parsed {
  const result = runMappingRequest.safeParse(body);
  if (result.success) {
    // The schema above is the one of Mapping, and `looseObject` keeps what the runner ignores.
    return { ok: true, value: result.data as unknown as RunMappingRequest };
  }
  return {
    ok: false,
    errors: result.error.issues.slice(0, MOST_ERRORS).map((issue) => ({
      path: issue.path.map(String).join(".") || "(request)",
      message: issue.message,
    })),
  };
}

/** The request was not read: its body is too large. */
export class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`The request is larger than ${limit} bytes.`);
    this.name = "BodyTooLargeError";
  }
}

/** The whole body of a request, or {@link BodyTooLargeError} as soon as it goes over the limit. */
export async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) {
    throw new BodyTooLargeError(limit);
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const piece = chunk as Buffer;
    length += piece.length;
    if (length > limit) {
      throw new BodyTooLargeError(limit);
    }
    chunks.push(piece);
  }
  return Buffer.concat(chunks, length);
}
