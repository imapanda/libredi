import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { type AuditLog, audit, audited } from "../audit/log.ts";
import { sendProblem } from "../problem.ts";
import {
  Specification,
  SpecificationContent,
  SpecificationList,
  SpecificationToIngest,
} from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import {
  MAX_SPECIFICATION_BYTES,
  type SpecificationInfo,
  type SpecificationService,
} from "./service.ts";

const EnvironmentParams = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
});
const ItemParams = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  id: z.string(),
});
const ListQuery = z.strictObject({ partnerId: z.string().min(1).max(64).optional() });

const view = (info: SpecificationInfo) => ({
  id: info.id,
  environment: info.environment,
  name: info.name,
  kind: info.kind,
  partnerId: info.partnerId,
  size: info.size,
  sha256: info.sha256,
  createdAt: info.createdAt.toISOString(),
});

/** What the audit log keeps of one: what it is, never its content. */
const facts = (info: SpecificationInfo) => ({
  name: info.name,
  kind: info.kind,
  partnerId: info.partnerId,
  size: info.size,
  sha256: info.sha256,
});

/**
 * A partner's specification and samples, kept privately to draft a flow (#143): operators, a test
 * environment only, each action in the audit log without the content. The MCP server's tools go
 * through these routes, with the caller's token.
 */
export function registerSpecificationRoutes(
  app: FastifyInstance,
  specifications: SpecificationService,
  log: AuditLog,
): void {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const refused = (request: FastifyRequest, reply: FastifyReply, environment: string) =>
    specifications.isTestEnvironment(environment)
      ? undefined
      : sendProblem(request, reply, 409, {
          detail: "Specifications and samples are kept in a test environment only.",
        });

  api.get(
    "/environments/:environment/specifications",
    {
      config: { access: "operator" },
      schema: {
        params: EnvironmentParams,
        querystring: ListQuery,
        response: { 200: SpecificationList },
      },
    },
    async (request, reply) => {
      const { environment } = request.params;
      const refusal = refused(request, reply, environment);
      if (refusal !== undefined) return refusal;
      const items = await specifications.list(environment, request.query.partnerId);
      return { items: items.map(view) };
    },
  );

  api.post(
    "/environments/:environment/specifications",
    {
      config: { access: "operator", assistant: true },
      // The base64 of a specification of the largest size, and the rest of the request.
      bodyLimit: Math.ceil(MAX_SPECIFICATION_BYTES / 3) * 4 + 64 * 1024,
      schema: {
        params: EnvironmentParams,
        body: SpecificationToIngest,
        response: { 200: Specification, 201: Specification },
      },
    },
    async (request, reply) => {
      const { environment } = request.params;
      const refusal = refused(request, reply, environment);
      if (refusal !== undefined) return refusal;
      const { name, kind, partnerId, content, encoding } = request.body;
      if (
        encoding === "base64" &&
        (content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(content))
      ) {
        return sendProblem(request, reply, 422, { detail: "The content is not base64." });
      }
      // A lone surrogate would be kept as U+FFFD: another text, with another size and SHA-256.
      if (encoding !== "base64" && !content.isWellFormed()) {
        return sendProblem(request, reply, 422, {
          detail: "The content is not well-formed Unicode: send the file in base64.",
        });
      }
      const bytes =
        encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
      const { info, created } = await audited(
        log,
        request,
        () =>
          specifications.ingest(environment, {
            name,
            kind,
            partnerId,
            content: bytes,
          }),
        ({ info, created }) =>
          created
            ? {
                action: "specification.ingest",
                environment,
                targetType: "specification",
                targetId: info.id,
                details: facts(info),
              }
            : undefined,
      );
      return reply.code(created ? 201 : 200).send(view(info));
    },
  );

  api.get(
    "/environments/:environment/specifications/:id",
    {
      config: { access: "operator" },
      schema: { params: ItemParams, response: { 200: SpecificationContent } },
    },
    async (request, reply) => {
      const { environment, id } = request.params;
      const refusal = refused(request, reply, environment);
      if (refusal !== undefined) return refusal;
      const read = await specifications.read(environment, id);
      await audit(log, request, {
        action: "specification.read",
        environment,
        targetType: "specification",
        targetId: read.info.id,
        details: facts(read.info),
      });
      return { specification: view(read.info), encoding: read.encoding, content: read.content };
    },
  );

  api.delete(
    "/environments/:environment/specifications/:id",
    {
      config: { access: "operator", assistant: true },
      schema: { params: ItemParams, response: { 204: z.null() } },
    },
    async (request, reply) => {
      const { environment, id } = request.params;
      const refusal = refused(request, reply, environment);
      if (refusal !== undefined) return refusal;
      await audited(
        log,
        request,
        () => specifications.remove(environment, id),
        (info) => ({
          action: "specification.delete",
          environment,
          targetType: "specification",
          targetId: info.id,
          details: facts(info),
        }),
      );
      return reply.code(204).send(null);
    },
  );
}
