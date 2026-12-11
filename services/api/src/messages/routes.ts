import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { type AuditLog, audit } from "../audit/log.ts";
import { roleAllows } from "../auth/roles.ts";
import { sendProblem } from "../problem.ts";
import { ArchivedFile, Message, MessageHistory, MessageList, MessageReplay } from "../schemas.ts";
import { traceparentOf } from "../tracing.ts";
import type { ZodTypeProvider } from "../zod.ts";
import type { IntakeService, ReplayPolicy } from "./intake.ts";
import { PartnerLimitReached } from "./partner-limits.ts";
import { type MessageHistory as History, ReplayRefused, type StoredMessage } from "./repository.ts";

/** Largest file the intake accepts. EDI files are small; a larger file is most likely an error. */
export const INTAKE_LIMIT_BYTES = 50 * 1024 * 1024;

/** Without a configuration, a service refuses every replay as an unknown version. */
const NO_REPLAY: ReplayPolicy = {
  isProduction: () => true,
  version: async () => undefined,
};

export function messageView(message: StoredMessage): z.input<typeof Message> {
  return { ...message, receivedAt: message.receivedAt.toISOString() };
}

export function historyView(history: History): z.input<typeof MessageHistory> {
  return {
    error:
      history.error === null
        ? null
        : { ...history.error, issues: history.error.issues.map((issue) => ({ ...issue })) },
    transitions: history.transitions.map((transition) => ({
      ...transition,
      at: transition.at.toISOString(),
      mappingVersions: [...transition.mappingVersions],
    })),
    transitionsTruncated: history.transitionsTruncated,
    documents: history.documents.map((document) => ({ ...document })),
    outputs: history.outputs.map((output) => ({
      version: output.version,
      createdAt: output.createdAt.toISOString(),
      files: output.files.map((file) => ({
        ...file,
        deliveredAt: file.deliveredAt?.toISOString() ?? null,
      })),
    })),
    replays: history.replays.map((replay) => ({
      ...replay,
      receivedAt: replay.receivedAt.toISOString(),
    })),
  };
}

/** The Content-Disposition of a download: the name in UTF-8, as RFC 6266 and 5987 have it. */
const attachment = (name: string) => `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;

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

/** How often one partner's refusals for one reason are noted in the log and the audit log. */
const NOTE_EVERY_MS = 60_000;

/**
 * Runs an intake, and answers a file refused by what its partner may send (#398): 413 for a file
 * too large, 429 with Retry-After for a rate or a quota. The first refusal of a partner for a
 * reason in a minute is noted, a warning in the log and an entry in the audit log, with the codes
 * and ids only; the next ones of that minute are not, or a partner at its limit, and the connectors
 * that try its files again, would fill the audit log the limit protects.
 */
async function limited<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  environment: string,
  log: AuditLog | undefined,
  noted: Map<string, number>,
  work: () => Promise<T>,
): Promise<T | FastifyReply> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof PartnerLimitReached)) throw error;
    const key = JSON.stringify([environment, error.partnerId, error.code]);
    const now = Date.now();
    const fresh = now - (noted.get(key) ?? Number.NEGATIVE_INFINITY) >= NOTE_EVERY_MS;
    const fields = {
      code: error.code,
      partnerId: error.partnerId,
      endpointId: error.endpointId ?? null,
      environment,
    };
    if (!fresh) {
      request.log.debug(fields, "file refused: a limit of its partner");
    } else {
      noted.set(key, now);
      // Forget the old ones now and then: one entry per partner and reason at most.
      if (noted.size > 10_000) {
        for (const [old, at] of noted) if (now - at >= NOTE_EVERY_MS) noted.delete(old);
      }
      request.log.warn(fields, "file refused: a limit of its partner");
    }
    if (fresh && log !== undefined) {
      await audit(log, request, {
        action: "message.refused",
        environment,
        targetType: "partner",
        targetId: error.partnerId,
        outcome: "refused",
        details: { code: error.code, endpointId: error.endpointId ?? null },
      });
    }
    if (error.retryAfterSeconds !== undefined) {
      reply.header("retry-after", String(error.retryAfterSeconds));
    }
    return sendProblem(request, reply, error.statusCode, { detail: error.message });
  }
}

export function registerMessageRoutes(
  app: FastifyInstance,
  intake: IntakeService,
  replayPolicy: ReplayPolicy = NO_REPLAY,
  log?: AuditLog,
): void {
  // When each partner's refusals for each reason were last noted (#398).
  const noted = new Map<string, number>();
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
        const result = await limited(request, reply, request.query.environment, log, noted, () =>
          intake.receive({
            environment: request.query.environment,
            partnerId: request.query.partnerId,
            fileName: request.query.fileName,
            idempotencyKey: request.headers["idempotency-key"],
            traceparent: traceparentOf(request.traceContext),
            bytes,
          }),
        );
        if (!("message" in result)) return result;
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
      const result = await limited(request, reply, file.environment, log, noted, () =>
        intake.receiveArchived({
          environment: file.environment,
          sha256: file.archiveSha256,
          size: file.size,
          receivedAt: new Date(file.receivedAt),
          idempotencyKey: file.idempotencyKey,
          endpointId: file.endpointId,
          partnerId: file.partnerId,
          fileName: file.remoteName,
          traceparent: traceparentOf(request.traceContext),
        }),
      );
      if (!("message" in result)) return result;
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
        .header("content-disposition", attachment(name))
        .header("cache-control", "private, no-store")
        .send(Buffer.from(found.bytes));
    },
  );

  app.withTypeProvider<ZodTypeProvider>().get(
    "/messages/:id/history",
    {
      config: { access: "viewer" },
      schema: {
        params: z.strictObject({ id: z.string() }),
        response: { 200: MessageHistory },
      },
    },
    async (request, reply) => {
      const message = await found(intake, request.params.id);
      const history =
        message === undefined || !visible(request, message.environment)
          ? undefined
          : await intake.history(message.id);
      if (history === undefined) {
        return sendProblem(request, reply, 404, { detail: "There is no message with this id." });
      }
      return historyView(history);
    },
  );

  app.withTypeProvider<ZodTypeProvider>().get(
    "/messages/:id/files/:sha256",
    {
      config: { access: "viewer" },
      schema: {
        params: z.strictObject({ id: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/) }),
        response: { 200: z.instanceof(Uint8Array) },
      },
    },
    async (request, reply) => {
      const message = await found(intake, request.params.id);
      const file =
        message === undefined || !visible(request, message.environment)
          ? undefined
          : await intake.file(message.id, request.params.sha256);
      if (file === undefined) {
        return sendProblem(request, reply, 404, {
          detail: "This message has no document or output file with this SHA-256.",
        });
      }
      return reply
        .type("application/octet-stream")
        .header("content-disposition", attachment(file.name))
        .header("cache-control", "private, no-store")
        .send(Buffer.from(file.bytes));
    },
  );

  app.withTypeProvider<ZodTypeProvider>().post(
    "/environments/:environment/messages/:id/replay",
    {
      config: { access: "operator" },
      schema: {
        params: z.strictObject({
          environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
          id: z.string(),
        }),
        headers: IntakeHeaders,
        body: MessageReplay,
        response: { 200: Message, 201: Message },
      },
    },
    async (request, reply) => {
      const { environment, id } = request.params;
      // Decided for #98 on 2026-12-04: operators replay in test, admins of production there.
      const production = replayPolicy.isProduction(environment);
      const role = request.token?.role ?? "viewer";
      const versions = request.body.mappings.map((m) => `${m.mappingId}@${m.version}`);
      const record = (
        outcome: "success" | "refused",
        details: Record<string, string | null | readonly string[]>,
      ) =>
        log === undefined
          ? undefined
          : audit(log, request, {
              action: "message.replay",
              environment,
              targetType: "message",
              targetId: id,
              outcome,
              details: { versions, reason: request.body.reason ?? null, ...details },
            });
      if (production && !roleAllows(role, "admin")) {
        await record("refused", { refusal: "role" });
        return sendProblem(request, reply, 403, {
          detail: `A message of production is replayed by an admin of production; the token has the ${role} role.`,
        });
      }
      try {
        const { message, replayed } = await intake.replay(
          {
            environment,
            messageId: id,
            mappings: request.body.mappings,
            reason: request.body.reason,
            idempotencyKey: request.headers["idempotency-key"],
            tokenId: request.token?.id ?? "",
            traceparent: traceparentOf(request.traceContext),
          },
          replayPolicy,
        );
        if (!replayed) await record("success", { replayId: message.id });
        reply.code(replayed ? 200 : 201);
        return messageView(message);
      } catch (error) {
        if (error instanceof ReplayRefused) await record("refused", { refusal: error.message });
        throw error;
      }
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

const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The message of an id, or undefined: an id that is not a UUID names none, without a query. */
function found(intake: IntakeService, id: string): Promise<StoredMessage | undefined> {
  return MESSAGE_ID.test(id) ? intake.get(id) : Promise.resolve(undefined);
}

/** Whether the caller's token has the environment of a record it asks for by id. */
function visible(request: FastifyRequest, environment: string): boolean {
  return request.token?.environments.some((allowed) => allowed === environment) ?? false;
}
