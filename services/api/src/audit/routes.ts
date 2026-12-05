import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AuditAction, AuditList, AuditVia } from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import type { AuditEntry, AuditLog } from "./log.ts";

const ListQuery = z.strictObject({
  action: AuditAction.optional(),
  tokenId: z.string().min(1).max(64).optional(),
  environment: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,31}$/)
    .optional(),
  via: AuditVia.optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9][0-9]?|100)$/)
    .optional(),
  cursor: z.string().min(1).max(64).optional(),
});

const entryView = (entry: AuditEntry) => ({
  ...entry,
  at: entry.at.toISOString(),
  details: structuredClone(entry.details) as Record<string, unknown>,
});

/** Administrators read the log. Nothing writes to it but the api itself. */
export function registerAuditRoutes(app: FastifyInstance, log: AuditLog): void {
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.get(
    "/audit",
    {
      // Its environment filters the log; reading it is the admin's, whatever the environment.
      config: { access: "admin", anyEnvironment: true },
      schema: { querystring: ListQuery, response: { 200: AuditList } },
    },
    async (request) => {
      const { limit, ...filters } = request.query;
      const page = await log.list({
        ...filters,
        visibleEnvironments: request.token?.environments ?? [],
        limit: limit === undefined ? 50 : Number(limit),
      });
      return { items: page.items.map(entryView), nextCursor: page.nextCursor };
    },
  );
}
