import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { type AuditLog, audit } from "../audit/log.ts";
import type { ConfigurationService } from "../configuration/service.ts";
import { sendProblem } from "../problem.ts";
import { EndpointTestResult } from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import {
  type EndpointTester,
  EndpointTestRefused,
  EndpointTestUnavailable,
  TESTABLE_KINDS,
  type TestableKind,
} from "./endpoint-test.ts";

const Params = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  id: z.string(),
});
const Query = z.strictObject({ write: z.enum(["true", "false"]).optional() });

const testable = (kind: string): kind is TestableKind =>
  (TESTABLE_KINDS as readonly string[]).includes(kind);

/**
 * The connection test of an endpoint: operators run it, the connectors do it, and the audit log
 * keeps who tested what and how it ended (the failed step and its code, nothing else).
 */
export function registerEndpointTestRoutes(
  app: FastifyInstance,
  config: ConfigurationService,
  tester: EndpointTester,
  log: AuditLog,
): void {
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.post(
    "/environments/:environment/endpoints/:id/test",
    {
      config: { access: "operator", assistant: true },
      schema: { params: Params, querystring: Query, response: { 200: EndpointTestResult } },
    },
    async (request, reply) => {
      const { environment, id } = request.params;
      const endpoint = await config.getEndpoint(environment, id);
      if (!testable(endpoint.kind)) {
        return sendProblem(request, reply, 422, {
          detail:
            endpoint.kind === "sftp-folder"
              ? "The folders of the SFTP gateway are not reached from the connectors: there is no connection to test."
              : "AS2 endpoints cannot be tested from the connectors yet.",
        });
      }
      const write = request.query.write === "true";
      const record = (details: Record<string, string | number | boolean | null>) =>
        audit(log, request, {
          action: "endpoint.test",
          environment,
          targetType: "endpoint",
          targetId: endpoint.id,
          outcome: details["ok"] === true ? "success" : "error",
          details: { name: endpoint.name, kind: endpoint.kind, write, ...details },
        });
      // The api's own setting (the size of a file received), which the connectors do not know and
      // would refuse (#647).
      const { maxFileBytes: _ours, ...settings } = endpoint.settings;
      try {
        const result = await tester.test({
          endpointId: endpoint.id,
          kind: endpoint.kind,
          settings,
          write,
        });
        const failed = result.steps.find((step) => !step.ok);
        request.log.info(
          { endpointId: endpoint.id, ok: result.ok, failedStep: failed?.step, code: failed?.code },
          "endpoint tested",
        );
        await record({
          ok: result.ok,
          failedStep: failed?.step ?? null,
          code: failed?.code ?? null,
          durationMs: result.durationMs,
        });
        return result;
      } catch (error) {
        if (error instanceof EndpointTestUnavailable || error instanceof EndpointTestRefused) {
          // Fixed texts of the api (endpoint-test.ts), never a connector's answer: safe in a log.
          request.log.warn(
            { endpointId: endpoint.id, reason: error.message },
            "endpoint not tested",
          );
          await record({ ok: false, failedStep: null, code: null, durationMs: null });
          const busy =
            error instanceof EndpointTestUnavailable ? error.retryAfterSeconds : undefined;
          if (busy !== undefined) reply.header("retry-after", String(busy));
          // Their messages are written for the operator, and hold nothing secret: shown as they are.
          return sendProblem(request, reply, error.statusCode, {
            ...(busy === undefined ? {} : { code: "OVERLOADED" }),
            detail: error.message,
          });
        }
        throw error;
      }
    },
  );
}
