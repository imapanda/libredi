import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AuditAction, AuditList, AuditVia, McpToolCall } from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import { type AuditEntry, type AuditLog, audit, shortArguments } from "./log.ts";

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

/** Administrators read the log; anyone signed in may only add their own MCP tool calls to it. */
export function registerAuditRoutes(app: FastifyInstance, log: AuditLog): void {
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.get(
    "/audit",
    {
      config: { access: "admin" },
      schema: { querystring: ListQuery, response: { 200: AuditList } },
    },
    async (request) => {
      const { limit, ...filters } = request.query;
      const page = await log.list({
        ...filters,
        limit: limit === undefined ? 50 : Number(limit),
      });
      return { items: page.items.map(entryView), nextCursor: page.nextCursor };
    },
  );

  api.post(
    "/audit/mcp-tool-calls",
    {
      config: { access: "viewer" },
      schema: { body: McpToolCall, response: { 204: z.null() } },
    },
    async (request, reply) => {
      await audit(log, request, {
        action: "mcp.tool",
        via: "mcp",
        environment:
          typeof request.body.arguments["environment"] === "string"
            ? request.body.arguments["environment"]
            : null,
        targetType: "tool",
        targetId: request.body.tool,
        outcome: request.body.outcome,
        details: { arguments: shortArguments(request.body.arguments) },
      });
      return reply.code(204).send(null);
    },
  );
}
