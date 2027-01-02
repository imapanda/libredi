import { DatabaseError, type Result, type Transaction } from "./engine.ts";
import { contentKey, storeArchiveObject } from "./functions.ts";
import {
  type Direction,
  endpoints,
  flows,
  type MessageRow,
  messages,
  outputs,
  transitions,
  UNIQUE,
  versions,
} from "./schema.ts";

/*
 * The statements of the api's intake (services/api/src/storage/postgres.ts), which writes to the
 * tables of its own schema. Each is known by what it does, not by its whole text: a statement that
 * is written otherwise and does the same is still the same one.
 */

const rows = (found: Record<string, unknown>[]): Result => ({
  rows: found,
  rowCount: found.length,
});

const text = (value: unknown): string => String(value);
const optional = (value: unknown): string | null => (value == null ? null : String(value));

/** A message as the SELECT of the repository gives it. */
const messageRow = (message: MessageRow) => ({
  id: message.id,
  environment: message.environment,
  direction: message.direction,
  partner_id: message.partnerId,
  endpoint_id: message.endpointId,
  file_sha256: message.fileSha256,
  file_name: message.fileName,
  size: "0",
  state: message.state,
  duplicate_of: message.duplicateOf,
  replay_of: message.replayOf,
  received_at: message.receivedAt,
  error_code: message.error?.code ?? null,
  error_message: message.error?.message ?? null,
});

/** The first enabled flow of an endpoint in a direction. */
const flowOfEndpoint = (
  tx: Transaction,
  environment: string,
  direction: string,
  endpoint: string | null,
) =>
  tx
    .all(flows)
    .filter(
      (flow) =>
        flow.environment === environment &&
        flow.direction === direction &&
        flow.sourceEndpointId === endpoint,
    )
    .sort((a, b) => Number(a.id) - Number(b.id))[0];

/** The partner a file is recorded with: the intake's, or that of its endpoint's flow (#427). */
const recordedPartner = (
  tx: Transaction,
  environment: string,
  direction: string,
  partner: string | null,
  endpoint: string | null,
) => partner ?? flowOfEndpoint(tx, environment, direction, endpoint)?.partnerId ?? null;

const original = (
  tx: Transaction,
  environment: string,
  direction: string,
  partner: string | null,
  sha256: string,
) =>
  tx
    .all(messages)
    .find(
      (message) =>
        message.environment === environment &&
        message.direction === direction &&
        message.partnerId === partner &&
        message.fileSha256 === sha256 &&
        message.duplicateOf === null &&
        message.replayOf === null,
    );

const refused = (constraint: string) =>
  new DatabaseError(
    "23505",
    `duplicate key value violates unique constraint "${constraint}"`,
    constraint,
  );

interface Statement {
  readonly is: (text: string) => boolean;
  readonly run: (tx: Transaction, values: readonly unknown[], text: string) => Promise<Result>;
}

const STATEMENTS: readonly Statement[] = [
  {
    is: (text) => text.startsWith("INSERT INTO api.archive_objects"),
    async run(tx, [sha256]) {
      await storeArchiveObject(tx, text(sha256));
      return rows([]);
    },
  },
  {
    // The message, with its flow and partner found from its endpoint.
    is: (text) => text.includes("INSERT INTO api.messages"),
    async run(tx, values) {
      const [id, environment, direction, partner, endpoint, sha256, fileName] = values;
      const [state, duplicateOf, receivedAt, idempotencyKey] = values.slice(7);
      const inEnvironment = text(environment);
      const towards = text(direction) as Direction;
      const flow = flowOfEndpoint(tx, inEnvironment, towards, optional(endpoint));
      const ofPartner = tx
        .all(flows)
        .filter(
          (other) =>
            other.environment === inEnvironment &&
            other.direction === towards &&
            other.partnerId === partner,
        );
      const message: MessageRow = {
        id: text(id),
        environment: inEnvironment,
        direction: towards,
        partnerId: optional(partner) ?? flow?.partnerId ?? null,
        endpointId: tx.get(endpoints, text(endpoint)) === undefined ? null : optional(endpoint),
        flowId: flow?.id ?? (ofPartner.length === 1 ? (ofPartner[0]?.id ?? null) : null),
        fileSha256: text(sha256),
        fileName: optional(fileName),
        state: text(state) as "received" | "duplicate",
        duplicateOf: optional(duplicateOf),
        error: null,
        idempotencyKey: optional(idempotencyKey),
        receivedAt: receivedAt as Date,
        recordedAt: tx.database.clock(),
        replayOf: null,
        replayVersions: null,
      };
      if (
        message.duplicateOf === message.id ||
        (message.state === "duplicate") !== (message.duplicateOf !== null)
      ) {
        throw new DatabaseError("23514", "a duplicate, and only a duplicate, names its original");
      }
      // The unique indexes, in the order they were made, then the foreign key of duplicate_of.
      if ((await tx.unique(UNIQUE.message, message.id, message.id, messages)) !== undefined) {
        throw refused(UNIQUE.message);
      }
      if (message.idempotencyKey !== null) {
        const key = JSON.stringify([inEnvironment, message.idempotencyKey]);
        if ((await tx.unique(UNIQUE.idempotencyKey, key, message.id, messages)) !== undefined) {
          throw refused(UNIQUE.idempotencyKey);
        }
      }
      if (message.duplicateOf === null) {
        const key = contentKey(message);
        if ((await tx.unique(UNIQUE.content, key, message.id, messages)) !== undefined) {
          throw refused(UNIQUE.content);
        }
      } else {
        await tx.lock(messages, message.duplicateOf, "key share");
        if (tx.get(messages, message.duplicateOf) === undefined) {
          throw new DatabaseError("23503", "duplicate_of names no message");
        }
      }
      tx.put(messages, message.id, message);
      return { rows: [], rowCount: 1 };
    },
  },
  {
    is: (text) => text.includes("FROM api.messages m") && /m\.idempotency_key = \$2/.test(text),
    async run(tx, [environment, key]) {
      return rows(
        tx
          .all(messages)
          .filter(
            (message) => message.environment === environment && message.idempotencyKey === key,
          )
          .map(messageRow),
      );
    },
  },
  {
    is: (text) => text.includes("FROM api.messages m") && /WHERE m\.id = \$1$/.test(text),
    async run(tx, [id]) {
      const message = tx.get(messages, text(id));
      return rows(message === undefined ? [] : [messageRow(message)]);
    },
  },
  {
    // What a partner sent since two moments: $3, and $4.
    is: (text) => text.includes("FILTER (WHERE m.recorded_at"),
    async run(tx, [environment, partner, day, recent]) {
      const sent = tx
        .all(messages)
        .filter(
          (message) =>
            message.environment === environment &&
            message.partnerId === partner &&
            message.direction === "inbound" &&
            message.replayOf === null,
        );
      const since = (moment: unknown) =>
        sent.filter((message) => message.recordedAt >= (moment as Date).getTime()).length;
      return rows([{ files: String(since(day)), bytes: "0", recent: String(since(recent)) }]);
    },
  },
  {
    // The original of a content: before the record, or once the unique index refused it.
    is: (text) =>
      text.includes("FROM api.messages m") && text.includes("m.file_sha256 = decode($4, 'hex')"),
    async run(tx, values, statement) {
      const [environment, direction, partner, sha256] = values;
      const checking = statement.includes("m.id <> $5");
      const endpoint = optional(checking ? values[5] : values[4]);
      const towards = text(direction);
      const of = recordedPartner(tx, text(environment), towards, optional(partner), endpoint);
      const found = original(tx, text(environment), towards, of, text(sha256));
      return rows(
        found === undefined || (checking && found.id === values[4]) ? [] : [{ id: found.id }],
      );
    },
  },
  {
    // The flow of a message that is replayed (#885).
    is: (text) => text.startsWith("SELECT flow_id::text AS flow_id FROM api.messages WHERE id ="),
    async run(tx, [id]) {
      const message = tx.get(messages, text(id));
      return rows(message === undefined ? [] : [{ flow_id: message.flowId }]);
    },
  },
  {
    // The versions of a replay, by their mapping and their number: null for one that is not there.
    is: (text) => text.includes("FROM unnest($1::text[], $2::int[])"),
    async run(tx, [mappings, numbers]) {
      const all = tx.all(versions);
      return rows(
        (mappings as string[]).map((mapping, i) => {
          const number = (numbers as number[])[i];
          const found = all.find((row) => row.mappingId === mapping && row.version === number);
          return { id: found?.id ?? null };
        }),
      );
    },
  },
  {
    // A message, the one it replays, and so on up to the first (#868).
    is: (text) => text.startsWith("WITH RECURSIVE up AS"),
    async run(tx, [id]) {
      const chain: MessageRow[] = [];
      for (let next = optional(id); next !== null; next = chain.at(-1)?.replayOf ?? null) {
        const message = tx.get(messages, next);
        if (message === undefined) break;
        chain.push(message);
      }
      return rows(chain.map((message) => ({ id: message.id })));
    },
  },
  {
    // The messages of a file, by replays, and what each delivered: $2 is the one to be replayed.
    is: (text) => text.startsWith("WITH RECURSIVE family AS"),
    async run(tx, [first, asked]) {
      const all = tx.all(messages);
      const family = all.filter((message) => message.id === first);
      for (const message of family) family.push(...all.filter((m) => m.replayOf === message.id));
      const since = tx.get(messages, text(asked))?.receivedAt.getTime() ?? Number.NaN;
      const moves = tx.all(transitions);
      return rows(
        family
          .sort((a, b) => (a.id < b.id ? 1 : -1))
          .map((message) => ({
            id: message.id,
            state: message.state,
            errorCode: message.error?.code ?? null,
            inPart: (tx.get(outputs, message.id)?.files ?? []).some((f) => f.deliveredAt !== null),
            deliveredSince: moves.some(
              (move) => move.messageId === message.id && move.to === "delivered" && move.at > since,
            ),
          })),
      );
    },
  },
  {
    is: (text) => text.startsWith("SELECT pg_advisory_xact_lock("),
    async run(tx, values) {
      await tx.advisoryLock(values.map(String).join(":"));
      return rows([{}]);
    },
  },
];

/** A statement of the intake; undefined when it is none of them. */
export async function intakeStatement(
  tx: Transaction,
  statement: string,
  values: readonly unknown[],
): Promise<Result | undefined> {
  const words = statement.trim().replaceAll(/\s+/g, " ");
  return STATEMENTS.find((known) => known.is(words))?.run(tx, values, words);
}
