import type { SqlClient } from "./client.ts";

/*
  * Duplicate detection at intake (#97, packages/duplicates) on the unique partial indexes of the
  * schema: `messages_same_content` (environment, direction, partner, content) and
  * `interchanges_same_reference` (environment, direction, parties, control reference), each over the
  * originals only. Claiming the keys of a message is inserting it: the claim and the insertion are
  * one statement each in the intake's transaction, and two copies received at the same moment
  * cannot both be originals, since the second insertion waits for the first and then violates the
  * index; it is then recorded as the duplicate it is.
  */

/** A key of packages/duplicates: its kind and its value, a JSON array. */
export interface DuplicateKeyRecord {
  readonly kind: "content" | "interchange";
  readonly value: string;
}

/** The DuplicateStore of packages/duplicates, reading the owners from the schema. */
export class PgDuplicateStore {
  readonly #client: SqlClient;

  constructor(client: SqlClient) {
    this.#client = client;
  }

  /**
    * The keys already owned by another message, with their owner, in the order given. Nothing is
    * written here: the insertion of the message, in the same transaction, is the claim (see
    * recordIntake).
    */
  async claim(messageId: string, keys: readonly DuplicateKeyRecord[]) {
    const taken: { key: DuplicateKeyRecord; owner: string }[] = [];
    for (const key of keys) {
      const owner = await this.#owner(key, messageId);
      if (owner !== undefined) taken.push({ key, owner });
    }
    return taken;
  }

  async #owner(key: DuplicateKeyRecord, messageId: string): Promise<string | undefined> {
    const parts = JSON.parse(key.value) as (string | null)[];
    if (key.kind === "content") {
      const [environment, direction, partner, sha256] = parts;
      const [row] = (
        await this.#client.query<{ id: string }>(
          `SELECT m.id FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
            WHERE e.key = $1 AND m.direction = $2 AND m.partner_id IS NOT DISTINCT FROM $3::bigint
              AND m.file_sha256 = decode($4, 'hex') AND m.duplicate_of IS NULL AND m.id::text <> $5`,
          [environment, direction, partner, sha256, messageId],
        )
      ).rows;
      return row?.id;
    }
    const [
      environment,
      direction,
      senderId,
      senderQualifier,
      recipientId,
      recipientQualifier,
      reference,
    ] = parts;
    const [row] = (
      await this.#client.query<{ message_id: string }>(
        `SELECT i.message_id FROM api.interchanges i JOIN api.environments e ON e.id = i.environment_id
          WHERE e.key = $1 AND i.direction = $2 AND i.sender_id = $3 AND i.sender_qualifier = $4
            AND i.recipient_id = $5 AND i.recipient_qualifier = $6 AND i.control_reference = $7
            AND i.duplicate_of IS NULL AND i.message_id::text <> $8`,
        [
          environment,
          direction,
          senderId,
          senderQualifier,
          recipientId,
          recipientQualifier,
          reference,
          messageId,
        ],
      )
    ).rows;
    return row?.message_id;
  }
}

/** What the intake of the api knows of a file it received. */
export interface IntakeRecord {
  readonly environment: "test" | "production";
  readonly direction: "inbound" | "outbound";
  readonly partnerId: string | null;
  readonly contentSha256: string;
  readonly size: number;
  readonly fileName?: string;
  readonly interchanges: readonly {
    readonly sender: { readonly id: string; readonly qualifier?: string };
    readonly recipient: { readonly id: string; readonly qualifier?: string };
    readonly controlReference: string;
  }[];
}

export type IntakeVerdict =
  | { readonly id: string; readonly duplicate: false }
  | { readonly id: string; readonly duplicate: true; readonly duplicateOf: string };

const UNIQUE_VIOLATION = "23505";

/**
  * Records a received file as a message, an original or the duplicate of one, with its
  * interchanges, in the caller's transaction (which must be open). The check and the insertion run
  * under a savepoint: if a copy inserted at the same moment wins the unique index, the savepoint
  * is rolled back and the check runs again, and finds it.
  */
export async function recordIntake(
  client: SqlClient,
  intake: IntakeRecord,
): Promise<IntakeVerdict> {
  const store = new PgDuplicateStore(client);
  const content = JSON.stringify([
    intake.environment,
    intake.direction,
    intake.partnerId,
    intake.contentSha256,
  ]);
  const interchangeKey = (i: IntakeRecord["interchanges"][number]) =>
    JSON.stringify([
      intake.environment,
      intake.direction,
      i.sender.id,
      i.sender.qualifier ?? "",
      i.recipient.id,
      i.recipient.qualifier ?? "",
      i.controlReference,
    ]);
  for (let attempt = 1; ; attempt++) {
    await client.query("SAVEPOINT libredi_intake");
    try {
      const keys: DuplicateKeyRecord[] = [
        { kind: "content", value: content },
        ...intake.interchanges.map((i) => ({
          kind: "interchange" as const,
          value: interchangeKey(i),
        })),
      ];
      const taken = await store.claim("", keys);
      const original = taken[0]?.owner;
      await client.query(
        "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), $2) ON CONFLICT DO NOTHING",
        [intake.contentSha256, intake.size],
      );
      const [message] = (
        await client.query<{ id: string }>(
          `INSERT INTO api.messages (environment_id, direction, partner_id, file_sha256, file_name, state, duplicate_of)
            SELECT e.id, $2, $3::bigint, decode($4, 'hex'), $5, $6, $7::uuid FROM api.environments e WHERE e.key = $1
            RETURNING id`,
          [
            intake.environment,
            intake.direction,
            intake.partnerId,
            intake.contentSha256,
            intake.fileName ?? null,
            original === undefined ? "received" : "duplicate",
            original ?? null,
          ],
        )
      ).rows;
      if (message === undefined) throw new Error(`no environment ${intake.environment}`);
      for (const [position, interchange] of intake.interchanges.entries()) {
        const repeated = taken.find(
          (t) => t.key.kind === "interchange" && t.key.value === interchangeKey(interchange),
        );
        await client.query(
          `INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id, sender_qualifier,
              recipient_id, recipient_qualifier, control_reference, duplicate_of)
            SELECT m.id, $2, m.environment_id, m.direction, $3, $4, $5, $6, $7,
              (SELECT i.id FROM api.interchanges i WHERE i.message_id = $8::uuid AND i.control_reference = $7 AND i.duplicate_of IS NULL LIMIT 1)
            FROM api.messages m WHERE m.id = $1`,
          [
            message.id,
            position + 1,
            interchange.sender.id,
            interchange.sender.qualifier ?? "",
            interchange.recipient.id,
            interchange.recipient.qualifier ?? "",
            interchange.controlReference,
            repeated?.owner ?? null,
          ],
        );
      }
      await client.query("RELEASE SAVEPOINT libredi_intake");
      return original === undefined
        ? { id: message.id, duplicate: false }
        : { id: message.id, duplicate: true, duplicateOf: original };
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT libredi_intake");
      if ((error as { code?: string }).code !== UNIQUE_VIOLATION || attempt >= 3) throw error;
    }
  }
}
