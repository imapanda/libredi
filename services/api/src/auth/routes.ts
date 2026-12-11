import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { type AuditLog, audit } from "../audit/log.ts";
import { sendProblem } from "../problem.ts";
import { ApiToken, ApiTokenList, CreatedApiToken, NewApiToken } from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import type { StoredToken } from "./repository.ts";
import { coversEnvironments } from "./roles.ts";
import type { TokenService } from "./service.ts";

/** The public view of a token: everything but the hash of its secret. */
export function tokenView(token: StoredToken): z.input<typeof ApiToken> {
  return {
    id: token.id,
    name: token.name,
    role: token.role,
    environments: [...token.environments],
    createdAt: token.createdAt.toISOString(),
    expiresAt: token.expiresAt?.toISOString() ?? null,
    revokedAt: token.revokedAt?.toISOString() ?? null,
  };
}

export function registerAuthRoutes(
  app: FastifyInstance,
  tokens: TokenService,
  log: AuditLog,
): void {
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.get(
    "/auth/me",
    { config: { access: "viewer" }, schema: { response: { 200: ApiToken } } },
    (request) => {
      if (request.token === null) throw new Error("authenticated route without a token");
      return tokenView(request.token);
    },
  );

  api.get(
    "/tokens",
    { config: { access: "admin" }, schema: { response: { 200: ApiTokenList } } },
    // Only the tokens whose every environment the caller has (#274).
    async (request) => ({
      items: (await tokens.list())
        .filter((token) => request.token !== null && coversEnvironments(request.token, token))
        .map(tokenView),
    }),
  );

  api.post(
    "/tokens",
    {
      config: { access: "admin" },
      schema: { body: NewApiToken, response: { 201: CreatedApiToken } },
    },
    async (request, reply) => {
      const created = await tokens.create(request.body, request.token ?? undefined);
      request.log.info(
        { createdTokenId: created.token.id, role: created.token.role },
        "token created",
      );
      await audit(log, request, {
        action: "token.create",
        environment: null,
        targetType: "token",
        targetId: created.token.id,
        details: {
          name: created.token.name,
          role: created.token.role,
          environments: [...created.token.environments],
          expiresAt: created.token.expiresAt?.toISOString() ?? null,
        },
      });
      reply.code(201).header("cache-control", "no-store");
      return { token: tokenView(created.token), secret: created.secret };
    },
  );

  api.delete(
    "/tokens/:id",
    {
      config: { access: "admin" },
      schema: { params: z.strictObject({ id: z.string() }), response: { 204: z.null() } },
    },
    async (request, reply) => {
      const revoked = await tokens.revoke(request.params.id, request.token ?? undefined);
      if (revoked === undefined) {
        return sendProblem(request, reply, 404, { detail: "There is no token with this id." });
      }
      request.log.info({ revokedTokenId: revoked.id }, "token revoked");
      await audit(log, request, {
        action: "token.revoke",
        environment: null,
        targetType: "token",
        targetId: revoked.id,
        details: {
          name: revoked.name,
          role: revoked.role,
          // Who may read this entry: an admin whose token has these environments (#149).
          environments: [...revoked.environments],
        },
      });
      return reply.code(204).send(null);
    },
  );
}
