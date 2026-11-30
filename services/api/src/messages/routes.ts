import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sendProblem } from "../problem.ts";
import { Message } from "../schemas.ts";
import type { ZodTypeProvider } from "../zod.ts";
import type { IntakeService } from "./intake.ts";
import type { StoredMessage } from "./repository.ts";

/** Largest file the intake accepts. EDI files are small; a larger file is most likely an error. */
export const INTAKE_LIMIT_BYTES = 50 * 1024 * 1024;

export function messageView(message: StoredMessage): z.input<typeof Message> {
  return { ...message, receivedAt: message.receivedAt.toISOString() };
}

const IntakeQuery = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  partnerId: z.string().min(1).max(64).optional(),
  fileName: z.string().min(1).max(1024).optional(),
});

const IntakeHeaders = z.looseObject({
  "idempotency-key": z
    .string()
    .regex(/^[A-Za-z0-9._:-]{1,255}$/)
    .optional(),
});

export function registerMessageRoutes(app: FastifyInstance, intake: IntakeService): void {
  // Its own scope: the body of an intake is the file, whatever its content type, read as bytes.
  // Loaded with the application (app.ready or the first request), like any Fastify plugin.
  void app.register((scope, _options, done) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      "*",
      { parseAs: "buffer", bodyLimit: INTAKE_LIMIT_BYTES },
      (_request, body, done) => done(null, body),
    );
    const api = scope.withTypeProvider<ZodTypeProvider>();

    api.post(
      "/messages",
      {
        config: { access: "operator" },
        bodyLimit: INTAKE_LIMIT_BYTES,
        schema: {
          querystring: IntakeQuery,
          headers: IntakeHeaders,
          response: { 200: Message, 201: Message },
        },
      },
      async (request, reply) => {
        const bytes = request.body;
        if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
          return sendProblem(request, reply, 400, {
            detail: "The body must be the file: it is empty.",
          });
        }
        const result = await intake.receive({
          environment: request.query.environment,
          partnerId: request.query.partnerId,
          fileName: request.query.fileName,
          idempotencyKey: request.headers["idempotency-key"],
          bytes,
        });
        request.log.info(
          {
            messageId: result.message.id,
            state: result.message.state,
            replayed: result.replayed,
            sha256: result.message.fileSha256,
          },
          "message received",
        );
        reply.code(result.replayed ? 200 : 201).header("location", `messages/${result.message.id}`);
        return messageView(result.message);
      },
    );
    done();
  });

  app.withTypeProvider<ZodTypeProvider>().get(
    "/messages/:id",
    {
      config: { access: "viewer" },
      schema: { params: z.strictObject({ id: z.string() }), response: { 200: Message } },
    },
    async (request, reply) => {
      const message = await intake.get(request.params.id);
      if (message === undefined) {
        return sendProblem(request, reply, 404, { detail: "There is no message with this id." });
      }
      return messageView(message);
    },
  );
}
