import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { type AuditLog, audited } from "../audit/log.ts";
import { sendProblem } from "../problem.ts";
import {
  ApiToken,
  ApiTokenList,
  CreatedApiToken,
  NewApiToken,
  RotatedApiToken,
  TokenRotation,
} from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import type { StoredToken } from "./repository.ts";
import { coversEnvironments } from "./roles.ts";
import type { TokenService } from "./service.ts";

/**
 * The public view of a token: everything but the hash of its secret. A revocation to come is a
 * retirement (a rotation): the token works until then, and says when.
 */
export function tokenView(token: StoredToken, now: Date = new Date()): z.input<typeof ApiToken> {
  const retiring = token.revokedAt !== null && token.revokedAt.getTime() > now.getTime();
  return {
    id: token.id,
    name: token.name,
    role: token.role,
    environments: [...token.environments],
    assistant: token.assistant,
    createdAt: token.createdAt.toISOString(),
    expiresAt: token.expiresAt?.toISOString() ?? null,
    revokedAt: retiring ? null : (token.revokedAt?.toISOString() ?? null),
    retiresAt: retiring ? (token.revokedAt?.toISOString() ?? null) : null,
  };
}

/** The token of the caller, which decides what it may create, rotate or revoke: never absent. */
function callerOf(request: FastifyRequest): StoredToken {
  if (request.token === null) throw new Error("authenticated route without a token");
  return request.token;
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
    (request) => tokenView(callerOf(request), tokens.now()),
  );

  api.get(
    "/tokens",
    { config: { access: "admin" }, schema: { response: { 200: ApiTokenList } } },
    // Only the tokens whose every environment the caller has (#274).
    async (request) => ({
      items: (await tokens.list())
        .filter((token) => request.token !== null && coversEnvironments(request.token, token))
        .map((token) => tokenView(token, tokens.now())),
    }),
  );

  api.post(
    "/tokens",
    {
      config: { access: "admin" },
      schema: { body: NewApiToken, response: { 201: CreatedApiToken } },
    },
    async (request, reply) => {
      const created = await audited(
        log,
        request,
        () => tokens.create(request.body, callerOf(request)),
        (created) => ({
          action: "token.create",
          environment: null,
          targetType: "token",
          targetId: created.token.id,
          details: {
            name: created.token.name,
            role: created.token.role,
            environments: [...created.token.environments],
            assistant: created.token.assistant,
            expiresAt: created.token.expiresAt?.toISOString() ?? null,
          },
        }),
      );
      request.log.info(
        { createdTokenId: created.token.id, role: created.token.role },
        "token created",
      );
      reply.code(201).header("cache-control", "no-store");
      return { token: tokenView(created.token, tokens.now()), secret: created.secret };
    },
  );

  api.post(
    "/tokens/:id/rotation",
    {
      config: { access: "admin" },
      schema: {
        params: z.strictObject({ id: z.string() }),
        body: TokenRotation,
        response: { 201: RotatedApiToken },
      },
    },
    async (request, reply) => {
      const rotated = await audited(
        log,
        request,
        () =>
          tokens.rotate(request.params.id, callerOf(request), {
            graceHours: request.body.graceHours ?? 24,
            expiresInDays: request.body.expiresInDays,
          }),
        (rotated) =>
          rotated === undefined
            ? undefined
            : {
                action: "token.rotate",
                environment: null,
                targetType: "token",
                targetId: rotated.retiring.id,
                details: {
                  name: rotated.token.name,
                  role: rotated.token.role,
                  // Who may read this entry: an admin whose token has these environments (#149).
                  environments: [...rotated.token.environments],
                  assistant: rotated.token.assistant,
                  replacedBy: rotated.token.id,
                  retiresAt: rotated.retiring.revokedAt?.toISOString() ?? null,
                },
              },
      );
      if (rotated === undefined) {
        return sendProblem(request, reply, 404, { detail: "There is no token with this id." });
      }
      request.log.info(
        { rotatedTokenId: rotated.retiring.id, newTokenId: rotated.token.id },
        "token rotated",
      );
      reply.code(201).header("cache-control", "no-store");
      return {
        token: tokenView(rotated.token, tokens.now()),
        secret: rotated.secret,
        retiring: tokenView(rotated.retiring, tokens.now()),
      };
    },
  );

  api.delete(
    "/tokens/:id",
    {
      config: { access: "admin" },
      schema: { params: z.strictObject({ id: z.string() }), response: { 204: z.null() } },
    },
    async (request, reply) => {
      const revoked = await audited(
        log,
        request,
        () => tokens.revoke(request.params.id, callerOf(request)),
        (revoked) =>
          // Revoked before: nothing is changed.
          revoked?.changed
            ? {
                action: "token.revoke",
                environment: null,
                targetType: "token",
                targetId: revoked.token.id,
                details: {
                  name: revoked.token.name,
                  role: revoked.token.role,
                  // Who may read this entry: an admin whose token has these environments (#149).
                  environments: [...revoked.token.environments],
                },
              }
            : undefined,
      );
      if (revoked === undefined) {
        return sendProblem(request, reply, 404, { detail: "There is no token with this id." });
      }
      request.log.info({ revokedTokenId: revoked.token.id }, "token revoked");
      return reply.code(204).send(null);
    },
  );
}
