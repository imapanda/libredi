import { z } from "zod";

/**
 * Zod schemas of the components of contracts/openapi/api.yaml. contract.test.ts converts them to
 * JSON Schema and compares them with the contract, so the two cannot drift apart.
 */

export const Health = z.strictObject({
  status: z.literal("ok"),
  service: z.string(),
});

export const CheckResult = z.enum(["ok", "failed"]);

export const Readiness = z.strictObject({
  status: z.enum(["ready", "not_ready"]),
  service: z.string(),
  checks: z.record(z.string(), CheckResult),
});

export const Role = z.enum(["viewer", "operator", "admin"]);

const DateTime = z.iso.datetime();

export const ApiToken = z.strictObject({
  id: z.string(),
  name: z.string(),
  role: Role,
  createdAt: DateTime,
  expiresAt: DateTime.nullable(),
  revokedAt: DateTime.nullable(),
});

export const ApiTokenList = z.strictObject({ items: z.array(ApiToken) });

export const NewApiToken = z.strictObject({
  name: z.string().min(1).max(100),
  role: Role,
  expiresInDays: z.int().min(1).max(3650).optional(),
});

export const CreatedApiToken = z.strictObject({ token: ApiToken, secret: z.string() });

export const Message = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  environment: z.string(),
  direction: z.enum(["inbound", "outbound"]),
  partnerId: z.string().nullable(),
  endpointId: z.string().nullable(),
  fileSha256: z.string().regex(/^[0-9a-f]{64}$/),
  fileName: z.string().nullable(),
  size: z.int().min(0),
  state: z.enum([
    "received",
    "duplicate",
    "parsed",
    "validated",
    "mapped",
    "delivered",
    "acknowledged",
    "failed",
  ]),
  duplicateOf: z.string().nullable(),
  receivedAt: DateTime,
});

export const ArchivedFile = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  archiveSha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.int().min(1),
  receivedAt: DateTime,
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{1,255}$/),
  endpointId: z.string().min(1).max(64).optional(),
  partnerId: z.string().min(1).max(64).optional(),
  remoteName: z.string().min(1).max(1024).optional(),
});

export const MessageList = z.strictObject({
  items: z.array(Message),
  nextCursor: z.string().nullable(),
});

export const ValidationIssue = z.strictObject({
  location: z.enum(["body", "querystring", "params", "headers"]),
  path: z.string().optional(),
  message: z.string(),
});

export const Problem = z.looseObject({
  type: z.string(),
  title: z.string(),
  status: z.int().min(400).max(599),
  detail: z.string().optional(),
  instance: z.string().optional(),
  requestId: z.string().optional(),
  errors: z.array(ValidationIssue).optional(),
});

export type Problem = z.infer<typeof Problem>;
export type ValidationIssue = z.infer<typeof ValidationIssue>;

/** Components checked against the contract, by their name in `components.schemas`. */
export const COMPONENTS = {
  Health,
  Readiness,
  Problem,
  Role,
  ApiToken,
  ApiTokenList,
  NewApiToken,
  CreatedApiToken,
  Message,
  MessageList,
  ArchivedFile,
} as const;
