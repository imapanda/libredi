import { bigintId, type SqlClient } from "./client.ts";
import { recordable, recordableError } from "./errors.ts";

/*
 * The message store of the worker (services/worker, src/pipeline/ports.ts: MessageStore) on the
 * schema, through the functions of migration 0009: the worker reads and writes no table of api
 * itself. Every call goes through the client it is given, the connection of the job's transaction,
 * so that what a step records commits with the next job it sends and the removal of its own job.
 */

export type MessageState =
  | "received"
  | "parsed"
  | "validated"
  | "mapped"
  | "delivered"
  | "acknowledged"
  | "duplicate"
  | "failed";

/** A move, as @libredi/lifecycle writes it. */
export interface TransitionRecord {
  readonly from: MessageState;
  readonly to: MessageState;
  readonly at: Date;
  readonly component: string;
  /** For a move to `duplicate`: the message of the original. */
  readonly duplicateOf?: string;
  /** For a move to `delivered` in shadow mode: the files went to its folder, and to nobody. */
  readonly shadow?: true;
  readonly configuration?: {
    readonly flowId: string;
    readonly mappingVersionIds: readonly string[];
    readonly engine?: string;
  };
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly issues?: readonly {
      readonly code: string;
      readonly severity: "error" | "warning";
      readonly message: string;
      readonly expected: string | null;
      readonly found: string | null;
      readonly tag: string | null;
      readonly element: number | null;
      readonly component: number | null;
      readonly offset: number;
    }[];
    readonly issueCount?: number;
  };
}

/** One document of a message, as the console shows it: what the archive holds of it. */
export interface DocumentRecord {
  readonly sha256: string;
  readonly size: number;
  readonly reference?: string;
  readonly messageType?: string;
  readonly messageVersion?: string;
}

export interface OutputFileRecord {
  readonly name: string;
  readonly sha256: string;
  /** Needed when the archive has no row for the file yet. */
  readonly size?: number;
  readonly delivered?: boolean;
}

/** An inbound interchange as its UNB names it: the second duplicate key of ADR 5. */
export interface InterchangeKey {
  readonly sender: string;
  readonly senderQualifier: string;
  readonly recipient: string;
  readonly recipientQualifier: string;
  readonly reference: string;
}

/** An interchange of a message that an original claimed already: its position (from 1), and the original. */
export interface RepeatedInterchange {
  readonly position: number;
  readonly originalMessageId: string;
}

/** An acknowledgement (CONTRL) written for an interchange received, as it goes to the connectors. */
export interface AcknowledgementSentRecord {
  readonly sha256: string;
  readonly size: number;
  readonly name: string;
  /** The interchange answered: its place in the file, from 1, and its reference (UNB 0020). */
  readonly position: number;
  readonly interchange: string;
  readonly outcome: "accepted" | "partially_rejected" | "rejected";
  /** The control reference of the CONTRL itself. */
  readonly reference: string;
}

/** What a partner's CONTRL says of an outbound message it was matched with. */
export interface AcknowledgementReceivedRecord {
  readonly messageId: string;
  readonly outcome: "accepted" | "partially_rejected" | "rejected" | "received";
  /** False when it says the contrary of the answer the message has, which stays. */
  readonly applied: boolean;
}

export interface SentInterchangeRecord {
  readonly reference: string;
  readonly sender: string;
  readonly recipient: string;
  readonly senderQualifier?: string;
  readonly recipientQualifier?: string;
  readonly messages?: readonly string[];
}

export interface WorkerMessage {
  readonly id: string;
  readonly environment: "test" | "production";
  readonly flowId: string;
  readonly state: MessageState;
  readonly fileSha256: string;
  readonly fileName?: string;
  readonly outputs?: readonly OutputFileRecord[];
  readonly since?: Date;
  readonly sent?: SentInterchangeRecord;
  readonly partner?: string;
  /** The code of the error of a failed message, when what gives the message reads it (sentTo). */
  readonly errorCode?: string;
  /** For a replay (a message of its own, migration 0008): the message it repeats. */
  readonly replayOf?: string;
  /** For a replay: the mapping versions chosen, to run instead of those of the flow. */
  readonly mappingVersionIds?: readonly string[];
}

/** The id of a row of api.mapping_versions. */
const VERSION_ID = /^[1-9][0-9]{0,18}$/;

/** The mapping versions of a move: ids of api.mapping_versions, or kept as detail when they are not. */
function configuration(transition: TransitionRecord) {
  const ids = transition.configuration?.mappingVersionIds ?? [];
  const numeric = ids.every((id) => VERSION_ID.test(id));
  // The error stays in the history, without its issues: the message keeps those in its own error.
  const error =
    transition.error === undefined
      ? {}
      : { error: { code: transition.error.code, message: transition.error.message } };
  // The engine the mappings ran on, kept in the history with the move (#409).
  const engine =
    transition.configuration?.engine === undefined
      ? {}
      : { engine: transition.configuration.engine };
  // Delivered to the shadow folder, and to nobody (#806).
  const shadow = transition.shadow === true ? { shadow: true } : {};
  return {
    flowId:
      transition.configuration === undefined
        ? null
        : bigintId(transition.configuration.flowId, "flow"),
    mappingVersionIds: transition.configuration === undefined || !numeric ? null : ids,
    detail:
      transition.configuration !== undefined && !numeric
        ? { mappingVersions: ids, at: transition.at.toISOString(), ...engine, ...error, ...shadow }
        : { at: transition.at.toISOString(), ...engine, ...error, ...shadow },
  };
}

export class PgMessageStore {
  async get(client: SqlClient, id: string): Promise<WorkerMessage | undefined> {
    const [row] = (
      await client.query<{
        id: string;
        environment: string;
        flow_id: string | null;
        partner_id: string | null;
        state: MessageState;
        file_sha256: string;
        file_name: string | null;
        since: Date;
        replay_of: string | null;
        mapping_version_ids: string[] | null;
      }>("SELECT * FROM api.worker_message($1)", [id])
    ).rows;
    if (row === undefined) return undefined;
    const outputs = (
      await client.query<{ sha256: string; file_name: string; delivered: boolean }>(
        "SELECT * FROM api.worker_output_files($1)",
        [id],
      )
    ).rows;
    return {
      id: row.id,
      environment: row.environment === "production" ? "production" : "test",
      flowId: row.flow_id === null ? "" : String(row.flow_id),
      state: row.state,
      fileSha256: row.file_sha256,
      since: new Date(row.since),
      ...(row.file_name === null ? {} : { fileName: row.file_name }),
      ...(row.partner_id === null ? {} : { partner: String(row.partner_id) }),
      ...(row.replay_of === null ? {} : { replayOf: row.replay_of }),
      ...(row.mapping_version_ids === null ? {} : { mappingVersionIds: row.mapping_version_ids }),
      ...(outputs.length === 0
        ? {}
        : {
            outputs: outputs.map((file) => ({
              name: file.file_name,
              sha256: file.sha256,
              delivered: file.delivered,
            })),
          }),
    };
  }

  /** The move, if the message is still in `transition.from`: false (and nothing) otherwise. */
  async record(client: SqlClient, id: string, transition: TransitionRecord): Promise<boolean> {
    if (transition.to === "duplicate") {
      // The worker marks a duplicate for an interchange received already (#556), never for
      // content, which the intake checks: always of an original.
      if (transition.duplicateOf === undefined) {
        throw new Error(`the move of message ${id} to duplicate names no original`);
      }
      const [row] = (
        await client.query<{ moved: boolean }>(
          "SELECT api.worker_mark_duplicate($1, $2, $3, $4::jsonb) AS moved",
          [
            id,
            transition.component,
            transition.duplicateOf,
            JSON.stringify({ at: transition.at.toISOString() }),
          ],
        )
      ).rows;
      return row?.moved === true;
    }
    const error = transition.error === undefined ? undefined : recordableError(transition.error);
    const { flowId, mappingVersionIds, detail } = configuration({
      ...transition,
      ...(error === undefined ? {} : { error }),
    });
    const [row] = (
      await client.query<{ moved: boolean }>(
        "SELECT api.try_transition($1, $2, $3, $4, $5::jsonb, $6::bigint, $7::bigint[], $8::jsonb) AS moved",
        [
          id,
          transition.from,
          transition.to,
          transition.component,
          JSON.stringify(detail),
          flowId,
          mappingVersionIds,
          error === undefined ? null : JSON.stringify(error),
        ],
      )
    ).rows;
    return row?.moved === true;
  }

  /** One form of the documents of the message, in order; the same form again replaces it. */
  async setDocuments(
    client: SqlClient,
    id: string,
    form: "edifact" | "canonical",
    documents: readonly DocumentRecord[],
  ): Promise<void> {
    const records = documents.map((d) => ({
      sha256: d.sha256,
      size: d.size,
      ...(d.reference === undefined ? {} : { reference: d.reference }),
      ...(d.messageType === undefined ? {} : { messageType: d.messageType }),
      ...(d.messageVersion === undefined ? {} : { messageVersion: d.messageVersion }),
    }));
    await client.query("SELECT api.worker_record_documents($1, $2, $3::jsonb)", [
      id,
      form,
      JSON.stringify(records),
    ]);
  }

  /**
   * The output of the message, once, with the mapping versions that made it (ids of
   * api.mapping_versions; none are recorded when one is not such an id).
   */
  async setOutputs(
    client: SqlClient,
    id: string,
    outputs: readonly OutputFileRecord[],
    mappingVersionIds?: readonly string[],
  ): Promise<boolean> {
    const files = outputs.map((file) => ({
      sha256: file.sha256,
      fileName: file.name,
      ...(file.size === undefined ? {} : { size: file.size }),
    }));
    const versions = mappingVersionIds?.every((v) => VERSION_ID.test(v))
      ? [...mappingVersionIds]
      : null;
    const [row] = (
      await client.query<{ recorded: boolean }>(
        "SELECT api.worker_record_output($1, $2::bigint[], $3::jsonb) AS recorded",
        [id, versions, JSON.stringify(files)],
      )
    ).rows;
    return row?.recorded === true;
  }

  async markDelivered(client: SqlClient, id: string, sha256: string, at = new Date()) {
    const [row] = (
      await client.query<{ marked: "unknown" | "already" | "some" | "all" }>(
        "SELECT api.worker_mark_delivered($1, $2, $3) AS marked",
        [id, sha256, at],
      )
    ).rows;
    return row?.marked ?? "unknown";
  }

  /** Keeps what the partner answered to a file of the current output: the first one stays. */
  async recordReceipt(
    client: SqlClient,
    id: string,
    sha256: string,
    receipt: object,
  ): Promise<void> {
    await client.query("SELECT api.worker_record_receipt($1, $2, $3::jsonb)", [
      id,
      sha256,
      JSON.stringify(receipt),
    ]);
  }

  /**
   * Claims the interchanges of an inbound message, all or none (api.worker_claim_interchanges,
   * 0031): empty when it claimed them, else those an original claimed already, and it claimed none.
   */
  async claimInterchanges(
    client: SqlClient,
    id: string,
    interchanges: readonly InterchangeKey[],
  ): Promise<RepeatedInterchange[]> {
    const rows = (
      await client.query<{ repeated_position: number; original_message_id: string }>(
        "SELECT * FROM api.worker_claim_interchanges($1, $2::jsonb) ORDER BY repeated_position",
        [
          id,
          JSON.stringify(
            interchanges.map((key) => ({
              senderId: key.sender,
              senderQualifier: key.senderQualifier,
              recipientId: key.recipient,
              recipientQualifier: key.recipientQualifier,
              reference: key.reference,
            })),
          ),
        ],
      )
    ).rows;
    return rows.map((row) => ({
      position: Number(row.repeated_position),
      originalMessageId: row.original_message_id,
    }));
  }

  /**
   * The interchange an outbound message sent, and whether it asked its partner for a CONTRL
   * (undefined: not known, and a person is told when none comes).
   */
  async setSent(
    client: SqlClient,
    id: string,
    sent: SentInterchangeRecord,
    acknowledgementRequested?: boolean,
  ): Promise<void> {
    await client.query("SELECT api.worker_record_sent($1, $2, $3, $4, $5, $6, $7)", [
      id,
      sent.sender,
      sent.senderQualifier ?? "",
      sent.recipient,
      sent.recipientQualifier ?? "",
      sent.reference,
      acknowledgementRequested ?? null,
    ]);
  }

  /** The CONTRLs written for an inbound message, recorded as they are handed to the connectors. */
  async recordAcknowledgementsSent(
    client: SqlClient,
    id: string,
    acknowledgements: readonly AcknowledgementSentRecord[],
  ): Promise<void> {
    await client.query("SELECT api.worker_record_acknowledgements_sent($1, $2::jsonb)", [
      id,
      JSON.stringify(
        acknowledgements.map((given) => ({
          sha256: given.sha256,
          size: given.size,
          fileName: given.name,
          position: given.position,
          // As the file gives it, which may be refused for it: cut and cleaned, as an error is.
          interchangeReference: recordable(given.interchange, 35),
          outcome: given.outcome,
          controlReference: given.reference,
        })),
      ),
    ]);
  }

  /**
   * What the connectors say of the delivery of a file that is not an output of the message: false
   * when it is not one of its acknowledgements either.
   */
  async acknowledgementResult(
    client: SqlClient,
    id: string,
    result: {
      readonly sha256: string;
      readonly at: Date;
      /** Why it was not delivered; undefined: it was. */
      readonly error?: { readonly code: string; readonly message: string };
    },
  ): Promise<boolean> {
    const [row] = (
      await client.query<{ known: boolean }>(
        "SELECT api.worker_acknowledgement_result($1, $2, $3, $4, $5::jsonb) AS known",
        [
          id,
          result.sha256,
          result.error === undefined,
          result.at,
          result.error === undefined ? null : JSON.stringify(recordableError(result.error)),
        ],
      )
    ).rows;
    return row?.known === true;
  }

  /** What the CONTRL of the message `contrlId` says of the outbound messages it was matched with. */
  async recordAcknowledgementsReceived(
    client: SqlClient,
    contrlId: string,
    acknowledgements: readonly AcknowledgementReceivedRecord[],
  ): Promise<void> {
    await client.query("SELECT api.worker_record_acknowledgements_received($1, $2::jsonb)", [
      contrlId,
      JSON.stringify(acknowledgements),
    ]);
  }

  /**
   * The outbound messages sent to `partner` in an environment whose interchange has one of
   * `references` (what a CONTRL of that partner names), in one query (#426), with the interchange
   * they sent, whatever their state (#607), which is locked until the transaction ends.
   */
  async sentTo(
    client: SqlClient,
    environment: "test" | "production",
    partner: string,
    references: readonly string[],
  ): Promise<WorkerMessage[]> {
    const rows = (
      await client.query<{
        id: string;
        flow_id: string | null;
        partner_id: string | null;
        state: MessageState;
        error_code: string | null;
        file_sha256: string;
        file_name: string | null;
        since: Date;
        sender_id: string;
        sender_qualifier: string;
        recipient_id: string;
        recipient_qualifier: string;
        control_reference: string;
      }>("SELECT * FROM api.worker_sent_interchanges($1, $2, $3)", [
        environment,
        bigintId(partner, "partner"),
        [...new Set(references)],
      ])
    ).rows;
    return rows.map((row) => ({
      id: row.id,
      environment,
      flowId: row.flow_id === null ? "" : String(row.flow_id),
      state: row.state,
      ...(row.error_code === null ? {} : { errorCode: row.error_code }),
      fileSha256: row.file_sha256,
      since: new Date(row.since),
      ...(row.file_name === null ? {} : { fileName: row.file_name }),
      ...(row.partner_id === null ? {} : { partner: String(row.partner_id) }),
      sent: {
        reference: row.control_reference,
        sender: row.sender_id,
        recipient: row.recipient_id,
        ...(row.sender_qualifier === "" ? {} : { senderQualifier: row.sender_qualifier }),
        ...(row.recipient_qualifier === "" ? {} : { recipientQualifier: row.recipient_qualifier }),
      },
    }));
  }

  /**
   * Gives a received inbound message the flow that reads what its file holds, and returns it
   * (api.worker_route_message, 0050); "" when it has none.
   */
  async route(
    client: SqlClient,
    id: string,
    message: { readonly type: string; readonly version: string; readonly association: string },
  ): Promise<string> {
    const [row] = (
      await client.query<{ flow: string | null }>(
        "SELECT api.worker_route_message($1, $2, $3, $4)::text AS flow",
        [id, message.type, message.version, message.association],
      )
    ).rows;
    return row?.flow ?? "";
  }

  /**
   * For a replay: how the other messages of the same file left `received` (the messages it repeats
   * and their other replays), with the code of those that failed there (#606). Of two replays read
   * at the same moment, the second waits for the first.
   */
  async earlierReadings(
    client: SqlClient,
    id: string,
  ): Promise<{ to: MessageState; errorCode?: string }[]> {
    const { rows } = await client.query<{ to_state: MessageState; error_code: string | null }>(
      "SELECT * FROM api.worker_earlier_readings($1)",
      [id],
    );
    return rows.map((row) => ({
      to: row.to_state,
      ...(row.error_code === null ? {} : { errorCode: row.error_code }),
    }));
  }

  /** The identifiers of a partner (value and qualifier, empty when the scheme has none). */
  async partnerIdentifiers(
    client: SqlClient,
    partner: string,
  ): Promise<{ value: string; qualifier: string }[]> {
    return (
      await client.query<{ value: string; qualifier: string }>(
        "SELECT value, qualifier FROM api.worker_partner_identifiers($1)",
        [bigintId(partner, "partner")],
      )
    ).rows.map((row) => ({ value: row.value, qualifier: row.qualifier }));
  }

  /**
   * How many partners of an environment could own each of these senders, in their order
   * (api.worker_sender_partners, 0034): an identifier of the same value whose qualifier is the same
   * or empty. Counts, never who they are. One query, which reads the index on the values once per
   * sender: the worker bounds how many it asks about (MOST_SENDERS_PER_FILE).
   */
  async senderPartners(
    client: SqlClient,
    environment: string,
    senders: readonly { readonly value: string; readonly qualifier: string }[],
  ): Promise<number[]> {
    const { rows } = await client.query<{ count: number }>(
      `SELECT api.worker_sender_partners($1, s.value, s.qualifier) AS count
        FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS s(value, qualifier, position)
        ORDER BY s.position`,
      [environment, senders.map((s) => s.value), senders.map((s) => s.qualifier)],
    );
    return rows.map((row) => Number(row.count));
  }

  /** The delivered outbound messages of an environment, with the interchange they sent. */
  async awaitingAcknowledgement(
    client: SqlClient,
    environment: "test" | "production",
  ): Promise<WorkerMessage[]> {
    const rows = (
      await client.query<{
        id: string;
        partner_id: string | null;
        flow_id: string | null;
        since: Date;
        sender_id: string;
        sender_qualifier: string;
        recipient_id: string;
        recipient_qualifier: string;
        control_reference: string;
      }>("SELECT * FROM api.worker_awaiting_acknowledgement($1)", [environment])
    ).rows;
    const messages: WorkerMessage[] = [];
    for (const row of rows) {
      const message = await this.get(client, row.id);
      if (message === undefined) continue;
      messages.push({
        ...message,
        sent: {
          reference: row.control_reference,
          sender: row.sender_id,
          recipient: row.recipient_id,
          ...(row.sender_qualifier === "" ? {} : { senderQualifier: row.sender_qualifier }),
          ...(row.recipient_qualifier === ""
            ? {}
            : { recipientQualifier: row.recipient_qualifier }),
        },
      });
    }
    return messages;
  }
}

/** The numbering of the worker (References): api.allocate_reference, for the partner of the flow. */
export class PgReferences {
  async allocate(
    client: SqlClient,
    flow: { readonly id: string },
    _environment?: string,
  ): Promise<string> {
    const [row] = (
      await client.query<{ reference: string }>(
        "SELECT api.allocate_flow_reference($1::bigint) AS reference",
        [bigintId(flow.id, "flow")],
      )
    ).rows;
    return row?.reference as string;
  }
}
