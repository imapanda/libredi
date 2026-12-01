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
export const COMPONENTS = { Health, Readiness, Problem } as const;
