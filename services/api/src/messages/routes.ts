import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { type AuditDetails, type AuditLog, audit } from "../audit/log.ts";
import { roleAllows, TOKEN_ENVIRONMENTS } from "../auth/roles.ts";
import { DEFAULT_LIMITS, whileReading, whileWaiting } from "../limits.ts";
import { Places } from "../places.ts";
import { sendProblem } from "../problem.ts";
import {
  ArchivedFile,
  DateTimeInput,
  Message,
  MessageAcknowledgements,
  MessageBulkReplay,
  type MessageBulkReplayItem,
  MessageBulkReplayResult,
  MessageCounts,
  MessageHistory,
  MessageList,
  type MessageProcessing,
  MessageReplay,
  type MessageTransition,
} from "../schemas.ts";
import { traceparentOf } from "../tracing.ts";
import type { ZodTypeProvider } from "../zod.ts";
import {
  EmptyFile,
  INTAKE_LIMIT_BYTES,
  IntakeClosed,
  type IntakeService,
  type OpenFile,
  type ReplayPolicy,
} from "./intake.ts";
import { PartnerBusy, PartnerLimitReached, refusalCounter } from "./partner-limits.ts";
import {
  type MessageHistory as History,
  type Processing,
  processingOf,
  ReplayRefused,
  type StoredMessage,
  type TakenOver,
} from "./repository.ts";

/** The id of a message: a UUID. Another id names none, and is answered without a query (#469). */
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Files one token may send to `POST /messages` in a minute (#469). */
export const UPLOADS_PER_MINUTE = 60;

/** Files one replica receives through `POST /messages` at once: each may be 50 MiB, read whole. */
export const CONCURRENT_UPLOADS = 4;

/**
 * Of those, the files one token sends at once: a token that trickles its bodies holds its places
 * for as long as a request may last, and would otherwise hold every place of the replica.
 */
export const CONCURRENT_UPLOADS_PER_TOKEN = 2;

/**
 * Files one replica sends at once (a message's file, or one of its documents and outputs), and how
 * many of them to one token. Each is read from the archive as its client takes it, a few parts of
 * 1 MiB at a time: a client that stops reading holds those, not the file.
 */
export const CONCURRENT_DOWNLOADS = 16;
export const CONCURRENT_DOWNLOADS_PER_TOKEN = 8;

/** Without a configuration, a service refuses every replay as an unknown version. */
const NO_REPLAY: ReplayPolicy = {
  isProduction: () => true,
  version: async () => undefined,
  flowMappings: async () => undefined,
  flowsFor: async () => [],
};

export function messageView(
  message: StoredMessage,
  replay: TakenOver | undefined,
): z.input<typeof Message> {
  return {
    id: message.id,
    environment: message.environment,
    direction: message.direction,
    partnerId: message.partnerId,
    endpointId: message.endpointId,
    fileSha256: message.fileSha256,
    fileName: message.fileName,
    size: message.size,
    state: message.state,
    duplicateOf: message.duplicateOf,
    replayOf: message.replayOf,
    replay: replay === undefined ? null : { ...replay },
    receivedAt: message.receivedAt.toISOString(),
    // Only while it is failed: a message sent on again after a failure has no error left.
    error: message.state === "failed" ? (message.error ?? null) : null,
  };
}

export function historyView(history: History): z.input<typeof MessageHistory> {
  return {
    error:
      history.error === null
        ? null
        : { ...history.error, issues: history.error.issues.map((issue) => ({ ...issue })) },
    transitions: history.transitions.map(
      (transition): z.input<typeof MessageTransition> => ({
        from: transition.from,
        to: transition.to,
        at: transition.at.toISOString(),
        component: transition.component,
        flowId: transition.flowId,
        mappingVersions: [...transition.mappingVersions],
        mappings: (transition.mappings ?? []).map((ref) => ({ ...ref })),
        error: transition.error === null ? null : { ...transition.error },
      }),
    ),
    transitionsTruncated: history.transitionsTruncated,
    documents: history.documents.map((document) => ({ ...document })),
    outputs: history.outputs.map((output) => ({
      version: output.version,
      createdAt: output.createdAt.toISOString(),
      mappings: (output.mappings ?? []).map((ref) => ({ ...ref })),
      files: output.files.map((file) => ({
        ...file,
        deliveredAt: file.deliveredAt?.toISOString() ?? null,
        receipt: file.receipt ?? null,
      })),
    })),
    replays: history.replays.map((replay) => ({
      ...replay,
      receivedAt: replay.receivedAt.toISOString(),
    })),
    processedWith: processedView(
      history.processedWith !== undefined
        ? history.processedWith
        : processingOf(history.transitions),
    ),
    replayedWith: history.replayedWith?.map((ref) => ({ ...ref })) ?? null,
    acknowledgements: {
      requested: history.acknowledgements.requested,
      awaitedSince: history.acknowledgements.awaitedSince?.toISOString() ?? null,
      count: history.acknowledgements.count,
      items: history.acknowledgements.items.map((item) => ({
        ...item,
        at: item.at.toISOString(),
        file: { ...item.file },
        deliveredAt: item.deliveredAt?.toISOString() ?? null,
        failedAt: item.failedAt?.toISOString() ?? null,
        error: item.error === null ? null : { ...item.error },
      })),
    },
  };
}

function processedView(processing: Processing | null): z.input<typeof MessageProcessing> | null {
  if (processing === null) return null;
  return {
    flow: processing.flow === null ? null : { ...processing.flow },
    mappings: processing.mappings.map((ref) => ({ ...ref })),
    at: processing.at.toISOString(),
  };
}

/** The Content-Disposition of a download: the name in UTF-8, as RFC 6266 and 5987 have it. */
/**
 * The Content-Disposition of a download (RFC 6266): always an attachment, never shown in the
 * browser. The name in UTF-8 (RFC 8187, which leaves `'`, `(`, `)` and `*` to be encoded too),
 * and a plain ASCII name before it for clients that do not read that form: the name of a partner's
 * file is the partner's, so neither may carry a quote, a separator or a control character.
 */
export function attachment(name: string): string {
  // Well formed (a lone surrogate cannot be encoded) and bounded, as a file name can be.
  const whole = [...name.toWellFormed()].slice(0, 200).join("") || "file";
  const encoded = encodeURIComponent(whole).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const plain = whole.replace(/[^\x20-\x7e]|["\\/;%]/g, "_");
  return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`;
}

const IntakeQuery = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  // A file sent to the api is a partner's (#480): which one is said, and checked.
  partnerId: z.string().min(1).max(64),
  fileName: z.string().min(1).max(1024).optional(),
});

const States = Message.shape.state;

const ListQuery = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  state: States.optional(),
  partnerId: z.string().min(1).max(64).optional(),
  receivedFrom: DateTimeInput.optional(),
  receivedTo: DateTimeInput.optional(),
  q: z.string().min(1).max(200).optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9][0-9]?|100)$/)
    .optional(),
  // The id of the last message of the previous page (#469: anything else is 400, not a 500).
  cursor: z.string().regex(MESSAGE_ID).optional(),
});

const CountsQuery = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  /** Days back from now, 1 to 90; 7 by default. */
  days: z
    .string()
    .regex(/^(?:[1-9]|[1-8][0-9]|90)$/)
    .optional(),
});

const IntakeHeaders = z.looseObject({
  "idempotency-key": z
    .string()
    .regex(/^[A-Za-z0-9._:-]{1,255}$/)
    .optional(),
});

/** The private networks and this host, where the services of the deployment are. */
const PRIVATE = new BlockList();
for (const [network, prefix] of [
  ["10.0.0.0", 8],
  ["127.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  PRIVATE.addSubnet(network, prefix, "ipv4");
}
PRIVATE.addAddress("::1", "ipv6");
PRIVATE.addSubnet("fc00::", 7, "ipv6");

/**
 * Whether a request comes from a service of the deployment: straight from the private network,
 * not through the reverse proxy, which always says the client's address (X-Forwarded-For).
 */
export function fromInside(request: FastifyRequest): boolean {
  if (request.headers["x-forwarded-for"] !== undefined) return false;
  const peer = (request.socket.remoteAddress ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
  const kind = isIP(peer);
  return kind !== 0 && PRIVATE.check(peer, kind === 4 ? "ipv4" : "ipv6");
}

/** How often the refusals of one partner for one limit are noted. */
const NOTE_EVERY_MS = 60_000;
/** And those of what is turned off, which an administrator did and may last for days. */
const NOTE_CLOSED_EVERY_MS = 3_600_000;

/** A refusal as the log and the audit log note it: codes and ids only. */
interface Refusal {
  readonly code: string;
  readonly environment: string;
  readonly targetType: "partner" | "endpoint";
  readonly targetId: string;
  readonly endpointId: string | null;
}

/**
 * What the intake refuses for a reason that is not the file's: what its partner may send (#398), or
 * an endpoint or a partner that an administrator turned off. Each is a problem with its code. The
 * first refusal of a partner for a limit in a minute is noted, a warning in the log and an entry in
 * the audit log, and that of what is turned off in an hour; the next ones are not, or a partner at
 * its limit, and the connectors that try its files again, would fill the audit log the limit
 * protects.
 */
class Refusals {
  readonly #log: AuditLog | undefined;
  readonly #count = refusalCounter(TOKEN_ENVIRONMENTS);
  /** When each was last noted: one entry per target and reason. */
  readonly #noted = new Map<string, number>();

  constructor(log: AuditLog | undefined) {
    this.#log = log;
  }

  /**
   * Runs an intake, and answers what it refuses: 413 for a file too large, 429 with Retry-After
   * for a rate or a quota, 409 for what is turned off. Undefined: refused, and the answer is given.
   */
  async answer<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    environment: string,
    work: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await work();
    } catch (error) {
      // Never return the reply itself: awaited, it is undefined once it is sent.
      if (error instanceof PartnerBusy) {
        reply.header("retry-after", String(error.retryAfterSeconds));
        sendProblem(request, reply, 503, { code: "PARTNER_BUSY", detail: error.message });
      } else if (error instanceof IntakeClosed) {
        await this.#note(request, {
          code: error.problemCode,
          environment,
          targetType: error.problemCode === "ENDPOINT_DISABLED" ? "endpoint" : "partner",
          targetId: error.targetId,
          endpointId: error.endpointId ?? null,
        });
        sendProblem(request, reply, 409, { code: error.problemCode, detail: error.message });
      } else if (error instanceof PartnerLimitReached) {
        this.#count(environment, error.code);
        await this.#note(request, {
          code: error.code,
          environment,
          targetType: "partner",
          targetId: error.partnerId,
          endpointId: error.endpointId ?? null,
        });
        if (error.retryAfterSeconds !== undefined) {
          reply.header("retry-after", String(error.retryAfterSeconds));
        }
        sendProblem(request, reply, error.statusCode, { code: error.code, detail: error.message });
      } else {
        throw error;
      }
      return undefined;
    }
  }

  async #note(request: FastifyRequest, refusal: Refusal): Promise<void> {
    const { code, environment, targetType, targetId, endpointId } = refusal;
    const key = JSON.stringify([environment, targetType, targetId, code]);
    const now = Date.now();
    const closed = code === "ENDPOINT_DISABLED" || code === "PARTNER_INACTIVE";
    const every = closed ? NOTE_CLOSED_EVERY_MS : NOTE_EVERY_MS;
    if (now - (this.#noted.get(key) ?? Number.NEGATIVE_INFINITY) < every) {
      request.log.debug(refusal, "file refused");
      return;
    }
    this.#noted.set(key, now);
    // Forget the old ones now and then.
    if (this.#noted.size > 10_000) {
      for (const [old, at] of this.#noted) {
        if (now - at >= NOTE_CLOSED_EVERY_MS) this.#noted.delete(old);
      }
    }
    request.log.warn(
      refusal,
      closed
        ? "file refused: its endpoint or its partner is turned off"
        : "file refused: a limit of its partner",
    );
    if (this.#log === undefined) return;
    await audit(this.#log, request, {
      action: "message.refused",
      environment,
      targetType,
      targetId,
      outcome: "refused",
      details: { code, endpointId },
    });
  }
}

/** Bulk replays one token may ask for per minute (each up to 100 messages). */
export const BULK_REPLAYS_PER_MINUTE = 30;

/**
 * A replay needs its key: a client that sends it again, not knowing whether the first one was
 * made, gets the same replay back instead of a second delivery of the file (#439).
 */
const ReplayHeaders = z.looseObject({
  "idempotency-key": z.string().regex(/^[A-Za-z0-9._:-]{1,255}$/),
});

/**
 * A bulk replay needs its key, so that sending it again never replays twice. Each message gets
 * `<key>:<its id>`, which must fit the 255 characters of a key: the action's has 200 at most.
 */
const BulkHeaders = z.looseObject({
  "idempotency-key": z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/),
});

export function registerMessageRoutes(
  app: FastifyInstance,
  intake: IntakeService,
  replayPolicy: ReplayPolicy = NO_REPLAY,
  log?: AuditLog,
  downloadTimeoutMs = DEFAULT_LIMITS.downloadTimeoutMs,
  /** Files this replica sends at once: the places of its class (admission.ts). */
  downloadsAtOnce = CONCURRENT_DOWNLOADS,
): void {
  const refusals = new Refusals(log);
  /** A message, with the one that took it over when it was replayed. */
  const viewOf = async (message: StoredMessage) =>
    messageView(message, (await intake.takenOver([message])).get(message.id));
  /** The answer to a file: one just recorded was replayed by nobody, which needs no query. */
  const answerOf = async ({ message, replayed }: { message: StoredMessage; replayed: boolean }) =>
    replayed ? viewOf(message) : messageView(message, undefined);
  // POST /messages: files of a token in a minute, and the uploads this replica is receiving.
  const perToken = app.createRateLimit({
    max: UPLOADS_PER_MINUTE,
    timeWindow: 60_000,
    keyGenerator: (request) => `uploads:${request.token?.id ?? ""}`,
  });
  // The files this replica is receiving, and those it is sending.
  const uploads = new Places(CONCURRENT_UPLOADS, CONCURRENT_UPLOADS_PER_TOKEN);
  const downloads = new Places(downloadsAtOnce, CONCURRENT_DOWNLOADS_PER_TOKEN, downloadTimeoutMs);
  const download = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!downloads.take(request, reply, { replica: "sends", token: "receives" })) return reply;
  };
  const sendFile = (reply: FastifyReply, name: string, file: OpenFile) => {
    if (reply.sent || reply.raw.destroyed) {
      // Answered meanwhile (the route timed out), or its client left: nobody else closes the file.
      file.body.destroy();
      return reply;
    }
    return reply
      .type("application/octet-stream")
      .header("content-disposition", attachment(name))
      .header("cache-control", "private, no-store")
      .header("content-length", file.size)
      .send(file.body);
  };
  /**
   * Who may say which partner a file comes from (#480). A partner's files come through its
   * endpoints, which name it; a token that names the partner itself sends a file as that partner,
   * counted against what it may send and checked against its identifiers. In a test environment an
   * operator may, to try flows; in production only an administrator, and every file is in the audit
   * log with its partner (`message.receive`). The reason when the caller may not, else undefined.
   */
  const mayNamePartner = (request: FastifyRequest, environment: string): string | undefined =>
    replayPolicy.isProduction(environment) && !roleAllows(request.token?.role ?? "viewer", "admin")
      ? "In production, only an administrator may send a file as a partner: a partner's files come through its endpoints."
      : undefined;
  /**
   * Who sent a file, under which token (#149): the message store keeps the file and what happened
   * to it, the audit log who brought it in. Never the file: its hash and size.
   */
  const recordReceived = async (
    request: FastifyRequest,
    result: { readonly message: StoredMessage; readonly replayed: boolean },
    via: "upload" | "archive",
  ) => {
    // A replay of the same request adds nothing: the first one is recorded, and replays cannot push
    // out who sent a file.
    if (log === undefined || result.replayed) return;
    await audit(log, request, {
      action: "message.receive",
      environment: result.message.environment,
      targetType: "message",
      targetId: result.message.id,
      details: {
        via: via,
        // Which partner the file counts for: named by its endpoint, or by the caller (#480).
        partnerId: result.message.partnerId,
        sha256: result.message.fileSha256,
        size: result.message.size,
        state: result.message.state,
        replayed: result.replayed,
      },
    });
  };

  // Its own scope: the body of an intake is the file, whatever its content type, read as bytes.
  // Loaded with the application (app.ready or the first request), like any Fastify plugin.
  void app.register((scope, _options, done) => {
    scope.removeAllContentTypeParsers();
    // Not read here: the intake writes it to the archive as it comes.
    scope.addContentTypeParser("*", (_request, body, done) => done(null, body));
    const api = scope.withTypeProvider<ZodTypeProvider>();

    api.post(
      "/messages",
      {
        config: { access: "operator", assistant: true, readsBody: true },
        schema: {
          querystring: IntakeQuery,
          headers: IntakeHeaders,
          response: { 200: Message, 201: Message },
        },
        // Before the body is read: a caller who may not send as a partner sends nothing.
        onRequest: async (request, reply) => {
          const { environment } = request.query as { environment?: unknown };
          if (typeof environment === "string") {
            const refused = mayNamePartner(request, environment);
            if (refused !== undefined) return sendProblem(request, reply, 403, { detail: refused });
          }
          if (Number(request.headers["content-length"] ?? 0) > INTAKE_LIMIT_BYTES) {
            return sendProblem(request, reply, 413, {
              code: "FILE_TOO_LARGE",
              detail: `A file may have ${INTAKE_LIMIT_BYTES} bytes at most.`,
            });
          }
          // A file is up to 50 MiB, written to the archive as it comes: a replica takes a few at
          // once, a token a part of them, and uploads have a rate of their own per token (#469).
          if (!uploads.take(request, reply, { replica: "receives", token: "sends" })) return reply;
          const rate = await perToken(request);
          if (!rate.isAllowed && rate.isExceeded) {
            reply.header("retry-after", String(rate.ttlInSeconds));
            return sendProblem(request, reply, 429, {
              code: "RATE_LIMITED",
              detail: `A token may send ${UPLOADS_PER_MINUTE} files a minute to the api. Retry in ${rate.ttlInSeconds} seconds.`,
            });
          }
        },
      },
      async (request, reply) => {
        // Fastify gives no body for a request that announces none.
        if (!(request.body instanceof Readable)) throw new EmptyFile();
        const body = request.body;
        const announced = request.headers["content-length"];
        const receiving = refusals.answer(request, reply, request.query.environment, () =>
          intake.receive({
            environment: request.query.environment,
            partnerId: request.query.partnerId,
            fileName: request.query.fileName,
            idempotencyKey: request.headers["idempotency-key"],
            traceparent: traceparentOf(request.traceContext),
            bytes: body,
            size: announced === undefined ? undefined : Number(announced),
            whileReading: (read) => whileReading(request, read),
            whileWaiting: (wait) => whileWaiting(request, wait),
          }),
        );
        const result = await uploads.during(request, receiving);
        if (result === undefined) return reply;
        request.log.info(
          {
            messageId: result.message.id,
            state: result.message.state,
            replayed: result.replayed,
            sha256: result.message.fileSha256,
          },
          "message received",
        );
        await recordReceived(request, result, "upload");
        reply.code(result.replayed ? 200 : 201).header("location", `messages/${result.message.id}`);
        return answerOf(result);
      },
    );
    done();
  });

  app.withTypeProvider<ZodTypeProvider>().post(
    "/messages/archived",
    {
      config: { access: "operator", service: true },
      schema: { body: ArchivedFile, response: { 200: Message, 201: Message } },
    },
    async (request, reply) => {
      // The route of the services that write to the archive, on the private network: a file
      // named by an endpoint is attributed to its partner, which only they may do (#480).
      if (!fromInside(request)) {
        return sendProblem(request, reply, 403, {
          detail:
            "This route is for the services of the deployment, on its private network: send a file with POST /messages.",
        });
      }
      const file = request.body;
      // Without an endpoint, the caller says which partner the file comes from.
      const asPartner = file.endpointId === undefined ? file.partnerId : undefined;
      if (asPartner !== undefined) {
        const refused = mayNamePartner(request, file.environment);
        if (refused !== undefined) return sendProblem(request, reply, 403, { detail: refused });
      }
      const result = await refusals.answer(request, reply, file.environment, () =>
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
          whileWaiting: (wait) => whileWaiting(request, wait),
        }),
      );
      if (result === undefined) return reply;
      request.log.info(
        { messageId: result.message.id, state: result.message.state, replayed: result.replayed },
        "archived message recorded",
      );
      await recordReceived(request, result, "archive");
      reply.code(result.replayed ? 200 : 201).header("location", `messages/${result.message.id}`);
      return answerOf(result);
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
      const replays = await intake.takenOver(page.items);
      return {
        items: page.items.map((message) => messageView(message, replays.get(message.id))),
        nextCursor: page.nextCursor,
      };
    },
  );

  app.withTypeProvider<ZodTypeProvider>().get(
    "/messages/counts",
    {
      config: { access: "viewer" },
      schema: { querystring: CountsQuery, response: { 200: MessageCounts } },
    },
    async (request) => {
      const { environment, days } = request.query;
      const since = new Date(Date.now() - Number(days ?? "7") * 24 * 3600 * 1000);
      const rows = await intake.counts(environment, since);
      return {
        environment,
        since: since.toISOString(),
        rows: rows.map((row) => ({ ...row })),
      };
    },
  );

  app.withTypeProvider<ZodTypeProvider>().get(
    "/messages/:id/content",
    {
      config: { access: "viewer" },
      schema: {
        params: z.strictObject({ id: z.string() }),
        response: { 200: z.instanceof(Readable) },
      },
      onRequest: download,
      // Fastify would answer HEAD by reading the whole file.
      exposeHeadRoute: false,
    },
    async (request, reply) => {
      // A message of an environment the token does not have is not there for it (#274). It is
      // found and checked before any byte is read, as its history and its files are.
      const message = await found(intake, request.params.id);
      if (message === undefined || !visible(request, message.environment)) {
        return sendProblem(request, reply, 404, { detail: "There is no message with this id." });
      }
      const name = message.fileName ?? `${message.id}.bin`;
      return sendFile(reply, name, await intake.content(message));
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
        response: { 200: z.instanceof(Readable) },
      },
      onRequest: download,
      // Fastify would answer HEAD by reading the whole file.
      exposeHeadRoute: false,
    },
    async (request, reply) => {
      const message = await found(intake, request.params.id);
      const file =
        message === undefined || !visible(request, message.environment)
          ? undefined
          : await intake.file(message.id, request.params.sha256);
      if (file === undefined) {
        return sendProblem(request, reply, 404, {
          detail: "This message has no document, output file or acknowledgement with this SHA-256.",
        });
      }
      return sendFile(reply, file.name, file);
    },
  );

  /**
   * Who may replay, or send a CONTRL again, in an environment, decided for #98 on 2026-12-04:
   * operators in test, admins of production there. The reason of a refusal, or undefined.
   */
  const roleRefusal = (
    request: FastifyRequest,
    environment: string,
    what = "A message of production is replayed",
  ): string | undefined => {
    const role = request.token?.role ?? "viewer";
    return replayPolicy.isProduction(environment) && !roleAllows(role, "admin")
      ? `${what} by an admin of production; the token has the ${role} role.`
      : undefined;
  };

  // Its own counts, apart from the api's limit per address (app.ts), which counted the request.
  const bulkLimit = app.createRateLimit({
    max: BULK_REPLAYS_PER_MINUTE,
    timeWindow: 60_000,
    keyGenerator: (request) => request.token?.id ?? request.ip,
  });

  /** Audits the replay of one message (`message.replay`): made, or refused and why. */
  const auditReplay = (
    request: FastifyRequest,
    order: ReplayOrder,
    outcome: "success" | "refused",
    details: Record<string, string | boolean | null>,
  ) =>
    log === undefined
      ? undefined
      : audit(log, request, {
          action: "message.replay",
          environment: order.environment,
          targetType: "message",
          targetId: order.id,
          outcome,
          details: {
            // "flow": the versions of the message's flow, when they could not be read.
            versions: order.mappings?.map((m) => `${m.mappingId}@${m.version}`) ?? "flow",
            reason: order.reason ?? null,
            ...(order.deliverAgain === true ? { deliverAgain: true } : {}),
            ...(order.newOrders === true ? { newOrders: true } : {}),
            ...(order.flowId === undefined ? {} : { flowId: order.flowId }),
            ...details,
          },
        });

  /**
   * Replays one message, once the role is allowed, and audits it. Without mapping versions, with
   * those its flow runs now ("send it back", #439). Throws ReplayRefused.
   */
  const replayOne = async (
    request: FastifyRequest,
    asked: ReplayOrder,
  ): Promise<{ message: StoredMessage; replayed: boolean }> => {
    let order = asked;
    let { flowId } = asked;
    try {
      // Each is looked at before its orders are delivered: a list of them is not.
      if (order.amongOthers) {
        const message = await intake.get(order.id);
        if (message?.environment === order.environment && message.state === "duplicate") {
          throw new ReplayRefused(
            409,
            "A duplicate is replayed by itself, once its orders are known to be new.",
          );
        }
      }
      if (order.mappings === undefined) {
        // A retry of a replay already made gives it back, whatever the flow runs now.
        const earlier = await intake.earlierReplay(
          order.environment,
          order.id,
          order.idempotencyKey,
        );
        if (earlier !== undefined) return { message: earlier, replayed: true };
        const handled = await intake.flowVersions(
          order.environment,
          order.id,
          replayPolicy,
          order.flowId,
        );
        order = { ...order, mappings: handled.mappings };
        // The one they were read from, whatever is created or disabled meanwhile.
        flowId = handled.flowId ?? undefined;
      }
      const result = await intake.replay(
        {
          environment: order.environment,
          messageId: order.id,
          mappings: order.mappings ?? [],
          reason: order.reason,
          deliverAgain: order.deliverAgain,
          newOrders: order.newOrders,
          flowId,
          idempotencyKey: order.idempotencyKey,
          tokenId: request.token?.id ?? "",
          traceparent: traceparentOf(request.traceContext),
        },
        replayPolicy,
      );
      if (!result.replayed) {
        await auditReplay(request, order, "success", { replayId: result.message.id });
      }
      return result;
    } catch (error) {
      if (error instanceof ReplayRefused) {
        await auditReplay(request, order, "refused", { refusal: error.message });
      }
      throw error;
    }
  };

  app.withTypeProvider<ZodTypeProvider>().post(
    "/environments/:environment/messages/:id/replay",
    {
      config: { access: "operator", assistant: true },
      schema: {
        params: z.strictObject({
          environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
          id: z.string(),
        }),
        headers: ReplayHeaders,
        body: MessageReplay,
        response: { 200: Message, 201: Message },
      },
    },
    async (request, reply) => {
      const { environment, id } = request.params;
      if (!MESSAGE_ID.test(id)) {
        return sendProblem(request, reply, 404, { detail: "There is no message with this id." });
      }
      const order: ReplayOrder = {
        environment,
        id,
        mappings: request.body.mappings,
        reason: request.body.reason,
        deliverAgain: request.body.deliverAgain,
        newOrders: request.body.newOrders,
        flowId: request.body.flowId,
        idempotencyKey: request.headers["idempotency-key"],
      };
      const refusal = roleRefusal(request, environment);
      if (refusal !== undefined) {
        await auditReplay(request, order, "refused", { refusal: "role" });
        return sendProblem(request, reply, 403, { detail: refusal });
      }
      const { message, replayed } = await replayOne(request, order);
      reply.code(replayed ? 200 : 201);
      return viewOf(message);
    },
  );

  /** Why a CONTRL is not sent again. */
  const NOT_SENT_AGAIN = {
    "not-failed":
      "The delivery of this acknowledgement was not given up: it is under way, or the partner has it.",
    "no-job":
      "The delivery of this acknowledgement is no longer in the dead-letter queue of the connectors: it was sent again, or removed, by hand.",
  } as const;

  app.withTypeProvider<ZodTypeProvider>().post(
    "/environments/:environment/messages/:id/acknowledgements/:sha256/resend",
    {
      config: { access: "operator" },
      schema: {
        params: z.strictObject({
          environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
          id: z.string(),
          sha256: z.string().regex(/^[0-9a-f]{64}$/),
        }),
        response: { 200: MessageAcknowledgements },
      },
    },
    async (request, reply) => {
      const { environment, id, sha256 } = request.params;
      const audited = (outcome: "success" | "refused", details: Record<string, string>) =>
        log === undefined
          ? undefined
          : audit(log, request, {
              action: "message.resend-acknowledgement",
              environment,
              targetType: "message",
              targetId: id,
              outcome,
              details: { sha256, ...details },
            });
      const unknown = () =>
        sendProblem(request, reply, 404, {
          detail: "This message sent no acknowledgement with this SHA-256.",
        });
      if (!MESSAGE_ID.test(id)) return unknown();
      const refusal = roleRefusal(
        request,
        environment,
        "An acknowledgement of production is sent again",
      );
      if (refusal !== undefined) {
        await audited("refused", { refusal: "role" });
        return sendProblem(request, reply, 403, { detail: refusal });
      }
      const outcome = await intake.resendAcknowledgement(environment, id, sha256);
      if (outcome === "unknown") return unknown();
      if (outcome !== "sent") {
        await audited("refused", { refusal: outcome });
        return sendProblem(request, reply, 409, { detail: NOT_SENT_AGAIN[outcome] });
      }
      await audited("success", {});
      const history = await intake.history(id);
      // Removed by retention between the two: there is nothing left to show.
      if (history === undefined) return unknown();
      return historyView(history).acknowledgements;
    },
  );

  app.withTypeProvider<ZodTypeProvider>().post(
    "/environments/:environment/messages/replays",
    {
      config: { access: "operator", assistant: true },
      schema: {
        params: z.strictObject({ environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/) }),
        headers: BulkHeaders,
        body: MessageBulkReplay,
        response: { 200: MessageBulkReplayResult },
      },
    },
    async (request, reply) => {
      // One request is up to 100 replays: far fewer of them than of other requests, per token.
      const limit = await bulkLimit(request);
      // `isAllowed` is true only for an allow list; the limit is `isExceeded`.
      if (!limit.isAllowed && limit.isExceeded) {
        reply.header("retry-after", String(limit.ttlInSeconds));
        return sendProblem(request, reply, 429, {
          code: "RATE_LIMITED",
          detail: `A token asks for ${BULK_REPLAYS_PER_MINUTE} bulk replays a minute at most. Try again in ${limit.ttlInSeconds} s.`,
        });
      }
      const { environment } = request.params;
      const key = request.headers["idempotency-key"];
      const { mappings, reason, deliverAgain } = request.body;
      // The same message twice in one action is replayed once.
      const ids = [...new Set(request.body.messageIds)];
      const versions = mappings?.map((m) => `${m.mappingId}@${m.version}`) ?? "flow";
      const summary = (outcome: "success" | "refused" | "error", details: AuditDetails) =>
        log === undefined
          ? undefined
          : audit(log, request, {
              action: "message.bulk-replay",
              environment,
              targetType: "messages",
              targetId: key,
              outcome,
              details: {
                versions,
                reason: reason ?? null,
                ...(deliverAgain === undefined ? {} : { deliverAgain }),
                messageIds: ids,
                ...details,
              },
            });
      const refusal = roleRefusal(request, environment);
      if (refusal !== undefined) {
        await summary("refused", { refusal: "role" });
        return sendProblem(request, reply, 403, { detail: refusal });
      }
      const items: z.input<typeof MessageBulkReplayItem>[] = [];
      try {
        for (const id of ids) {
          try {
            // One key per message, made from the action's: the same action sent again gives
            // back the replays it made, and makes those it did not.
            const { message, replayed } = await replayOne(request, {
              environment,
              id,
              mappings,
              reason,
              deliverAgain: deliverAgain?.includes(id),
              idempotencyKey: `${key}:${id}`,
              amongOthers: true,
            });
            items.push({
              messageId: id,
              outcome: replayed ? "already-replayed" : "replayed",
              replayId: message.id,
              status: null,
              code: null,
              detail: null,
            });
          } catch (error) {
            if (!(error instanceof ReplayRefused)) throw error;
            items.push({
              messageId: id,
              outcome: "refused",
              replayId: null,
              status: error.statusCode,
              code: error.problemCode ?? null,
              detail: error.message,
            });
          }
        }
      } catch (error) {
        // What was done stays done: the entry says what, and the same key resumes the rest.
        await summary("error", {
          done: items.length,
          replayIds: items.flatMap((item) =>
            item.outcome === "replayed" ? [item.replayId ?? ""] : [],
          ),
        });
        throw error;
      }
      const count = (outcome: string) => items.filter((item) => item.outcome === outcome).length;
      const result = {
        replayed: count("replayed"),
        alreadyReplayed: count("already-replayed"),
        refused: count("refused"),
        items,
      };
      await summary("success", {
        replayed: result.replayed,
        alreadyReplayed: result.alreadyReplayed,
        refused: result.refused,
        replayIds: items.flatMap((item) =>
          item.outcome === "replayed" ? [item.replayId ?? ""] : [],
        ),
      });
      return result;
    },
  );

  app.withTypeProvider<ZodTypeProvider>().get(
    "/messages/:id",
    {
      config: { access: "viewer" },
      schema: { params: z.strictObject({ id: z.string() }), response: { 200: Message } },
    },
    async (request, reply) => {
      const message = await found(intake, request.params.id);
      if (message === undefined || !visible(request, message.environment)) {
        return sendProblem(request, reply, 404, { detail: "There is no message with this id." });
      }
      return viewOf(message);
    },
  );
}

/** The message of an id, or undefined: an id that is not a UUID names none, without a query. */
function found(intake: IntakeService, id: string): Promise<StoredMessage | undefined> {
  return MESSAGE_ID.test(id) ? intake.get(id) : Promise.resolve(undefined);
}

/** One message to replay, as a request asks for it. */
interface ReplayOrder {
  readonly environment: string;
  readonly id: string;
  /** Undefined: the versions its flow runs now. */
  readonly mappings:
    | readonly { readonly mappingId: string; readonly version: number }[]
    | undefined;
  readonly reason: string | undefined;
  /** Whether the file may be delivered again, when it was already. */
  readonly deliverAgain: boolean | undefined;
  /** Whether the orders of a duplicate are new. */
  readonly newOrders?: boolean | undefined;
  /** The flow that handles it, for a message that had none. */
  readonly flowId?: string | undefined;
  /** One of the messages of a bulk replay. */
  readonly amongOthers?: true;
  readonly idempotencyKey: string | undefined;
}

/** Whether the caller's token has the environment of a record it asks for by id. */
function visible(request: FastifyRequest, environment: string): boolean {
  return request.token?.environments.some((allowed) => allowed === environment) ?? false;
}
