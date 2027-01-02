import { TEST_DATABASE_URL } from "@libredi/db/testing";
import { acknowledge, readContrl } from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PARTNER_GLN, PostgresPipeline } from "./testing.ts";

/*
 * Acknowledgements on PostgreSQL, where the order of two queues decides: a CONTRL of the partner
 * read before the connectors' result of the delivery it answers (#607), and the one CONTRL of an
 * interchange that is replayed (#606).
 */

describe.skipIf(TEST_DATABASE_URL === "")(
  "the partner's CONTRL, whatever comes first (#607)",
  () => {
    let pipeline: PostgresPipeline;
    beforeAll(async () => {
      pipeline = await PostgresPipeline.open();
    }, 30_000);
    afterAll(() => pipeline?.close());

    /** A despatch handed to the connectors, whose result is still to come: its interchange. */
    const sent = async () => {
      const id = await pipeline.receive(pipeline.despatches, await pipeline.despatch());
      await pipeline.run();
      expect(await pipeline.message(id)).toMatchObject({ state: "mapped", code: null });
      const [delivery] = await pipeline.deliveries(id);
      return { id, edifact: await pipeline.archive.get(delivery?.archiveSha256 as string) };
    };
    let answers = 0;
    /** The partner's CONTRL for an interchange, received and read. */
    const answer = async (edifact: Uint8Array, rejected = false) => {
      const contrl = acknowledge(edifact, {
        reference: `CT${++answers}`,
        rejected,
        validate: { registries: [...corpusRegistries] },
      }).interchanges[0]?.contrl as Uint8Array;
      const id = await pipeline.receive(pipeline.orders, contrl);
      await pipeline.run();
      return id;
    };
    const waiting = async () =>
      (await pipeline.store.awaitingAcknowledgement(pipeline.owner, "test")).map((m) => m.id);

    it("acknowledges an interchange whose delivery result has not been applied yet", async () => {
      const { id, edifact } = await sent();
      await pipeline.result(id, "delivered", { apply: false });
      const contrl = await answer(edifact);
      expect(await pipeline.message(contrl)).toMatchObject({ state: "acknowledged", code: null });
      expect(await pipeline.history(id)).toEqual([
        "received>parsed",
        "parsed>validated",
        "validated>mapped",
        "mapped>delivered",
        "delivered>acknowledged",
      ]);
      // The result comes after all: it changes nothing, and nothing waits for a CONTRL.
      expect((await pipeline.events()).map((outcome) => outcome.result)).toEqual(["done"]);
      expect((await pipeline.message(id)).state).toBe("acknowledged");
      expect(await waiting()).not.toContain(id);
    });

    it("keeps the partner's rejection read before the delivery result", async () => {
      const { id, edifact } = await sent();
      await pipeline.result(id, "delivered", { apply: false });
      await answer(edifact, true);
      expect(await pipeline.message(id)).toMatchObject({
        state: "failed",
        code: "CONTRL_REJECTED",
      });
      await pipeline.events();
      // Not delivered again over the rejection, as a delivery resent by hand would be.
      expect(await pipeline.message(id)).toMatchObject({
        state: "failed",
        code: "CONTRL_REJECTED",
      });
    });

    it("acknowledges an interchange that arrived though the connectors said it failed", async () => {
      const { id, edifact } = await sent();
      await pipeline.result(id, "failed");
      expect(await pipeline.message(id)).toMatchObject({ state: "failed", code: "UNREACHABLE" });
      const contrl = await answer(edifact);
      expect((await pipeline.message(contrl)).state).toBe("acknowledged");
      expect(await pipeline.message(id)).toMatchObject({ state: "acknowledged", code: null });
      expect((await pipeline.history(id)).slice(-3)).toEqual([
        "mapped>failed",
        "failed>delivered",
        "delivered>acknowledged",
      ]);
    });

    it("reads the same answer twice, and refuses the contrary of one already given", async () => {
      const { id, edifact } = await sent();
      await pipeline.result(id, "delivered");
      await answer(edifact);
      const again = await answer(edifact);
      expect((await pipeline.message(again)).state).toBe("acknowledged");
      const contrary = await answer(edifact, true);
      expect(await pipeline.message(contrary)).toMatchObject({
        state: "failed",
        code: "CONTRL_NOT_MATCHED",
        text: expect.stringContaining("acknowledged already"),
      });
      expect((await pipeline.message(id)).state).toBe("acknowledged");

      const refused = await sent();
      await pipeline.result(refused.id, "delivered");
      await answer(refused.edifact, true);
      expect((await pipeline.message(await answer(refused.edifact, true))).state).toBe(
        "acknowledged",
      );
      expect(await pipeline.message(await answer(refused.edifact))).toMatchObject({
        state: "failed",
        text: expect.stringContaining("rejected already"),
      });
      expect(await pipeline.message(refused.id)).toMatchObject({
        state: "failed",
        code: "CONTRL_REJECTED",
      });
    });

    it("still fails a CONTRL for what was never sent", async () => {
      const { id, edifact } = await sent();
      const other = new TextEncoder().encode(
        new TextDecoder()
          .decode(edifact)
          .replace(/(UNB\+(?:[^+]*\+){4})\d+/, "$1987654")
          .replace(/(UNZ\+1\+)\d+/, "$1987654"),
      );
      expect(await pipeline.message(await answer(other))).toMatchObject({
        state: "failed",
        code: "CONTRL_NOT_MATCHED",
      });
      expect((await pipeline.message(id)).state).toBe("mapped");
    });

    it("waits for a result being applied at the same moment, then goes on from it", async () => {
      const { id, edifact } = await sent();
      // The worker's consumer of results holds the message: its move is not committed yet.
      const events = await pipeline.worker.connect();
      try {
        await events.query("BEGIN");
        await events.query("SELECT api.try_transition($1, 'mapped', 'delivered', 'worker')", [id]);
        const reading = answer(edifact);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await events.query("COMMIT");
        expect((await pipeline.message(await reading)).state).toBe("acknowledged");
      } finally {
        events.release();
      }
      expect((await pipeline.history(id)).slice(-2)).toEqual([
        "mapped>delivered",
        "delivered>acknowledged",
      ]);
    });
  },
);

describe.skipIf(TEST_DATABASE_URL === "")("the CONTRL of a replayed interchange (#606)", () => {
  let pipeline: PostgresPipeline;
  beforeAll(async () => {
    pipeline = await PostgresPipeline.open();
  }, 30_000);
  afterAll(() => pipeline?.close());

  const outcomes = async (id: string) =>
    (await pipeline.contrls(id)).map(
      (contrl) => readContrl(contrl).acknowledgements.map((a) => `${a.reference} ${a.outcome}`)[0],
    );
  const replayed = async (id: string) => {
    const replay = await pipeline.replay(id);
    await pipeline.run();
    return replay;
  };

  it("is sent once: a replay goes to the ERP, and answers the partner nothing", async () => {
    const id = await pipeline.receive(pipeline.orders, await pipeline.order("IC000801"));
    await pipeline.run();
    expect(await outcomes(id)).toEqual(["IC000801 accepted"]);
    await pipeline.result(id, "delivered");
    const replay = await replayed(id);
    expect((await pipeline.message(replay)).state).toBe("mapped");
    expect((await pipeline.deliveries(replay)).map((d) => d.endpoint)).toEqual(["erp-in"]);
    // Nor does the replay of the replay.
    await pipeline.result(replay, "delivered");
    expect(await outcomes(await replayed(replay))).toEqual([]);
    // The number it would have taken goes to the next interchange: no gap at the partner.
    const next = await pipeline.receive(pipeline.orders, await pipeline.order("IC000802"));
    await pipeline.run();
    const names = [...(await pipeline.deliveries(id)), ...(await pipeline.deliveries(next))]
      .filter((delivery) => delivery.endpoint === "partner-in")
      .map((delivery) => delivery.fileName);
    expect(names).toEqual(["1.test.contrl.edi", "2.test.contrl.edi"]);
  });

  it("does not accept what it rejected, when a replay of it passes", async () => {
    const wrong = new TextDecoder()
      .decode(await pipeline.order("IC000803"))
      .replace(/UNT\+(\d+)\+/, (_all, count) => `UNT+${Number(count) + 1}+`);
    const id = await pipeline.receive(pipeline.orders, new TextEncoder().encode(wrong));
    await pipeline.run();
    expect((await pipeline.message(id)).state).toBe("failed");
    expect(await outcomes(id)).toEqual(["IC000803 rejected"]);
    expect(await outcomes(await replayed(id))).toEqual([]);
  });

  it("is sent by the first replay that reads a file refused unread, and by no other", async () => {
    await pipeline.owner.query("DELETE FROM api.partner_identifiers");
    const id = await pipeline.receive(pipeline.orders, await pipeline.order("IC000804"));
    await pipeline.run();
    expect((await pipeline.message(id)).code).toBe("SENDER_NOT_PARTNER");
    // Replayed before the cause is fixed: refused again, and still unanswered.
    const early = await replayed(id);
    expect((await pipeline.message(early)).code).toBe("SENDER_NOT_PARTNER");
    await pipeline.identify(PARTNER_GLN);
    expect([await outcomes(id), await outcomes(early)]).toEqual([[], []]);
    expect(await outcomes(await replayed(id))).toEqual(["IC000804 accepted"]);
    // The original again, which was never answered itself, and the replay refused before.
    expect(await outcomes(await replayed(id))).toEqual([]);
    expect(await outcomes(await replayed(early))).toEqual([]);
  });

  it("is sent once by two replays read at the same moment", async () => {
    await pipeline.owner.query(
      "UPDATE api.flows SET enabled = false WHERE message_type = 'ORDERS'",
    );
    const id = await pipeline.receive(pipeline.orders, await pipeline.order("IC000806"));
    await pipeline.run();
    await pipeline.owner.query("UPDATE api.flows SET enabled = true WHERE message_type = 'ORDERS'");
    expect((await pipeline.message(id)).code).toBe("FLOW_NOT_CONFIGURED");
    // The first replay, in the hands of another replica: read and answered, not committed yet.
    const first = await pipeline.replay(id, { start: false });
    const other = await pipeline.worker.connect();
    try {
      await other.query("BEGIN");
      expect(
        (await pipeline.store.earlierReadings(other, first)).map((reading) => reading.errorCode),
      ).toEqual(["FLOW_NOT_CONFIGURED"]);
      await other.query("SELECT api.try_transition($1, 'received', 'parsed', 'worker')", [first]);
      const second = replayed(id);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await other.query("COMMIT");
      expect(await outcomes(await second)).toEqual([]);
      expect((await pipeline.message(await second)).state).toBe("mapped");
    } finally {
      other.release();
    }
  });

  it.each([
    "ARCHIVE_FILE_DAMAGED",
    "ARCHIVE_FILE_MISSING",
    "FLOW_NOT_CONFIGURED",
    "PROCESSING_STOPPED",
    "SENDER_AMBIGUOUS",
    "SENDER_NOT_PARTNER",
    "TOO_MANY_MESSAGES",
    "TOO_MANY_SENDERS",
  ])("is sent by the replay of a file that failed unanswered, with %s", async (code) => {
    const id = await pipeline.receive(pipeline.orders, await pipeline.order());
    // As the worker fails it, before it runs the job.
    await pipeline.owner.query(
      "SELECT api.try_transition($1, 'received', 'failed', 'worker', $2::jsonb, NULL, NULL, $3::jsonb)",
      [id, JSON.stringify({ error: { code } }), JSON.stringify({ code, message: "refused" })],
    );
    await pipeline.run();
    expect(await outcomes(id)).toEqual([]);
    expect(await outcomes(await replayed(id))).toHaveLength(1);
    expect(await outcomes(await replayed(id))).toEqual([]);
  });

  it("is not sent again when the original goes away while its replay is read", async () => {
    const id = await pipeline.receive(pipeline.orders, await pipeline.order("IC000807"));
    await pipeline.run();
    await pipeline.result(id, "delivered");
    expect(await outcomes(id)).toEqual(["IC000807 accepted"]);
    // Retention, which has chosen the original and is about to remove it. Its replay then forgets
    // what it repeats, which changes the replay's row (ON DELETE SET NULL).
    const retention = await pipeline.owner.connect();
    try {
      await retention.query("BEGIN");
      await retention.query("SELECT FROM api.messages WHERE id = $1 FOR UPDATE", [id]);
      const sha256 = (
        await retention.query(
          "SELECT encode(file_sha256, 'hex') AS sha256 FROM api.messages WHERE id = $1",
          [id],
        )
      ).rows[0]?.sha256;
      const replay = String(
        (
          await retention.query(
            `INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256, file_name, replay_of)
              SELECT environment_id, direction, partner_id, flow_id, file_sha256, 'again', id FROM api.messages WHERE id = $1 RETURNING id`,
            [id],
          )
        ).rows[0]?.id,
      );
      await retention.query("COMMIT");
      await pipeline.send("messages", "message.parse", replay, { fileSha256: sha256 });
      await retention.query("BEGIN");
      await retention.query("SELECT FROM api.messages WHERE id = $1 FOR UPDATE", [id]);
      const reading = pipeline.run();
      await new Promise((resolve) => setTimeout(resolve, 300));
      // A deadlock here if the worker held the replay while it waits for the original.
      await retention.query("DELETE FROM api.messages WHERE id = $1", [id]);
      await retention.query("COMMIT");
      expect((await reading).map((outcome) => outcome.result)).toEqual(["done"]);
      expect((await pipeline.message(replay)).state).toBe("mapped");
      expect(await outcomes(replay)).toEqual([]);
    } finally {
      await retention.query("ROLLBACK");
      retention.release();
    }
  });
});
