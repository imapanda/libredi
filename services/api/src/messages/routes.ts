import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { sendProblem } from "../problem.ts";
import { ArchivedFile, Message, MessageList } from "../schemas.ts";
import { traceparentOf } from "../tracing.ts";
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

const States = Message.shape.state;

const ListQuery = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  state: States.optional(),
  partnerId: z.string().min(1).max(64).optional(),
  receivedFrom: z.iso.datetime().optional(),
  receivedTo: z.iso.datetime().optional(),
  q: z.string().min(1).max(200).optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9][0-9]?|100)$/)
    .optional(),
  cursor: z.string().min(1).max(64).optional(),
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
          traceparent: traceparentOf(request.traceContext),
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

  app.withTypeProvider<ZodTypeProvider>().post(
    "/messages/archived",
    {
      config: { access: "operator" },
      schema: { body: ArchivedFile, response: { 200: Message, 201: Message } },
    },
    async (request, reply) => {
      const file = request.body;
      const result = await intake.receiveArchived({
        environment: file.environment,
        sha256: file.archiveSha256,
        size: file.size,
        receivedAt: new Date(file.receivedAt),
        idempotencyKey: file.idempotencyKey,
        endpointId: file.endpointId,
        partnerId: file.partnerId,
        fileName: file.remoteName,
        traceparent: traceparentOf(request.traceContext),
      });
      request.log.info(
        { messageId: result.message.id, state: result.message.state, replayed: result.replayed },
        "archived message recorded",
      );
      reply.code(result.replayed ? 200 : 201).header("location", `messages/${result.message.id}`);
      return messageView(result.message);
    },
  );

  app.withTypeProvider<ZodTypeProvider>().get(
    "/messages",
    {
      config: { access: "viewer" },
      schema: { querystring: ListQuery, response: { 200: MessageList } },
    },
    async (request) => {
      const query = request.query;
      const page = await intake.list({
        environment: query.environment,
        state: query.state,
        partnerId: query.partnerId,
        receivedFrom: query.receivedFrom === undefined ? undefined : new Date(query.receivedFrom),
        receivedTo: query.receivedTo === undefined ? undefined : new Date(query.receivedTo),
        text: query.q,
        before: query.cursor,
        limit: query.limit === undefined ? 50 : Number(query.limit),
      });
      return { items: page.items.map(messageView), nextCursor: page.nextCursor };
    },
  );

  app.withTypeProvider<ZodTypeProvider>().get(
    "/messages/:id/content",
    {
      config: { access: "viewer" },
      schema: {
        params: z.strictObject({ id: z.string() }),
        response: { 200: z.instanceof(Uint8Array) },
      },
    },
    async (request, reply) => {
      const found = await intake.content(request.params.id);
      // A message of an environment the token does not have is not there for it (#274).
      if (found === undefined || !visible(request, found.message.environment)) {
        return sendProblem(request, reply, 404, { detail: "There is no message with this id." });
      }
      const name = found.message.fileName ?? `${found.message.id}.bin`;
      return reply
        .type("application/octet-stream")
        .header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
        .header("cache-control", "private, no-store")
        .send(Buffer.from(found.bytes));
    },
  );

  app.withTypeProvider<ZodTypeProvider>().get(
    "/messages/:id",
    {
      config: { access: "viewer" },
      schema: { params: z.strictObject({ id: z.string() }), response: { 200: Message } },
    },
    async (request, reply) => {
      const message = await intake.get(request.params.id);
      if (message === undefined || !visible(request, message.environment)) {
        return sendProblem(request, reply, 404, { detail: "There is no message with this id." });
      }
      return messageView(message);
    },
  );
}

/** Whether the caller's token has the environment of a record it asks for by id. */
function visible(request: FastifyRequest, environment: string): boolean {
  return request.token?.environments.some((allowed) => allowed === environment) ?? false;
}
