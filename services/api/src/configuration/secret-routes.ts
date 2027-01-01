import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { type AuditLog, audited } from "../audit/log.ts";
import { EndpointSecret, EndpointSecretList, NewEndpointSecret } from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import { type EndpointSecretInfo, type EndpointSecretService, SECRET_FIELD } from "./secrets.ts";

const Params = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  id: z.string(),
});
const FieldParams = Params.extend({ field: z.string().regex(SECRET_FIELD) });

const view = (info: EndpointSecretInfo) => ({
  field: info.field,
  keyId: info.keyId,
  updatedAt: info.updatedAt.toISOString(),
});

/**
 * The secrets of an endpoint (#397): admins store and remove them, anyone who may read the
 * endpoint sees which are set. A value is in the request that stores it and nowhere else: the
 * answer, the audit log and the logs name the field only.
 */
export function registerEndpointSecretRoutes(
  app: FastifyInstance,
  secrets: EndpointSecretService,
  log: AuditLog,
): void {
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.get(
    "/environments/:environment/endpoints/:id/secrets",
    {
      config: { access: "viewer" },
      schema: { params: Params, response: { 200: EndpointSecretList } },
    },
    async (request) => ({
      items: (await secrets.list(request.params.environment, request.params.id)).map(view),
    }),
  );

  api.put(
    "/environments/:environment/endpoints/:id/secrets/:field",
    {
      config: { access: "admin" },
      schema: { params: FieldParams, body: NewEndpointSecret, response: { 200: EndpointSecret } },
    },
    async (request) => {
      const { environment, id, field } = request.params;
      const { info } = await audited(
        log,
        request,
        () => secrets.set(environment, id, field, request.body.value),
        ({ endpointName, info }) => ({
          action: "endpoint-secret.set",
          environment,
          targetType: "endpoint",
          targetId: id,
          details: { name: endpointName, field, keyId: info.keyId },
        }),
      );
      return view(info);
    },
  );

  api.delete(
    "/environments/:environment/endpoints/:id/secrets/:field",
    { config: { access: "admin" }, schema: { params: FieldParams, response: { 204: z.null() } } },
    async (request, reply) => {
      const { environment, id, field } = request.params;
      await audited(
        log,
        request,
        () => secrets.remove(environment, id, field),
        (name) => ({
          action: "endpoint-secret.delete",
          environment,
          targetType: "endpoint",
          targetId: id,
          details: { name, field },
        }),
      );
      return reply.code(204).send(null);
    },
  );
}
