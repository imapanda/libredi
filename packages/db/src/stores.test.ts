import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { PgDuplicateStore, recordIntake } from "./stores/duplicates.ts";
import { PgMessageStore, PgReferences, type TransitionRecord } from "./stores/messages.ts";
import { PgTokenRepository, type TokenRecord } from "./stores/tokens.ts";
import { freshDatabase, sqlState, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * The stores of the services on the schema, each as the role of its service: the worker's message
 * store and numbering (through the functions of 0009 only), the api's tokens and intake.
 */

const hex = (text: string) => createHash("sha256").update(text).digest("hex");

describe.skipIf(TEST_DATABASE_URL === "")("the stores of the services", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  let environment: number;
  let partner: number;
  let flow: number;
  let made = 0;

  const one = async (sql: string, values: unknown[] = []) =>
    (await pool.query(sql, values)).rows[0] as { id: unknown; error: unknown };

  /** Runs `work` in a transaction, as `role`, and commits it. */
  async function as<T>(role: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${role}`);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** A message of the flow, received, as the intake of the api records it. */
  async function message(
    direction: "inbound" | "outbound" = "inbound",
    of: { partner: number; flow: number } = { partner, flow },
  ): Promise<string> {
    const content = hex(`message ${made++}`);
    await pool.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), 1)",
      [content],
    );
    return String(
      (
        await one(
          "INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256, file_name) VALUES ($1, $2, $3, $4, decode($5, 'hex'), 'file.edi') RETURNING id",
          [environment, direction, of.partner, of.flow, content],
        )
      ).id,
    );
  }

  const move = (
    from: TransitionRecord["from"],
    to: TransitionRecord["to"],
    extra: Partial<TransitionRecord> = {},
  ): TransitionRecord => ({
    from,
    to,
    at: new Date(),
    component: "worker",
    ...extra,
  });

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    pool = new pg.Pool({ connectionString: database.url, max: 6 });
    environment = Number(
      (await one("INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id"))
        .id,
    );
    partner = Number(
      (
        await one(
          "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail') RETURNING id",
          [environment],
        )
      ).id,
    );
    flow = Number(
      (
        await one(
          "INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version) VALUES ($1, $2, 'orders', 'inbound', 'ORDERS', 'D.96A') RETURNING id",
          [environment, partner],
        )
      ).id,
    );
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  describe("the worker's message store", () => {
    const store = new PgMessageStore();

    it("reads a message as the worker sees it, without access to the tables", async () => {
      const id = await message();
      const seen = await as("libredi_worker", (client) => store.get(client, id));
      expect(seen).toMatchObject({
        id,
        environment: "test",
        flowId: String(flow),
        state: "received",
        fileName: "file.edi",
        partner: String(partner),
      });
      expect(seen?.fileSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(
        await as("libredi_worker", (client) =>
          store.get(client, "0190c2a4-7b2e-7c3d-8e4f-000000000000"),
        ),
      ).toBeUndefined();
      await expect(
        as("libredi_worker", (client) => client.query("SELECT * FROM api.messages")),
      ).rejects.toThrow(/permission denied/);
    });

    it("records a move only from the state it expects, inside the job's transaction, and keeps going after a refusal", async () => {
      const id = await message();
      const moved = await as("libredi_worker", async (client) => [
        await store.record(client, id, move("received", "parsed")),
        // Another attempt moved it already: false, and the transaction is not aborted.
        await store.record(client, id, move("received", "parsed")),
        await store.record(client, id, move("parsed", "validated")),
        await store.record(
          client,
          id,
          move("validated", "failed", { error: { code: "X", message: "No." } }),
        ),
      ]);
      expect(moved).toEqual([true, false, true, true]);
      const rows = (
        await pool.query(
          "SELECT from_state, to_state, component, login_role FROM api.transitions WHERE message_id = $1 ORDER BY id",
          [id],
        )
      ).rows;
      expect(rows.map((r) => `${r.from_state}>${r.to_state}`)).toEqual([
        "received>parsed",
        "parsed>validated",
        "validated>failed",
      ]);
      expect(
        (await one("SELECT state, error FROM api.messages WHERE id = $1", [id])).error,
      ).toEqual({ code: "X", message: "No." });
    });

    it("keeps the error of a failed move in the history, and its issues in the message", async () => {
      const id = await message();
      const issues = [
        {
          code: "UNT_COUNT_MISMATCH",
          severity: "error" as const,
          message: "The count is wrong.",
          expected: "12",
          found: "11",
          tag: "UNT",
          element: 1,
          component: null,
          offset: 412,
        },
      ];
      await as("libredi_worker", async (client) => {
        await store.record(client, id, move("received", "parsed"));
        await store.record(
          client,
          id,
          move("parsed", "failed", {
            error: {
              code: "UNT_COUNT_MISMATCH",
              message: "The count is wrong.",
              issues,
              issueCount: 1,
            },
          }),
        );
      });
      const detail = (
        await pool.query(
          "SELECT detail FROM api.transitions WHERE message_id = $1 AND to_state = 'failed'",
          [id],
        )
      ).rows[0]?.detail;
      expect(detail.error).toEqual({ code: "UNT_COUNT_MISMATCH", message: "The count is wrong." });
      expect(detail.at).toEqual(expect.any(String));
      expect((await one("SELECT error FROM api.messages WHERE id = $1", [id])).error).toEqual({
        code: "UNT_COUNT_MISMATCH",
        message: "The count is wrong.",
        issues,
        issueCount: 1,
      });
    });

    it("records an error whatever the file put in it, within what the database takes", async () => {
      const errorOf = async (error: NonNullable<TransitionRecord["error"]>) => {
        const id = await message();
        const recorded = await as("libredi_worker", (client) =>
          store.record(client, id, move("received", "failed", { error })),
        );
        expect(recorded).toBe(true);
        const row: Record<string, unknown> = await one(
          `SELECT m.error, t.detail -> 'error' ->> 'message' AS kept FROM api.messages m
            JOIN api.transitions t ON t.message_id = m.id WHERE m.id = $1`,
          [id],
        );
        // The history keeps the same words as the message.
        expect(row["kept"]).toBe((row["error"] as { message: string }).message);
        return row["error"] as typeof error;
      };
      const issue = (found: string) => ({
        code: "INVALID_CHARACTER",
        severity: "error" as const,
        message: `The value ${found} is wrong`,
        expected: found,
        found,
        tag: "BGM",
        element: 1,
        component: 1,
        offset: 90,
      });
      // Every byte value: the control characters are shown as what cannot be, a line break is kept.
      const bytes = String.fromCharCode(...Array.from({ length: 256 }, (_, byte) => byte));
      const every = await errorOf({ code: "X", message: bytes, issues: [issue(bytes)] });
      const control = (byte: number) =>
        (byte < 0x20 && byte !== 0x09 && byte !== 0x0a) || (byte >= 0x7f && byte <= 0x9f);
      const printable = [...bytes]
        .map((char) => (control(char.charCodeAt(0)) ? "\uFFFD" : char))
        .join("");
      expect(every.message).toBe(printable);
      expect(every.issues?.[0]?.offset).toBe(90);
      // What JSON writes as an escape is not taken for one.
      expect((await errorOf({ code: "X", message: "\\u0000" })).message).toBe("\\u0000");
      // Half of a pair, as a text cut in the middle of an emoji leaves, and a pair at the cut.
      const half = await errorOf({ code: "X", message: "a\ud83d b", issues: [issue("\udcc4")] });
      expect(half.message).toBe("a\uFFFD b");
      expect(half.issues?.[0]?.found).toBe("\uFFFD");
      for (const at of [1997, 1998, 1999, 2000]) {
        const { message } = await errorOf({ code: "X", message: `${"a".repeat(at)}\u{1F4C4}bcd` });
        expect(message.isWellFormed()).toBe(true);
        expect(message).not.toContain("\uFFFD");
        expect(message.length).toBeLessThanOrEqual(2000);
      }
      // Texts of 20,000 characters, the widest ones, and more issues than fit: the first are kept.
      for (const wide of ["\u20ac", '"', "\u0001", "\u{1F4C4}"]) {
        const long = wide.repeat(20_000);
        const error = await errorOf({
          code: "X",
          message: long,
          issues: Array.from({ length: 200 }, () => issue(long)),
          issueCount: 200,
        });
        expect(error.message.length, wide).toBeGreaterThan(1900);
        expect(error.message.endsWith("\u2026")).toBe(true);
        expect(error.issues?.length, wide).toBeGreaterThanOrEqual(1);
        expect(error.issueCount).toBe(200);
      }
    });

    it("audits a file refused for its sender, and a CONTRL too, and no other failure", async () => {
      const id = await message();
      const contrl = await message();
      const audited = async (message: string) =>
        (
          await pool.query(
            "SELECT actor_kind, actor, action, entity_type, details FROM api.audit_log WHERE entity_id = $1",
            [message],
          )
        ).rows;
      await as("libredi_worker", (client) =>
        store.record(
          client,
          id,
          move("received", "failed", {
            error: { code: "SENDER_NOT_PARTNER", message: "The sender is not the partner's." },
          }),
        ),
      );
      expect(await audited(id)).toEqual([
        {
          actor_kind: "service",
          actor: "worker",
          action: "message.sender-refused",
          entity_type: "message",
          details: {
            transitionId: expect.any(Number),
            code: "SENDER_NOT_PARTNER",
            partnerId: partner,
            endpointId: null,
          },
        },
      ]);
      await as("libredi_worker", async (client) => {
        await store.record(client, contrl, move("received", "parsed"));
        await store.record(
          client,
          contrl,
          move("parsed", "failed", {
            error: {
              code: "CONTRL_SENDER_NOT_PARTNER",
              message: "The sender is not the partner's.",
            },
          }),
        );
      });
      expect((await audited(contrl))[0]?.details).toMatchObject({
        code: "CONTRL_SENDER_NOT_PARTNER",
      });
      // Any other failure is in the message's history only.
      const failed = await message();
      await as("libredi_worker", (client) =>
        store.record(
          client,
          failed,
          move("received", "failed", { error: { code: "UNT_COUNT_MISMATCH", message: "x" } }),
        ),
      );
      expect(await audited(failed)).toEqual([]);
    });

    it("records the documents of a message form by form, at their positions, and replaces a form recorded again", async () => {
      const id = await message();
      const doc = (text: string, extra = {}) => ({
        sha256: hex(text),
        size: text.length,
        ...extra,
      });
      await as("libredi_worker", async (client) => {
        await store.setDocuments(client, id, "edifact", [
          doc("tree 1", { reference: "1", messageType: "ORDERS", messageVersion: "D.96A" }),
          doc("tree 2", { reference: "2", messageType: "ORDERS", messageVersion: "D.96A" }),
        ]);
        await store.setDocuments(client, id, "canonical", [doc("canonical 1"), doc("canonical 2")]);
      });
      const rows = async () =>
        (
          await pool.query(
            `SELECT position::int AS position, reference, message_type, message_version,
                    encode(edifact_sha256, 'hex') AS edifact, encode(canonical_sha256, 'hex') AS canonical
              FROM api.documents WHERE message_id = $1 ORDER BY position`,
            [id],
          )
        ).rows;
      expect(await rows()).toEqual(
        [
          {
            position: 1,
            reference: "1",
            message_type: "ORDERS",
            message_version: "D.96A",
            edifact: hex("tree 1"),
            canonical: hex("canonical 1"),
          },
          {
            position: 2,
            reference: "2",
            message_type: "ORDERS",
            message_version: "D.96A",
            edifact: hex("tree 2"),
            canonical: hex("canonical 2"),
          },
        ].valueOf(),
      );
      const archived = await pool.query(
        "SELECT size FROM api.archive_objects WHERE sha256 = decode($1, 'hex')",
        [hex("tree 1")],
      );
      expect(Number(archived.rows[0]?.size)).toBe("tree 1".length);
      await as("libredi_worker", (client) =>
        store.setDocuments(client, id, "canonical", [doc("canonical again")]),
      );
      const after = await rows();
      expect(after[0]?.canonical).toBe(hex("canonical again"));
      expect(after[0]?.edifact).toBe(hex("tree 1"));
      expect(after[1]?.canonical).toBe(hex("canonical 2"));
    });

    it("refuses an unknown form, and a document without its size", async () => {
      const id = await message();
      const call = (form: string, documents: unknown) =>
        sqlState(() =>
          as("libredi_worker", (client) =>
            client.query("SELECT api.worker_record_documents($1, $2, $3::jsonb)", [
              id,
              form,
              JSON.stringify(documents),
            ]),
          ),
        );
      expect(await call("pdf", [{ sha256: hex("a"), size: 1 }])).toBe("22023");
      expect(await call("edifact", [{ sha256: hex("a") }])).toBe("22023");
      expect(await call("edifact", [{ sha256: "nope", size: 1 }])).toBe("22023");
    });

    it("claims the interchanges of an inbound message once, all or none, and marks a repeat a duplicate (#556)", async () => {
      const key = (reference: string) => ({
        sender: "9520000000011",
        senderQualifier: "14",
        recipient: "9520000000035",
        recipientQualifier: "14",
        reference,
      });
      const claim = (id: string, references: string[]) =>
        as("libredi_worker", (client) => store.claimInterchanges(client, id, references.map(key)));
      const first = await message();
      expect(await claim(first, ["IC1"])).toEqual([]);
      // Claimed again by the same message (a step run again): it is its own original.
      expect(await claim(first, ["IC1"])).toEqual([]);
      const again = await message();
      expect(await claim(again, ["IC1"])).toEqual([{ position: 1, originalMessageId: first }]);
      // A file with a new interchange and a repeat claims neither: the new one stays free.
      const mixed = await message();
      expect(await claim(mixed, ["IC2", "IC1"])).toEqual([
        { position: 2, originalMessageId: first },
      ]);
      expect(await claim(await message(), ["IC2"])).toEqual([]);
      // The same interchange twice in one file repeats the file's own, and claims nothing.
      const twice = await message();
      expect(await claim(twice, ["IC3", "IC3"])).toEqual([
        { position: 2, originalMessageId: twice },
      ]);
      expect(await claim(await message(), ["IC3"])).toEqual([]);
      // A replay is a message of its own with the same interchanges: it claims nothing new.
      const replay = String(
        (
          await one(
            "INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256, file_name, replay_of) SELECT environment_id, direction, partner_id, flow_id, file_sha256, file_name, id FROM api.messages WHERE id = $1 RETURNING id",
            [first],
          )
        ).id,
      );
      expect(await claim(replay, ["IC1"])).toEqual([]);
      // The repeat is a duplicate of the original, never processed, and audited.
      expect(
        await as("libredi_worker", (client) =>
          store.record(client, again, move("received", "duplicate", { duplicateOf: first })),
        ),
      ).toBe(true);
      expect(
        (await pool.query("SELECT state, duplicate_of FROM api.messages WHERE id = $1", [again]))
          .rows,
      ).toEqual([{ state: "duplicate", duplicate_of: first }]);
      expect(
        (
          await pool.query(
            "SELECT actor, action, details FROM api.audit_log WHERE entity_id = $1",
            [again],
          )
        ).rows,
      ).toEqual([
        {
          actor: "worker",
          action: "message.duplicate-interchange",
          details: {
            transitionId: expect.any(Number),
            duplicateOf: first,
            partnerId: partner,
            endpointId: null,
          },
        },
      ]);
      // The figure scripts/check-postgres.sh gives Prometheus, from its own query.
      const script = readFileSync(
        fileURLToPath(new URL("../../../scripts/check-postgres.sh", import.meta.url)),
        "utf8",
      );
      const query = /psql_into "\$work\.messages" <<'SQL'; then\n([\s\S]*?)\nSQL\n/.exec(
        script,
      )?.[1];
      if (query === undefined) throw new Error("the query of the figure is not in the script");
      const figures = (await pool.query(query)).rows.map((row) => Object.values(row)[0]);
      expect(figures).toContain('duplicate_interchanges_last_hour{environment="test"} 1');
      // A duplicate is always of an original that claimed an interchange (#570 review).
      const unclaimed = await message();
      await expect(
        as("libredi_worker", (client) =>
          store.record(client, mixed, move("received", "duplicate", { duplicateOf: unclaimed })),
        ),
      ).rejects.toMatchObject({ code: "22023" });
      await expect(
        as("libredi_worker", (client) =>
          store.record(client, mixed, move("received", "duplicate")),
        ),
      ).rejects.toThrow("names no original");
      // Only from received.
      expect(
        await as("libredi_worker", (client) =>
          store.record(client, again, move("received", "duplicate", { duplicateOf: first })),
        ),
      ).toBe(false);
      // An outbound message claims nothing this way.
      await expect(claim(await message("outbound"), ["IC9"])).rejects.toMatchObject({
        code: "P0002",
      });
    });

    it("makes one original of two copies of an interchange claimed at the same moment", async () => {
      const [a, b] = [await message(), await message()];
      const key = {
        sender: "9520000000011",
        senderQualifier: "14",
        recipient: "9520000000035",
        recipientQualifier: "14",
        reference: "IC-SAME",
      };
      const left = await pool.connect();
      const right = await pool.connect();
      let done = false;
      try {
        const pid = (await right.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]
          ?.pid;
        for (const client of [left, right]) {
          await client.query("BEGIN");
          await client.query("SET LOCAL ROLE libredi_worker");
        }
        expect(await store.claimInterchanges(left, a, [key])).toEqual([]);
        // The second waits on the unique index until the first commits: seen waiting for a lock
        // before the first commits, so that the test proves the wait, not a claim made after it.
        const waiting = store.claimInterchanges(right, b, [key]);
        let blocked = false;
        for (let i = 0; i < 100 && !blocked; i++) {
          const { rows } = await pool.query<{ wait: string | null }>(
            "SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid = $1",
            [pid],
          );
          blocked = rows[0]?.wait === "Lock";
          if (!blocked) await new Promise((r) => setTimeout(r, 20));
        }
        expect(blocked).toBe(true);
        await left.query("COMMIT");
        expect(await waiting).toEqual([{ position: 1, originalMessageId: a }]);
        await right.query("COMMIT");
        done = true;
      } finally {
        if (!done) {
          await left.query("ROLLBACK").catch(() => undefined);
          await right.query("ROLLBACK").catch(() => undefined);
        }
        left.release();
        right.release();
      }
    });

    it("reads a replay with the message it repeats and the mapping versions chosen for it", async () => {
      const original = await message();
      const replay = String(
        (
          await one(
            "INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256, file_name, replay_of, replay_mapping_version_ids) SELECT environment_id, direction, partner_id, flow_id, file_sha256, file_name, id, '{7,9}' FROM api.messages WHERE id = $1 RETURNING id",
            [original],
          )
        ).id,
      );
      expect(await as("libredi_worker", (client) => store.get(client, replay))).toMatchObject({
        id: replay,
        state: "received",
        replayOf: original,
        mappingVersionIds: ["7", "9"],
      });
      const seen = await as("libredi_worker", (client) => store.get(client, original));
      expect(seen).not.toHaveProperty("replayOf");
      expect(seen).not.toHaveProperty("mappingVersionIds");
    });

    it("moves a failed message to delivered when the late result of a resent delivery comes", async () => {
      const id = await message();
      const error = { code: "DELIVERY_FAILED", message: "The server refused the file." };
      await as("libredi_worker", async (client) => {
        await store.record(client, id, move("received", "failed", { error }));
        expect(await store.record(client, id, move("failed", "delivered"))).toBe(true);
      });
      expect(await one("SELECT state, error FROM api.messages WHERE id = $1", [id])).toEqual({
        state: "delivered",
        error: null,
      });
    });

    it("records the output of a run once, marks its files delivered, and says when all are", async () => {
      const id = await message();
      const [a, b] = [hex("rendered a"), hex("rendered b")];
      const outputs = [
        { name: "orders.csv", sha256: a, size: 10 },
        { name: "lines.csv", sha256: b, size: 20 },
      ];
      expect(await as("libredi_worker", (client) => store.setOutputs(client, id, outputs))).toBe(
        true,
      );
      expect(await as("libredi_worker", (client) => store.setOutputs(client, id, outputs))).toBe(
        false,
      );
      expect((await as("libredi_worker", (client) => store.get(client, id)))?.outputs).toEqual([
        { name: "lines.csv", sha256: b, delivered: false },
        { name: "orders.csv", sha256: a, delivered: false },
      ]);
      const marks = await as("libredi_worker", async (client) => [
        await store.markDelivered(client, id, hex("a CONTRL sent back")),
        await store.markDelivered(client, id, a),
        await store.markDelivered(client, id, a),
        await store.markDelivered(client, id, b),
      ]);
      expect(marks).toEqual(["unknown", "some", "already", "all"]);
    });

    it("keeps the receipt of a file of the current output, the first one, and none of another", async () => {
      const id = await message();
      const [a, b] = [hex("receipt a"), hex("receipt b")];
      const outputs = [
        { name: "orders.csv", sha256: a, size: 10 },
        { name: "lines.csv", sha256: b, size: 20 },
      ];
      const receipt = { kind: "as2-mdn", messageId: "<1@libredi>", mic: "x, sha-256" };
      await as("libredi_worker", async (client) => {
        await store.setOutputs(client, id, outputs);
        await store.recordReceipt(client, id, a, receipt);
        await store.recordReceipt(client, id, a, { ...receipt, messageId: "<2@libredi>" });
        await store.recordReceipt(client, id, hex("a CONTRL sent back"), receipt);
      });
      const kept = await as("libredi_api", async (client) => {
        const { rows } = await client.query<{ name: string; receipt: unknown }>(
          `SELECT f.file_name AS name, f.receipt FROM api.output_files f
            JOIN api.outputs o ON o.id = f.output_id WHERE o.message_id = $1 ORDER BY 1`,
          [id],
        );
        return rows;
      });
      expect(kept).toEqual([
        { name: "lines.csv", receipt: null },
        { name: "orders.csv", receipt },
      ]);
      // What is no object, or has no end, is not a receipt.
      for (const wrong of [["a list"], { mic: "x".repeat(5000) }]) {
        await expect(
          as("libredi_worker", (client) => store.recordReceipt(client, id, b, wrong)),
        ).rejects.toMatchObject({ code: "23514" });
      }
      await expect(
        as("libredi_api", (client) => store.recordReceipt(client, id, b, receipt)),
      ).rejects.toMatchObject({ code: "42501" });
    });

    it("lists the delivered outbound messages with the interchange they sent", async () => {
      const id = await message("outbound");
      await as("libredi_worker", async (client) => {
        for (const [from, to] of [
          ["received", "parsed"],
          ["parsed", "validated"],
          ["validated", "mapped"],
          ["mapped", "delivered"],
        ] as const) {
          await store.record(client, id, move(from, to));
        }
        await store.setSent(client, id, {
          reference: "IC000900",
          sender: "9520000000035",
          senderQualifier: "14",
          recipient: "9520000000011",
          recipientQualifier: "14",
        });
      });
      const waiting = await as("libredi_worker", (client) =>
        store.awaitingAcknowledgement(client, "test"),
      );
      expect(waiting.map((m) => [m.id, m.state, m.sent])).toEqual([
        [
          id,
          "delivered",
          {
            reference: "IC000900",
            sender: "9520000000035",
            senderQualifier: "14",
            recipient: "9520000000011",
            recipientQualifier: "14",
          },
        ],
      ]);
      await as("libredi_worker", (client) =>
        store.record(client, id, move("delivered", "acknowledged")),
      );
      expect(
        await as("libredi_worker", (client) => store.awaitingAcknowledgement(client, "test")),
      ).toEqual([]);
    });

    it("keeps since when the CONTRL an interchange asked for is awaited, while it is (#653)", async () => {
      const since = async (id: string) =>
        (
          await pool.query(
            "SELECT acknowledgement_requested AS asked, acknowledgement_awaited_since AS since FROM api.interchanges WHERE message_id = $1",
            [id],
          )
        ).rows[0] as { asked: boolean | null; since: Date | null };
      const sent = async (reference: string, asks?: boolean) => {
        const id = await message("outbound");
        await as("libredi_worker", async (client) => {
          const parties = { sender: "9520000000035", recipient: "9520000000011" };
          for (const [from, to] of [
            ["received", "parsed"],
            ["parsed", "validated"],
            ["validated", "mapped"],
          ] as const) {
            await store.record(client, id, move(from, to));
          }
          await store.setSent(client, id, { reference, ...parties }, asks);
        });
        expect(await since(id)).toEqual({ asked: asks ?? null, since: null });
        await as("libredi_worker", (client) =>
          store.record(client, id, move("mapped", "delivered")),
        );
        return id;
      };
      const asked = await sent("IC000971", true);
      const { rows } = await pool.query(
        "SELECT max(at) AS at FROM api.transitions WHERE message_id = $1",
        [asked],
      );
      expect((await since(asked)).since).toEqual(rows[0]?.at);
      const error = { code: "CONTRL_REJECTED", message: "no" };
      await as("libredi_worker", (client) =>
        store.record(client, asked, { ...move("delivered", "failed"), error }),
      );
      expect((await since(asked)).since).toBeNull();
      // A late delivery, from the dead-letter queue: awaited again.
      await as("libredi_worker", (client) =>
        store.record(client, asked, move("failed", "delivered")),
      );
      expect((await since(asked)).since).not.toBeNull();
      await as("libredi_worker", (client) =>
        store.record(client, asked, move("delivered", "acknowledged")),
      );
      expect((await since(asked)).since).toBeNull();
      expect((await since(await sent("IC000972", false))).since).toBeNull();
      // A worker of the previous version, during a rolling upgrade, gives six arguments.
      const older = await message("outbound");
      await as("libredi_worker", (client) =>
        client.query("SELECT api.worker_record_sent($1, $2, $3, $4, $5, $6)", [
          older,
          "9520000000035",
          "",
          "9520000000011",
          "",
          "IC000973",
        ]),
      );
      expect(await since(older)).toEqual({ asked: null, since: null });
    });

    it("records an acknowledgement received for the messages of its partner only", async () => {
      const sent = await message("outbound");
      await as("libredi_worker", (client) =>
        store.setSent(
          client,
          sent,
          { reference: "IC000981", sender: "9520000000035", recipient: "9520000000011" },
          true,
        ),
      );
      const contrl = await message("inbound");
      const record = (from: string, to: string) =>
        as("libredi_worker", (client) =>
          store.recordAcknowledgementsReceived(client, from, [
            { messageId: to, outcome: "accepted", applied: true },
          ]),
        );
      await record(contrl, sent);
      const other = Number(
        (
          await one(
            "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Retail of another CONTRL') RETURNING id",
            [environment],
          )
        ).id,
      );
      const { rows } = await pool.query(
        `INSERT INTO api.messages (environment_id, direction, partner_id, file_sha256)
          SELECT environment_id, 'inbound', $2, file_sha256 FROM api.messages WHERE id = $1 RETURNING id`,
        [contrl, other],
      );
      await expect(record(rows[0]?.id, sent)).rejects.toThrow("was not sent to its partner");
      // Nor for a message received, nor by a message that was sent.
      await expect(record(contrl, contrl)).rejects.toThrow("was not sent to its partner");
      await expect(record(sent, sent)).rejects.toThrow("was not sent to its partner");
      await expect(
        as("libredi_worker", (client) =>
          store.recordAcknowledgementsSent(client, sent, [
            {
              sha256: hex("a contrl"),
              size: 1,
              name: "1.contrl.edi",
              position: 1,
              interchange: "IC000981",
              outcome: "accepted",
              reference: "1",
            },
          ]),
        ),
      ).rejects.toThrow(`no inbound message ${sent}`);
      const count = await one(
        "SELECT count(*)::int AS id FROM api.acknowledgements WHERE message_id = $1",
        [sent],
      );
      expect(count.id).toBe(1);
      // The worker reads and writes the table through its functions only.
      await expect(
        as("libredi_worker", (client) => client.query("SELECT 1 FROM api.acknowledgements")),
      ).rejects.toThrow(/permission denied/);
    });

    it("finds only the interchanges a CONTRL of a partner names, sent to that partner, in one query (#426)", async () => {
      // A second partner, with its own flow.
      const other = Number(
        (
          await one(
            "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Other Retail') RETURNING id",
            [environment],
          )
        ).id,
      );
      const otherFlow = Number(
        (
          await one(
            "INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version) VALUES ($1, $2, 'despatches', 'outbound', 'DESADV', 'D.96A') RETURNING id",
            [environment, other],
          )
        ).id,
      );
      const sent = async (
        reference: string,
        recipient = "9520000000011",
        of: { partner: number; flow: number } = { partner, flow },
      ) => {
        const id = await message("outbound", of);
        await as("libredi_worker", async (client) => {
          for (const [from, to] of [
            ["received", "parsed"],
            ["parsed", "validated"],
            ["validated", "mapped"],
            ["mapped", "delivered"],
          ] as const) {
            await store.record(client, id, move(from, to));
          }
          await store.setSent(client, id, { reference, sender: "9520000000035", recipient });
        });
        return id;
      };
      const of = (environmentKey: "test" | "production", who: number, references: string[]) =>
        as("libredi_worker", async (client) =>
          (await store.sentTo(client, environmentKey, String(who), references)).map((m) => m.id),
        );
      const named = await sent("IC000951");
      for (const reference of ["IC000952", "IC000953", "IC000954"]) await sent(reference);
      // A message that sent again keeps only its last interchange: it is not found by the first.
      const resent = await sent("IC000955");
      await as("libredi_worker", (client) =>
        store.setSent(client, resent, {
          reference: "IC000956",
          sender: "9520000000035",
          recipient: "9520000000011",
        }),
      );
      const queries: string[] = [];
      const found = await as("libredi_worker", (client) =>
        store.sentTo(
          {
            query: (text: string, values?: unknown[]) => {
              queries.push(text);
              return client.query(text, values);
            },
          } as typeof client,
          "test",
          String(partner),
          ["IC000951", "IC000955", "IC009999", "IC000951"],
        ),
      );
      expect(found.map((m) => [m.id, m.state, m.partner, m.sent])).toEqual([
        [
          named,
          "delivered",
          String(partner),
          { reference: "IC000951", sender: "9520000000035", recipient: "9520000000011" },
        ],
      ]);
      expect(queries).toHaveLength(1);
      expect(await of("test", partner, ["IC000956"])).toEqual([resent]);

      // An interchange sent to the other partner, with a reference the first one also has: each
      // partner finds its own only.
      const theirs = await sent("IC000952", "9520000000099", { partner: other, flow: otherFlow });
      expect(await of("test", other, ["IC000952"])).toEqual([theirs]);
      expect(await of("test", partner, ["IC000952"])).not.toContain(theirs);
      expect(await of("test", other, ["IC000951"])).toEqual([]);
      // Of another environment: not found.
      expect(await of("production", partner, ["IC000951"])).toEqual([]);
      // Whatever its state, with the code of a failed one (#607): the partner may answer before the
      // result of the delivery is known, or though it is said to have failed.
      const states = async () =>
        (
          await as("libredi_worker", (client) =>
            store.sentTo(client, "test", String(partner), ["IC000951", "IC000957"]),
          )
        ).map((m) => [m.id, m.state, m.errorCode]);
      await as("libredi_worker", (client) =>
        store.record(client, named, move("delivered", "acknowledged")),
      );
      const waiting = await message("outbound");
      await as("libredi_worker", async (client) => {
        for (const [from, to] of [
          ["received", "parsed"],
          ["parsed", "validated"],
          ["validated", "mapped"],
        ] as const) {
          await store.record(client, waiting, move(from, to));
        }
        await store.setSent(client, waiting, {
          reference: "IC000957",
          sender: "9520000000035",
          recipient: "9520000000011",
        });
      });
      expect(await states()).toEqual([
        [named, "acknowledged", undefined],
        [waiting, "mapped", undefined],
      ]);
      await as("libredi_worker", (client) =>
        store.record(client, waiting, {
          ...move("mapped", "failed"),
          error: { code: "UNREACHABLE", message: "no answer" },
        }),
      );
      expect(await states()).toEqual([
        [named, "acknowledged", undefined],
        [waiting, "failed", "UNREACHABLE"],
      ]);
    });

    it("counts the partners a sender could be in its environment, and names none (#sender)", async () => {
      const count = async (value: string, qualifier: string, key = "test") =>
        (
          await as("libredi_worker", (client) =>
            store.senderPartners(client, key, [{ value, qualifier }]),
          )
        )[0];
      const partnerWith = async (name: string, qualifier: string, where = environment) => {
        const id = (
          await one(
            "INSERT INTO api.partners (environment_id, name) VALUES ($1, $2) RETURNING id",
            [where, name],
          )
        ).id;
        await pool.query(
          "INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value) VALUES ($1, $2, 'other', $3, 'SENDER-X')",
          [where, id, qualifier],
        );
      };
      await partnerWith("Sender One", "14");
      expect(await count("SENDER-X", "14")).toBe(1);
      // A qualifier that no identifier of that value has, and none without a qualifier.
      expect(await count("SENDER-X", "ZZ")).toBe(0);
      // An identifier recorded without a qualifier takes any: two partners could be the sender.
      await partnerWith("Sender Two", "");
      expect(await count("SENDER-X", "14")).toBe(2);
      expect(await count("SENDER-X", "ZZ")).toBe(1);
      expect(await count("SENDER-X", "")).toBe(1);
      // Another environment's partners are not counted.
      const other = Number(
        (
          await one(
            "INSERT INTO api.environments (key, name) VALUES ('staging', 'Staging') RETURNING id",
          )
        ).id,
      );
      await partnerWith("Sender Three", "14", other);
      expect(await count("SENDER-X", "14")).toBe(2);
      expect(await count("SENDER-X", "14", "staging")).toBe(1);
      expect(await count("SENDER-X", "14", "nowhere")).toBe(0);
      // Several, in their order, in one query.
      const queries: string[] = [];
      const counts = await as("libredi_worker", (client) =>
        store.senderPartners(
          {
            query: (text: string, values?: unknown[]) => {
              queries.push(text);
              return client.query(text, values);
            },
          } as typeof client,
          "test",
          ["ZZ", "14", "", "14"].map((qualifier) => ({ value: "SENDER-X", qualifier })),
        ),
      );
      expect(counts).toEqual([1, 2, 1, 2]);
      expect(queries).toHaveLength(1);
    });

    it("gives the identifiers of a partner, and only its own", async () => {
      await pool.query(
        "INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value) VALUES ($1, $2, 'gln', '14', '9520000000011'), ($1, $2, 'edifact', 'ZZ', 'RETAIL')",
        [environment, partner],
      );
      expect(
        await as("libredi_worker", (client) => store.partnerIdentifiers(client, String(partner))),
      ).toEqual([
        { value: "9520000000011", qualifier: "14" },
        { value: "RETAIL", qualifier: "ZZ" },
      ]);
      const stranger = Number(
        (
          await one(
            "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Third Retail') RETURNING id",
            [environment],
          )
        ).id,
      );
      expect(
        await as("libredi_worker", (client) => store.partnerIdentifiers(client, String(stranger))),
      ).toEqual([]);
    });
  });

  describe("the worker's numbering", () => {
    it("gives the references of the partner of a flow one after the other, and takes back those of a rolled-back step", async () => {
      const references = new PgReferences();
      const first = await as("libredi_worker", (client) =>
        references.allocate(client, { id: String(flow) }),
      );
      await expect(
        as("libredi_worker", async (client) => {
          await references.allocate(client, { id: String(flow) });
          throw new Error("the step failed");
        }),
      ).rejects.toThrow("the step failed");
      const second = await as("libredi_worker", (client) =>
        references.allocate(client, { id: String(flow) }),
      );
      expect([first, second]).toEqual(["1", "2"]);
    });
  });

  describe("the api's tokens", () => {
    const token = (id: string, createdAt: string): TokenRecord => ({
      id,
      name: `token ${id}`,
      role: "viewer",
      secretHash: "0".repeat(64),
      createdAt: new Date(createdAt),
      expiresAt: null,
      revokedAt: null,
      bootstrap: false,
    });

    it("behaves as the in-memory repository of the api (repository.test.ts of #264)", async () => {
      await as("libredi_api", async (client) => {
        const repository = new PgTokenRepository(client);
        await repository.insert(token("a", "2026-01-01T00:00:00Z"));
        expect(await repository.findById("a")).toEqual({
          ...token("a", "2026-01-01T00:00:00Z"),
          environments: ["test"],
        });
        expect(await repository.findById("b")).toBeUndefined();
        await repository.insert(token("old", "2025-01-01T00:00:00Z"));
        await repository.insert(token("new", "2026-03-01T00:00:00Z"));
        expect((await repository.list()).map((t) => t.id)).toEqual(["new", "a", "old"]);
        const first = new Date("2026-04-01T00:00:00Z");
        expect((await repository.revoke("a", first))?.revokedAt).toEqual(first);
        expect((await repository.revoke("a", new Date("2026-05-01T00:00:00Z")))?.revokedAt).toEqual(
          first,
        );
        expect(await repository.revoke("missing", first)).toBeUndefined();
      });
      await expect(
        as("libredi_api", (client) =>
          new PgTokenRepository(client).insert(token("a", "2026-02-01T00:00:00Z")),
        ),
      ).rejects.toThrow(/duplicate key/);
      // Only the revocation can change a token.
      await expect(
        as("libredi_api", (client) => client.query("UPDATE api.tokens SET role = 'admin'")),
      ).rejects.toThrow(/permission denied/);
      await expect(
        as("libredi_worker", (client) => client.query("SELECT * FROM api.tokens")),
      ).rejects.toThrow(/permission denied/);
    });

    it("keeps the environments a token may act in: test by default, both for the bootstrap token (#361)", async () => {
      await as("libredi_api", async (client) => {
        const repository = new PgTokenRepository(client);
        await repository.insert({
          ...token("prod", "2026-01-01T00:00:00Z"),
          environments: ["production"],
        });
        await repository.insert({ ...token("boot", "2026-01-01T00:00:00Z"), bootstrap: true });
        expect((await repository.findById("prod"))?.environments).toEqual(["production"]);
        expect((await repository.findById("boot"))?.environments).toEqual(["test", "production"]);
      });
      for (const environments of ["{}", "{staging}"]) {
        await expect(
          as("libredi_api", (client) =>
            client.query(
              "INSERT INTO api.tokens (id, name, role, secret_hash, created_at, environments) VALUES ('x', 'x', 'viewer', $1, now(), $2::text[])",
              ["0".repeat(64), environments],
            ),
          ),
        ).rejects.toThrow(/check constraint/);
      }
    });
  });

  describe("duplicates at intake (#97, #249)", () => {
    const intake = (content: string, reference: string) => ({
      environment: "test" as const,
      direction: "inbound" as const,
      partnerId: String(partner),
      contentSha256: hex(content),
      size: 100,
      fileName: "orders.edi",
      interchanges: [
        {
          sender: { id: "9520000000011", qualifier: "14" },
          recipient: { id: "9520000000035", qualifier: "14" },
          controlReference: reference,
        },
      ],
    });

    it("records an original, then the same bytes, or the same interchange in other bytes, as its duplicates", async () => {
      const original = await as("libredi_api", (client) =>
        recordIntake(client, intake("PO-1", "IC000001")),
      );
      expect(original.duplicate).toBe(false);
      const again = await as("libredi_api", (client) =>
        recordIntake(client, intake("PO-1", "IC000002")),
      );
      expect(again).toEqual({ id: again.id, duplicate: true, duplicateOf: original.id });
      const resent = await as("libredi_api", (client) =>
        recordIntake(client, intake("PO-1 with a new date", "IC000001")),
      );
      expect(resent).toMatchObject({ duplicate: true, duplicateOf: original.id });
      // The claim reads the owners, for packages/duplicates.
      const keys = [
        {
          kind: "content" as const,
          value: JSON.stringify(["test", "inbound", String(partner), hex("PO-1")]),
        },
      ];
      expect(
        await as("libredi_api", (client) => new PgDuplicateStore(client).claim("", keys)),
      ).toEqual([{ key: keys[0], owner: original.id }]);
    });

    it("makes one original of two copies received at the same moment, on two connections", async () => {
      for (let round = 0; round < 5; round++) {
        const copy = intake(`same moment ${round}`, `IC1000${round}`);
        const verdicts = await Promise.all([
          as("libredi_api", (client) => recordIntake(client, copy)),
          as("libredi_api", (client) => recordIntake(client, copy)),
        ]);
        expect(verdicts.filter((v) => !v.duplicate)).toHaveLength(1);
        const original = verdicts.find((v) => !v.duplicate)?.id;
        expect(verdicts.find((v) => v.duplicate)).toMatchObject({ duplicateOf: original });
      }
    });
  });
});
