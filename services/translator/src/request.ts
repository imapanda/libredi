import type { IncomingMessage } from "node:http";
import { canonicalSide } from "@libredi/contracts/canonical-check";
import { DEFAULT_LIMITS, type Mapping } from "@libredi/mapping";
import { type MappingSource, mappingSource } from "@libredi/mapping/pool";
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

/** What is kept of a request while its document waits: the mapping as text, not as objects. */
export interface RunMappingRequest {
  readonly mapping: MappingSource;
  readonly input: { readonly sha256: string };
  /** The canonical document the mapping says it gives, which its output is held to (#638). */
  readonly canonical?: CanonicalDocument;
}

export interface CanonicalDocument {
  readonly documentType: string;
  readonly schemaVersion: number;
}

export type Parsed =
  | { readonly ok: true; readonly value: RunMappingRequest }
  | {
      readonly ok: false;
      /** What is wrong, in a sentence. */
      readonly detail: string;
      readonly errors?: { path: string; message: string }[];
    };

const MOST_ERRORS = 20;

/**
 * Most lists and objects one inside the other in a request: 250 levels of groups of fields. Everything
 * that reads a mapping calls itself for each level, and would run out of stack on a request made of
 * brackets, which would then look like a failure of the service, worth sending again.
 */
export const MAX_REQUEST_NESTING = 512;

const [QUOTE, BACKSLASH, LIST, LIST_END, OBJECT, OBJECT_END] = Buffer.from('"\\[]{}');

/** Whether a JSON text nests deeper than `most`, read in one pass, before anything is built. */
export function nestsDeeperThan(json: Uint8Array, most: number): boolean {
  let depth = 0;
  let text = false;
  for (let i = 0; i < json.length; i++) {
    const byte = json[i];
    if (text) {
      if (byte === BACKSLASH) i++;
      else if (byte === QUOTE) text = false;
    } else if (byte === QUOTE) text = true;
    else if (byte === LIST || byte === OBJECT) {
      depth += 1;
      if (depth > most) return true;
    } else if (byte === LIST_END || byte === OBJECT_END) depth -= 1;
  }
  return false;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Whether the mapping of a request has more than `most` fields, at every depth, counted so far. */
function hasMoreFieldsThan(request: unknown, most: number): boolean {
  const mapping = isObject(request) ? request["mapping"] : undefined;
  const groups = [isObject(mapping) ? mapping["fields"] : undefined];
  let count = 0;
  for (let group = groups.pop(); isObject(group); group = groups.pop()) {
    for (const name in group) {
      count += 1;
      if (count > most) return true;
      const field = group[name];
      if (isObject(field) && isObject(field["fields"])) groups.push(field["fields"]);
    }
  }
  return false;
}

/** Reads the body of a request: see the contract for what it must be. */
export function parseRunMappingRequest(body: Uint8Array): Parsed {
  if (nestsDeeperThan(body, MAX_REQUEST_NESTING)) {
    const detail = `The request nests more than ${MAX_REQUEST_NESTING} lists and objects.`;
    return { ok: false, detail };
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(body.buffer, body.byteOffset, body.length).toString("utf8"));
  } catch {
    return { ok: false, detail: "The request is not valid JSON." };
  }
  // Before the schema, which takes its time over each: a mapping of more is refused by the workers.
  const { maxFields } = DEFAULT_LIMITS;
  if (hasMoreFieldsThan(json, maxFields)) {
    return { ok: false, detail: `The mapping has more than ${maxFields} fields.` };
  }
  const result = runMappingRequest.safeParse(json);
  if (result.success) {
    // The schema above is the one of Mapping. Only what the runner reads goes to the workers: a
    // mapping document comes with its fixtures, which would be copied with each document.
    const { lookups, fields } = result.data.mapping;
    const side = canonicalSide(result.data.mapping);
    const canonical =
      side?.side === "output"
        ? { documentType: side.documentType, schemaVersion: side.schemaVersion }
        : undefined;
    const mapping = {
      ...(lookups === undefined ? {} : { lookups }),
      fields,
      ...(canonical === undefined ? {} : { flow: { direction: "inbound", canonical } }),
    } as Mapping;
    return {
      ok: true,
      value: {
        mapping: mappingSource(mapping),
        input: { sha256: result.data.input.sha256 },
        ...(canonical === undefined ? {} : { canonical }),
      },
    };
  }
  return {
    ok: false,
    detail: "The request does not match the schema of the contract.",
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
