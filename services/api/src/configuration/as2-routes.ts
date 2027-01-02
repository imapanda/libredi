import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { type AuditFacts, type AuditLog, audited } from "../audit/log.ts";
import { As2CertificateDetail, As2CertificateList, NewAs2Certificate } from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import type { As2Certificate, As2CertificateService } from "./as2.ts";

const Params = z.strictObject({ environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/) });
const IdParams = Params.extend({ id: z.string() });

const view = ({ certificate: _pem, ...info }: As2Certificate) => ({
  ...info,
  notBefore: info.notBefore.toISOString(),
  notAfter: info.notAfter.toISOString(),
  createdAt: info.createdAt.toISOString(),
  updatedAt: info.updatedAt.toISOString(),
});
const detail = (info: As2Certificate) => ({ ...view(info), certificate: info.certificate });

/** What the audit log says of a change: which certificate, for whom, until when. */
const facts =
  (action: AuditFacts["action"]) =>
  (info: As2Certificate): AuditFacts => ({
    action,
    environment: info.environment,
    targetType: "as2-certificate",
    targetId: info.id,
    details: {
      as2Id: info.as2Id,
      ours: info.ours,
      state: info.state,
      fingerprint: info.fingerprint,
      notAfter: info.notAfter.toISOString(),
    },
  });

/**
 * The certificates of the AS2 gateway (#169): admins add, promote and remove them, anyone who may read
 * the configuration of the environment sees them. A private key is in the request that adds it and
 * nowhere else.
 */
export function registerAs2CertificateRoutes(
  app: FastifyInstance,
  certificates: As2CertificateService,
  log: AuditLog,
): void {
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.get(
    "/environments/:environment/as2-certificates",
    {
      config: { access: "viewer" },
      schema: { params: Params, response: { 200: As2CertificateList } },
    },
    async (request) => ({
      items: (await certificates.list(request.params.environment)).map(view),
    }),
  );

  api.post(
    "/environments/:environment/as2-certificates",
    {
      config: { access: "admin" },
      schema: {
        params: Params,
        body: NewAs2Certificate,
        response: { 201: As2CertificateDetail },
      },
    },
    async (request, reply) => {
      const added = await audited(
        log,
        request,
        () => certificates.add(request.params.environment, request.body),
        facts("as2-certificate.add"),
      );
      return reply.code(201).send(detail(added));
    },
  );

  api.get(
    "/environments/:environment/as2-certificates/:id",
    {
      config: { access: "viewer" },
      schema: { params: IdParams, response: { 200: As2CertificateDetail } },
    },
    async (request) =>
      detail(await certificates.get(request.params.environment, request.params.id)),
  );

  api.post(
    "/environments/:environment/as2-certificates/:id/promotion",
    {
      config: { access: "admin" },
      schema: { params: IdParams, response: { 200: As2CertificateDetail } },
    },
    async (request) =>
      detail(
        await audited(
          log,
          request,
          () => certificates.promote(request.params.environment, request.params.id),
          facts("as2-certificate.promote"),
        ),
      ),
  );

  api.delete(
    "/environments/:environment/as2-certificates/:id",
    {
      config: { access: "admin" },
      schema: { params: IdParams, response: { 204: z.null() } },
    },
    async (request, reply) => {
      await audited(
        log,
        request,
        () => certificates.remove(request.params.environment, request.params.id),
        facts("as2-certificate.delete"),
      );
      return reply.code(204).send(null);
    },
  );
}
