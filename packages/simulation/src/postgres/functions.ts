import { randomUUID } from "node:crypto";
import { canMove, type State } from "@libredi/lifecycle";
import { HarnessError } from "../core/simulation.ts";
import { DatabaseError, type Table, type Transaction } from "./engine.ts";
import {
  type AcknowledgementRow,
  acknowledgements,
  counters,
  type Direction,
  documents,
  endpoints,
  flows,
  type InterchangeRow,
  identifiers,
  interchanges,
  type MessageRow,
  messages,
  outputs,
  transitions,
  UNIQUE,
  versions,
} from "./schema.ts";

/*
 * The functions of the schema `api` that the worker calls (packages/db/migrations), one by one:
 * the same rows locked in the same order, the same answers. `between()` marks where a function
 * runs one statement after another, and another transaction can commit in between.
 */

type Values = readonly unknown[];
type Rows = Record<string, unknown>[];
/** A function that gives rows, or a single value. */
type ApiFunction = (tx: Transaction, values: Values) => Promise<Rows | { readonly value: unknown }>;

const text = (value: unknown): string => String(value);
const optional = (value: unknown): string | null => (value == null ? null : String(value));
const json = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const nothing = { value: null };

/** What api.messages.error and api.transitions.detail hold at most, as the text of a jsonb (0003). */
const MOST_JSON_BYTES = 16_384;

/** The bytes of a jsonb as text, which has a space after each colon and each comma. */
const bytesOfJsonb = (value: unknown): number => {
  const spaced = JSON.stringify(value, null, 1).replaceAll(/\n */g, " ");
  return Buffer.byteLength(spaced.replaceAll(/([[{]) | ([\]}])/g, "$1$2"), "utf8");
};

/** Records that the archive holds a file: two transactions that store the same one wait. */
export async function storeArchiveObject(tx: Transaction, sha256: string): Promise<void> {
  await tx.unique(UNIQUE.archiveObject, sha256, sha256);
}

const since = (tx: Transaction, message: MessageRow): Date => {
  const moves = tx.all(transitions).filter((move) => move.messageId === message.id);
  return moves.length === 0
    ? message.receivedAt
    : new Date(Math.max(...moves.map((move) => move.at)));
};

/** SELECT ... WHERE id = $1 [AND state = $2] FOR UPDATE: the row as it is once locked. */
async function lockMessage(
  tx: Transaction,
  id: string,
  state?: string,
): Promise<MessageRow | undefined> {
  const matches = (row: MessageRow | undefined) =>
    row !== undefined && (state === undefined || row.state === state);
  if (!matches(tx.get(messages, id))) return undefined;
  await tx.lock(messages, id, "update");
  const row = tx.get(messages, id);
  return matches(row) ? row : undefined;
}

/** api.record_transition (0003, 0006), on a row its caller has locked. */
function recordTransition(
  tx: Transaction,
  message: MessageRow,
  to: State,
  component: string,
  detail: Record<string, unknown>,
  more: {
    flowId?: string | null;
    versions?: readonly string[] | null;
    error?: MessageRow["error"];
    duplicateOf?: string | null;
  } = {},
): void {
  if (more.error != null && to !== "failed") {
    throw new DatabaseError("22023", `an error goes with a move to failed, not to ${to}`);
  }
  if (bytesOfJsonb(more.error ?? {}) > MOST_JSON_BYTES || bytesOfJsonb(detail) > MOST_JSON_BYTES) {
    throw new DatabaseError("23514", `the error or the detail is over ${MOST_JSON_BYTES} bytes`);
  }
  if (to === "duplicate" && more.duplicateOf == null) {
    throw new DatabaseError("23514", "a duplicate names its original");
  }
  if (!canMove(message.state, to)) {
    throw new DatabaseError(
      "23503",
      `insert on table "transitions" violates foreign key constraint: no move from ${message.state} to ${to}`,
    );
  }
  tx.put(messages, message.id, {
    ...message,
    state: to,
    flowId: more.flowId ?? message.flowId,
    error: more.error ?? null,
    duplicateOf: to === "duplicate" ? (more.duplicateOf ?? null) : null,
  });
  const id = tx.database.serial();
  tx.put(transitions, text(id), {
    id,
    messageId: message.id,
    from: message.state,
    to,
    at: tx.database.clock(),
    component,
    versions: more.versions ?? null,
    detail,
  });
}

/** ORDER BY several columns of text. */
const order = (a: readonly string[], b: readonly string[]): number => {
  const i = a.findIndex((value, at) => value !== b[at]);
  return i === -1 ? 0 : (a[i] as string) < (b[i] as string) ? -1 : 1;
};

const interchangeKey = (row: Omit<InterchangeRow, "id" | "messageId" | "position" | "replay">) =>
  JSON.stringify([
    row.environment,
    row.direction,
    row.senderId,
    row.senderQualifier,
    row.recipientId,
    row.recipientQualifier,
    row.reference,
  ]);

/** The key of a message in the unique index on content (0008). */
export const contentKey = (
  row: Pick<MessageRow, "environment" | "direction" | "partnerId" | "fileSha256">,
) => JSON.stringify([row.environment, row.direction, row.partnerId, row.fileSha256]);

const lastInterchange = (tx: Transaction, messageId: string) =>
  tx
    .all(interchanges)
    .filter((row) => row.messageId === messageId)
    .sort((a, b) => b.position - a.position)[0];

/** The ids of a message, its replays, theirs, and so on. */
const replaysOf = (tx: Transaction, first: string): ReadonlySet<string> => {
  const family = new Set([first]);
  const all = tx.all(messages);
  for (let size = 0; size < family.size; ) {
    size = family.size;
    for (const row of all) if (family.has(row.replayOf ?? "")) family.add(row.id);
  }
  return family;
};

/**
 * Whether the interchanges of a replay are marked as a replay's (0049): another message of its file
 * holds some, or it repeats a duplicate.
 */
const heldByItsFile = (tx: Transaction, replay: MessageRow): boolean => {
  let first = replay;
  for (;;) {
    const repeated = first.replayOf === null ? undefined : tx.get(messages, first.replayOf);
    if (repeated === undefined) break;
    if (repeated.duplicateOf !== null) return true;
    first = repeated;
  }
  const family = replaysOf(tx, first.id);
  return tx
    .all(interchanges)
    .some((row) => row.messageId !== replay.id && family.has(row.messageId));
};

const awaiting = (tx: Transaction, environment: string): [MessageRow, InterchangeRow][] =>
  tx.all(messages).flatMap((message): [MessageRow, InterchangeRow][] => {
    if (message.environment !== environment || message.direction !== "outbound") return [];
    if (message.state !== "delivered") return [];
    const sent = lastInterchange(tx, message.id);
    return sent === undefined ? [] : [[message, sent]];
  });

const sentRow = (tx: Transaction, [message, sent]: [MessageRow, InterchangeRow]) => ({
  id: message.id,
  flow_id: message.flowId,
  partner_id: message.partnerId,
  file_sha256: message.fileSha256,
  file_name: message.fileName,
  since: since(tx, message),
  sender_id: sent.senderId,
  sender_qualifier: sent.senderQualifier,
  recipient_id: sent.recipientId,
  recipient_qualifier: sent.recipientQualifier,
  control_reference: sent.reference,
});

/** How many partners of an environment could own a sender. */
const sendersOf = (tx: Transaction, environment: unknown, value: unknown, qualifier: unknown) =>
  new Set(
    tx
      .all(identifiers)
      .filter(
        (row) =>
          row.environment === environment &&
          row.value === value &&
          (row.qualifier === "" || row.qualifier === qualifier),
      )
      .map((row) => row.partnerId),
  ).size;

export const API_FUNCTIONS: Readonly<Record<string, ApiFunction>> = {
  // 0009
  async worker_message(tx, [id]) {
    const message = tx.get(messages, text(id));
    if (message === undefined) return [];
    return [
      {
        id: message.id,
        environment: message.environment,
        direction: message.direction,
        flow_id: message.flowId,
        partner_id: message.partnerId,
        state: message.state,
        file_sha256: message.fileSha256,
        file_name: message.fileName,
        since: since(tx, message),
        replay_of: message.replayOf,
        mapping_version_ids: message.replayVersions,
      },
    ];
  },

  async worker_output_files(tx, [id]) {
    const files = tx.get(outputs, text(id))?.files ?? [];
    return [...files]
      .sort((a, b) => (a.fileName < b.fileName ? -1 : 1))
      .map((file) => ({
        sha256: file.sha256,
        file_name: file.fileName,
        delivered: file.deliveredAt !== null,
      }));
  },

  async try_transition(tx, [id, from, to, component, detail, flowId, mappings, error]) {
    const message = await lockMessage(tx, text(id), text(from));
    if (message === undefined) return { value: false };
    await tx.between();
    recordTransition(tx, message, text(to) as State, text(component), json(detail), {
      flowId: optional(flowId),
      versions: (mappings as string[] | null) ?? null,
      error: error == null ? null : json(error),
    });
    return { value: true };
  },

  async worker_record_output(tx, [id, mappingVersionIds, files]) {
    const message = await lockMessage(tx, text(id));
    await tx.between();
    if (tx.get(outputs, text(id)) !== undefined) return { value: false };
    const given = json<{ sha256: string; fileName: string }[]>(files);
    for (const file of given) await storeArchiveObject(tx, file.sha256);
    if (given.length === 0) throw new DatabaseError("22023", "an output has files");
    if (message === undefined) throw new DatabaseError("23503", `no message ${text(id)}`);
    if (new Set(given.map((file) => file.fileName)).size < given.length) {
      throw new DatabaseError("23505", "two files of an output have one name");
    }
    tx.put(outputs, message.id, {
      messageId: message.id,
      versions: (mappingVersionIds as string[] | null) ?? [],
      files: given.map((file) => ({
        sha256: file.sha256,
        fileName: file.fileName,
        deliveredAt: null,
        receipt: null,
      })),
    });
    return { value: true };
  },

  async worker_mark_delivered(tx, [id, sha256]) {
    await lockMessage(tx, text(id));
    await tx.between();
    const output = tx.get(outputs, text(id));
    if (output?.files.some((file) => file.sha256 === sha256) !== true) return { value: "unknown" };
    const due = output.files.some((file) => file.sha256 === sha256 && file.deliveredAt === null);
    if (!due) return { value: "already" };
    const files = output.files.map((file) =>
      file.sha256 === sha256 ? { ...file, deliveredAt: tx.database.clock() } : file,
    );
    tx.put(outputs, output.messageId, { ...output, files });
    return { value: files.every((file) => file.deliveredAt !== null) ? "all" : "some" };
  },

  /** In the transaction that marked the file delivered, which holds the message. */
  async worker_record_receipt(tx, [id, sha256, given]) {
    const output = tx.get(outputs, text(id));
    if (output !== undefined) {
      const files = output.files.map((file) =>
        file.sha256 === sha256 && file.receipt === null ? { ...file, receipt: json(given) } : file,
      );
      tx.put(outputs, output.messageId, { ...output, files });
    }
    return nothing;
  },

  async worker_record_sent(tx, [id, sender, senderQualifier, recipient, recipientQualifier, ref]) {
    const message = tx.get(messages, text(id));
    if (message?.direction !== "outbound") return nothing;
    const row = {
      environment: message.environment,
      direction: message.direction,
      senderId: text(sender),
      senderQualifier: text(senderQualifier ?? ""),
      recipientId: text(recipient),
      recipientQualifier: text(recipientQualifier ?? ""),
      reference: text(ref),
    };
    const position = (lastInterchange(tx, message.id)?.position ?? 0) + 1;
    for (const [index, key] of [
      [UNIQUE.interchangePosition, `${message.id} ${position}`],
      [UNIQUE.interchange, interchangeKey(row)],
    ] as const) {
      if ((await tx.unique(index, key, message.id)) === undefined) continue;
      const text = `duplicate key value violates unique constraint "${index}"`;
      throw new DatabaseError("23505", text, index);
    }
    const number = tx.database.serial();
    tx.put(interchanges, text(number), {
      ...row,
      id: number,
      messageId: message.id,
      position,
      replay: false,
    });
    // The foreign key to the message.
    await tx.lock(messages, message.id, "key share");
    return nothing;
  },

  async worker_awaiting_acknowledgement(tx, [environment]) {
    return awaiting(tx, text(environment)).map((pair) => sentRow(tx, pair));
  },

  // 0004 and 0009
  async allocate_flow_reference(tx, [flowId]) {
    const flow = tx.get(flows, text(flowId));
    if (flow === undefined) throw new DatabaseError("23503", `no flow ${text(flowId)}`);
    const key = `${flow.environment} ${flow.partnerId} interchange`;
    await tx.lock(counters, key, "no key update");
    const counter = tx.get(counters, key) ?? { next: 1, prefix: "", width: 0 };
    tx.put(counters, key, { ...counter, next: counter.next + 1 });
    const { prefix, width } = counter;
    const digits = String(counter.next);
    if ((width > 0 && digits.length > width) || prefix.length + digits.length > 14) {
      throw new DatabaseError("22003", `the counter of partner ${flow.partnerId} is full`);
    }
    return { value: `${prefix}${digits.padStart(width, "0")}` };
  },

  // 0033, for the versions of a run, which are all promoted
  async replay_message(tx, [id, , chosen, , key]) {
    const original = tx.get(messages, text(id));
    if (original === undefined) throw new DatabaseError("23503", `no message ${text(id)}`);
    await tx.lock(messages, original.id, "share");
    const message = tx.get(messages, original.id) as MessageRow;
    const earlier = () => {
      const found = tx
        .all(messages)
        .find((row) => row.environment === message.environment && row.idempotencyKey === key);
      if (found !== undefined && found.replayOf !== message.id) {
        throw new DatabaseError("23505", `the key ${text(key)} was used for another message`);
      }
      return found;
    };
    const made = key == null ? undefined : earlier();
    if (made !== undefined) return { value: made.id };
    if (!["failed", "delivered", "acknowledged"].includes(message.state)) {
      throw new DatabaseError("55000", `message ${message.id} is ${message.state}`);
    }
    const flow = message.flowId === null ? undefined : tx.get(flows, message.flowId);
    if (flow === undefined) throw new DatabaseError("22023", "the message has no flow");
    const mappingOf = (version: string) => tx.get(versions, version)?.mappingId;
    const given = (chosen as string[] | null) ?? [];
    const wanted = flow.versionIds.map(mappingOf);
    if (given.map(mappingOf).join() !== wanted.join()) {
      throw new DatabaseError("22023", "the versions are not those of the mappings of the flow");
    }
    await tx.between();
    const replay: MessageRow = {
      ...message,
      id: randomUUID(),
      state: "received",
      duplicateOf: null,
      error: null,
      idempotencyKey: optional(key),
      receivedAt: new Date(tx.startedAt),
      recordedAt: tx.database.clock(),
      replayOf: message.id,
      replayVersions: given,
    };
    if (replay.idempotencyKey !== null) {
      const index = JSON.stringify([replay.environment, replay.idempotencyKey]);
      if ((await tx.unique(UNIQUE.idempotencyKey, index, replay.id)) !== undefined) {
        return { value: earlier()?.id ?? null };
      }
    }
    await tx.unique(UNIQUE.message, replay.id, replay.id);
    tx.put(messages, replay.id, replay);
    return { value: replay.id };
  },

  // 0015
  async worker_record_documents(tx, [id, form, given]) {
    const message = await lockMessage(tx, text(id));
    if (message === undefined) throw new DatabaseError("23503", `no message ${text(id)}`);
    const records = json<{ sha256: string }[]>(given);
    for (const [i, { sha256 }] of records.entries()) {
      await storeArchiveObject(tx, sha256);
      const key = `${message.id} ${i + 1}`;
      const before = tx.get(documents, key);
      tx.put(documents, key, {
        messageId: message.id,
        position: i + 1,
        edifact: form === "edifact" ? sha256 : (before?.edifact ?? null),
        canonical: form === "canonical" ? sha256 : (before?.canonical ?? null),
      });
    }
    return nothing;
  },

  // 0017
  async worker_awaiting_acknowledgement_of(tx, [environment, partnerId, references]) {
    return awaiting(tx, text(environment))
      .filter(
        ([message, sent]) =>
          message.partnerId === text(partnerId) &&
          (references as string[]).includes(sent.reference),
      )
      .sort(([a], [b]) => (a.id < b.id ? -1 : 1))
      .map((pair) => sentRow(tx, pair));
  },

  async worker_partner_identifiers(tx, [partnerId]) {
    return tx
      .all(identifiers)
      .filter((row) => row.partnerId === text(partnerId))
      .map(({ value, qualifier }) => ({ value, qualifier }))
      .sort((a, b) => order([a.value, a.qualifier], [b.value, b.qualifier]));
  },

  // 0020
  async worker_flow(tx, [id, chosen]) {
    const flow = tx.get(flows, text(id));
    if (flow === undefined) return [];
    const ids = (chosen as string[] | null) ?? flow.versionIds;
    return [
      {
        id: flow.id,
        environment: flow.environment,
        is_production: flow.environment === "production",
        direction: flow.direction,
        syntax: "edifact",
        message_type: flow.messageType,
        message_version: flow.messageVersion,
        association_code: flow.associationCode,
        acknowledgement: flow.acknowledgement,
        settings: structuredClone(flow.settings),
        enabled: true,
        source_endpoint: tx.get(endpoints, flow.sourceEndpointId)?.name ?? null,
        destination_endpoint: tx.get(endpoints, flow.destinationEndpointId)?.name ?? null,
        mappings: ids.flatMap((versionId) => {
          const version = tx.get(versions, versionId);
          if (version === undefined) return [];
          const { id: _, ...rest } = structuredClone(version);
          return [{ versionId, ...rest }];
        }),
      },
    ];
  },

  // 0031
  async worker_claim_interchanges(tx, [id, given]) {
    const message = tx.get(messages, text(id));
    if (message?.direction !== "inbound") {
      throw new DatabaseError("P0002", `no inbound message ${text(id)}`);
    }
    await tx.lock(messages, message.id, "no key update");
    if (tx.all(interchanges).some((row) => row.messageId === message.id)) return [];
    type Item = Record<
      "senderId" | "senderQualifier" | "recipientId" | "recipientQualifier" | "reference",
      string
    >;
    const items = json<Item[]>(given).map((item, i) => {
      const row = { ...item, environment: message.environment, direction: "inbound" as Direction };
      return { row, position: i + 1, key: interchangeKey(row) };
    });
    const columns = ({ row }: (typeof items)[number]) => [
      row.senderId,
      row.senderQualifier,
      row.recipientId,
      row.recipientQualifier,
      row.reference,
    ];
    items.sort((a, b) => order(columns(a), columns(b)) || a.position - b.position);
    // 0049: a replay claims what no other message of its file holds, unless it repeats a duplicate.
    const replay = message.replayOf !== null && heldByItsFile(tx, message);
    const repeated: Rows = [];
    for (const { row, position, key } of items) {
      await tx.between();
      const taken = replay ? undefined : await tx.unique(UNIQUE.interchange, key, message.id);
      if (taken !== undefined) {
        repeated.push({ repeated_position: position, original_message_id: taken });
        continue;
      }
      await tx.unique(UNIQUE.interchangePosition, `${message.id} ${position}`, message.id);
      const number = tx.database.serial();
      tx.put(interchanges, text(number), {
        ...row,
        id: number,
        messageId: message.id,
        position,
        replay,
      });
    }
    if (repeated.length > 0) {
      // It claims all or none: what it inserted goes, with its keys.
      for (const row of tx.all(interchanges).filter((own) => own.messageId === message.id)) {
        tx.remove(interchanges, text(row.id));
        tx.remove({ name: UNIQUE.interchange }, interchangeKey(row));
        tx.remove({ name: UNIQUE.interchangePosition }, `${message.id} ${row.position}`);
      }
    }
    return repeated.sort((a, b) => Number(a["repeated_position"]) - Number(b["repeated_position"]));
  },

  async worker_mark_duplicate(tx, [id, component, duplicateOf, detail]) {
    const message = await lockMessage(tx, text(id), "received");
    if (message === undefined) return { value: false };
    const original = text(duplicateOf);
    const claims = tx
      .all(interchanges)
      .some(
        (row) =>
          row.messageId === original &&
          row.environment === message.environment &&
          row.direction === "inbound" &&
          !row.replay,
      );
    if (original === message.id || !claims) {
      throw new DatabaseError("22023", `message ${original} is not an original`);
    }
    // A duplicate leaves the unique index on content, which has originals only.
    const content: Table<string> = { name: UNIQUE.content };
    const key = contentKey(message);
    if (tx.get(content, key) === message.id) {
      await tx.lock(content, key, "update");
      tx.remove(content, key);
    }
    recordTransition(
      tx,
      message,
      "duplicate",
      text(component),
      { ...json<Record<string, unknown>>(detail), duplicate: "interchange" },
      { duplicateOf: original },
    );
    // Then the foreign key of duplicate_of, which keeps the original from going away.
    await tx.lock(messages, original, "key share");
    return { value: true };
  },

  // 0037 and 0038
  async worker_sent_interchanges(tx, [environment, partnerId, references]) {
    const found = tx
      .all(messages)
      .filter((row) => row.environment === environment && row.partnerId === text(partnerId))
      .flatMap((row): [string, InterchangeRow][] => {
        const sent = row.direction === "outbound" ? lastInterchange(tx, row.id) : undefined;
        const named = sent !== undefined && (references as string[]).includes(sent.reference);
        return named ? [[row.id, sent]] : [];
      })
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const given: Rows = [];
    for (const [id, sent] of found) {
      await tx.lock(messages, id, "update");
      const message = tx.get(messages, id) as MessageRow;
      const { code } = message.error ?? { code: null };
      given.push({ ...sentRow(tx, [message, sent]), state: message.state, error_code: code });
    }
    return given;
  },

  async worker_earlier_readings(tx, [id]) {
    let first = tx.get(messages, text(id));
    while (first?.replayOf != null) first = tx.get(messages, first.replayOf);
    if (first === undefined) return [];
    await tx.lock(messages, first.id, "no key update");
    await tx.between();
    const family = replaysOf(tx, first.id);
    return tx
      .all(transitions)
      .filter((move) => move.from === "received" && family.has(move.messageId))
      .filter((move) => move.messageId !== id)
      .sort((a, b) => a.id - b.id)
      .map((move) => ({
        to_state: move.to,
        error_code: (move.detail["error"] as { code?: string } | undefined)?.code ?? null,
      }));
  },

  // 0038. Whether an interchange asked for its CONTRL, and since when it is awaited, is left out:
  // the alerts and the metrics read it, not the pipeline.
  async worker_record_acknowledgements_sent(tx, [id, given]) {
    const message = tx.get(messages, text(id));
    if (message?.direction !== "inbound") {
      throw new DatabaseError("P0002", `no inbound message ${text(id)}`);
    }
    const records = json<{ sha256: string; position: number; outcome: string }[]>(given);
    for (const sha256 of records.map((one) => one.sha256).sort()) {
      await storeArchiveObject(tx, sha256);
    }
    for (const { sha256 } of records) {
      const file = `${message.id} acknowledgement-sent ${sha256}`;
      if ((await tx.unique(UNIQUE.messageFile, file, message.id)) !== undefined) {
        throw new DatabaseError("23505", "the file is recorded", UNIQUE.messageFile);
      }
    }
    // The foreign key to the message.
    await tx.lock(messages, message.id, "key share");
    for (const { sha256, position, outcome } of records) {
      const key = `${message.id} ${position}`;
      if ((await tx.unique(UNIQUE.acknowledgementSent, key, message.id)) !== undefined) {
        throw new DatabaseError("23505", "the interchange is answered", UNIQUE.acknowledgementSent);
      }
      const number = tx.database.serial();
      tx.put(acknowledgements, text(number), {
        id: number,
        messageId: message.id,
        role: "acknowledgement-sent",
        sha256,
        position,
        outcome,
        delivered: null,
        contrlMessageId: null,
        applied: null,
      });
    }
    return nothing;
  },

  async worker_acknowledgement_result(tx, [id, sha256, delivered]) {
    const own = tx
      .all(acknowledgements)
      .filter((row) => row.messageId === id && row.role === "acknowledgement-sent")
      .filter((row) => row.sha256 === sha256);
    for (const { id: number } of own) {
      await tx.lock(acknowledgements, text(number), "no key update");
      const row = tx.get(acknowledgements, text(number)) as AcknowledgementRow;
      const told = delivered === true || row.delivered === true;
      tx.put(acknowledgements, text(number), { ...row, delivered: told });
    }
    return { value: own.length > 0 };
  },

  async worker_record_acknowledgements_received(tx, [contrlId, given]) {
    const contrl = tx.get(messages, text(contrlId));
    const records = json<{ messageId: string; outcome: string; applied: boolean }[]>(given);
    if (contrl?.direction === "inbound") {
      // The file, of each message it answers, whether or not that was sent to this partner.
      const fresh: string[] = [];
      for (const messageId of new Set(records.map((record) => record.messageId))) {
        const file = `${messageId} acknowledgement-received ${contrl.fileSha256}`;
        const taken = await tx.unique(UNIQUE.messageFile, file, messageId);
        if (taken === undefined) fresh.push(messageId);
      }
      for (const messageId of fresh) await tx.lock(messages, messageId, "key share");
      if (fresh.some((messageId) => tx.get(messages, messageId) === undefined)) {
        throw new DatabaseError("23503", "the CONTRL answers no message");
      }
    }
    for (const { messageId, outcome, applied } of records) {
      const message = tx.get(messages, messageId);
      const sent = lastInterchange(tx, messageId);
      if (
        contrl?.direction !== "inbound" ||
        message?.direction !== "outbound" ||
        message.partnerId !== contrl.partnerId ||
        sent === undefined
      ) {
        throw new DatabaseError("22023", "the CONTRL answers a message not sent to its partner");
      }
      const key = `${contrl.id} ${messageId}`;
      if ((await tx.unique(UNIQUE.acknowledgementReceived, key, key)) !== undefined) {
        throw new DatabaseError("23505", "recorded already", UNIQUE.acknowledgementReceived);
      }
      await tx.lock(messages, contrl.id, "key share");
      const number = tx.database.serial();
      tx.put(acknowledgements, text(number), {
        id: number,
        messageId,
        role: "acknowledgement-received",
        sha256: contrl.fileSha256,
        position: sent.position,
        outcome,
        delivered: null,
        contrlMessageId: contrl.id,
        applied,
      });
    }
    return nothing;
  },

  // 0050 (#904): the flow of an inbound file is the one that reads its first message.
  async worker_route_message(tx, [id, type, version, association]) {
    const asked = text(id);
    if (tx.get(messages, asked) === undefined)
      throw new DatabaseError("P0002", `no message ${asked}`);
    await tx.lock(messages, asked, "no key update");
    const message = tx.get(messages, asked) as MessageRow;
    const routed = message.direction === "inbound" && message.state === "received";
    if (!routed || message.replayOf !== null || message.partnerId === null) {
      return { value: message.flowId };
    }
    const reading = tx
      .all(flows)
      .filter(
        (flow) =>
          flow.environment === message.environment &&
          flow.partnerId === message.partnerId &&
          flow.direction === "inbound" &&
          flow.messageType === type &&
          flow.messageVersion.replaceAll(".", "") === version &&
          [flow.sourceEndpointId, null].includes(message.endpointId),
      );
    const code = (flow: (typeof reading)[number]) => flow.associationCode === (association ?? "");
    const [found] = reading
      .filter((flow) => reading.length === 1 || flow.associationCode === "" || code(flow))
      .sort(
        (a, b) =>
          Number(code(b)) - Number(code(a)) ||
          Number(b.id === message.flowId) - Number(a.id === message.flowId) ||
          Number(a.id) - Number(b.id),
      );
    if (found !== undefined && found.id !== message.flowId) {
      tx.put(messages, message.id, { ...message, flowId: found.id });
    }
    return { value: found?.id ?? message.flowId };
  },

  // 0034
  async worker_sender_partners(tx, [environment, value, qualifier]) {
    if (Array.isArray(value)) {
      // Asked for several senders in one statement (#719): one row each, in their order.
      const counts = value.map((one, i) =>
        sendersOf(tx, environment, one, (qualifier as string[])[i]),
      );
      return counts.map((count) => ({ count }));
    }
    return { value: sendersOf(tx, environment, value, qualifier) };
  },
};

/** The function of a statement such as `SELECT * FROM api.worker_message($1)`, and its alias. */
export function apiCall(
  statement: string,
): { readonly name: string; readonly run: ApiFunction; readonly alias: string } | undefined {
  const call = /^SELECT\s(?:[\w*,\s]+\sFROM\s)?api\.(\w+)\(/.exec(statement.trim());
  if (call === null) return undefined;
  const name = call[1] as string;
  const run = API_FUNCTIONS[name];
  if (run === undefined) {
    throw new HarnessError(
      `the simulated database has no function api.${name}. Write it in packages/simulation/src/postgres/functions.ts, from its migration: see "Teach the model" in packages/simulation/README.md`,
    );
  }
  return { name, run, alias: /\sAS\s(\w+)$/.exec(statement.trim())?.[1] ?? name };
}
