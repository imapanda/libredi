import { TEST_DATABASE_URL } from "@libredi/db/testing";
import { parseMessages, readContrl } from "@libredi/edifact";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PARTNER_GLN, PostgresPipeline } from "./testing.ts";

/*
 * What a replay does to the interchanges of its file, on PostgreSQL with the stores, queues and role
 * of production. An original that got as far as its claim holds them: its replays process them again
 * on purpose. One refused before holds nothing (ADR 5), so its replay is the first that could, and
 * claims as an original does: the partner, told that its file was refused, often sends it again,
 * corrected, while somebody here replays the first.
 */

describe.skipIf(TEST_DATABASE_URL === "")("the interchanges of a replayed file", () => {
  let pipeline: PostgresPipeline;
  beforeAll(async () => {
    pipeline = await PostgresPipeline.open();
  }, 30_000);
  afterAll(() => pipeline?.close());

  const received = async (bytes: Uint8Array) => {
    const id = await pipeline.receive(pipeline.orders, bytes);
    await pipeline.run();
    return id;
  };
  const replayed = async (id: string) => {
    const replay = await pipeline.replay(id);
    await pipeline.run();
    return replay;
  };
  /** A duplicate replayed, as api.replay_message records it, which refuses one until #680. */
  const replayedAsNew = async (id: string) => {
    const { rows } = await pipeline.owner.query(
      `INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256, file_name, replay_of)
        SELECT environment_id, direction, partner_id, flow_id, file_sha256, 'again', id FROM api.messages WHERE id = $1
        RETURNING id, encode(file_sha256, 'hex') AS sha256`,
      [id],
    );
    const replay = String(rows[0]?.id);
    await pipeline.send("messages", "message.parse", replay, { fileSha256: rows[0]?.sha256 });
    await pipeline.run();
    return replay;
  };
  /** A file that is refused before its claim: its sender is not known yet. Known after. */
  const refused = async (bytes: Uint8Array) => {
    await pipeline.owner.query("DELETE FROM api.partner_identifiers");
    const id = await received(bytes);
    await pipeline.identify(PARTNER_GLN);
    expect((await pipeline.message(id)).code).toBe("SENDER_NOT_PARTNER");
    return id;
  };
  /** The same interchange in other bytes, as a partner sends it again. */
  const corrected = async (reference: string) => {
    const text = new TextDecoder().decode(await pipeline.order(reference));
    const changed = text.replace("PO-0100", "PO-0100B");
    expect(changed).not.toBe(text);
    return new TextEncoder().encode(changed);
  };
  const recipientOf = (bytes: Uint8Array) => {
    for (const { interchange } of parseMessages(bytes)) return interchange.unb?.text(3, 1) ?? "";
    return "";
  };
  const end = async (id: string) => {
    const { rows } = await pipeline.owner.query(
      "SELECT state, duplicate_of FROM api.messages WHERE id = $1",
      [id],
    );
    return [rows[0]?.state, rows[0]?.duplicate_of ?? null];
  };
  const orders = async (...ids: string[]) =>
    (await Promise.all(ids.map((id) => pipeline.deliveries(id))))
      .flat()
      .filter((delivery) => delivery.endpoint === "erp-in").length;

  it("are claimed when its original was refused: a corrected copy is then a duplicate", async () => {
    const first = await refused(await pipeline.order("IC000901"));
    const replay = await replayed(first);
    const copy = await received(await corrected("IC000901"));
    expect([await end(replay), await end(copy)]).toEqual([
      ["mapped", null],
      ["duplicate", replay],
    ]);
    expect(await orders(first, replay, copy)).toBe(1);
  });

  it("are not processed when a corrected copy came before the replay", async () => {
    const first = await refused(await pipeline.order("IC000902"));
    const copy = await received(await corrected("IC000902"));
    const replay = await replayed(first);
    expect([await end(copy), await end(replay)]).toEqual([
      ["mapped", null],
      ["duplicate", copy],
    ]);
    expect(await orders(first, replay, copy)).toBe(1);
  });

  it("are processed again by the replay of an original that held them", async () => {
    const first = await received(await pipeline.order("IC000903"));
    await pipeline.result(first, "delivered");
    const replay = await replayed(first);
    expect(await end(replay)).toEqual(["mapped", null]);
    // And by the next, though the first holds nothing of its own.
    await pipeline.result(replay, "delivered");
    expect(await end(await replayed(replay))).toEqual(["mapped", null]);
    // The original still holds them.
    expect(await end(await received(await corrected("IC000903")))).toEqual(["duplicate", first]);
  });

  it("are processed by the second replay of a refused file, when the first failed after its claim", async () => {
    const first = await refused(await pipeline.order("IC000904"));
    const replay = await replayed(first);
    await pipeline.result(replay, "failed");
    expect((await pipeline.message(replay)).state).toBe("failed");
    // Of the original, or of the replay: both are of the same file, which one of them claimed.
    expect(await end(await replayed(first))).toEqual(["mapped", null]);
    expect(await end(await received(await corrected("IC000904")))).toEqual(["duplicate", replay]);
  });

  it("are not known in a copy under another control reference: both are orders", async () => {
    // As a partner's system numbers a file it exports again. The documentation says to look first.
    const first = await refused(await pipeline.order("IC000913"));
    const replay = await replayed(first);
    const copy = await received(await corrected("IC000914"));
    expect([await end(replay), await end(copy)]).toEqual([
      ["mapped", null],
      ["mapped", null],
    ]);
  });

  it("are not processed by another replay either, when the first was a duplicate of a copy", async () => {
    const first = await refused(await pipeline.order("IC000908"));
    const copy = await received(await corrected("IC000908"));
    expect(await end(await replayed(first))).toEqual(["duplicate", copy]);
    // Nobody said that its orders are new: it is the original that is replayed again.
    expect(await end(await replayed(first))).toEqual(["duplicate", copy]);
  });

  it("are answered once: a replay says nothing of what a copy holds", async () => {
    const first = await refused(await pipeline.order("IC000909"));
    const copy = await received(await corrected("IC000909"));
    const replay = await replayed(first);
    expect((await end(replay))[0]).toBe("duplicate");
    expect([
      await pipeline.contrls(first),
      await pipeline.contrls(copy),
      await pipeline.contrls(replay),
    ]).toMatchObject([[], { length: 1 }, []]);
  });

  it("are answered by the replay of one that said nothing, once its orders are found to be new", async () => {
    // The partner's references start again: this one was used by another order, long ago.
    const old = await received(await corrected("IC000915"));
    const first = await refused(await pipeline.order("IC000915"));
    const silent = await replayed(first);
    expect(await end(silent)).toEqual(["duplicate", old]);
    const again = await replayedAsNew(silent);
    expect(await end(again)).toEqual(["mapped", null]);
    const outcomes = async (id: string) =>
      (await pipeline.contrls(id)).map((contrl) => readContrl(contrl).acknowledgements[0]?.outcome);
    expect([await outcomes(first), await outcomes(silent), await outcomes(again)]).toEqual([
      [],
      [],
      ["accepted"],
    ]);
    // Once: the next one has an answer before it.
    await pipeline.result(again, "delivered");
    expect(await outcomes(await replayed(again))).toEqual([]);
  });

  it("fail the replay whose file holds new ones beside one received since", async () => {
    const both = async () => {
      const [one, two] = await Promise.all(
        ["IC000910", "IC000911"].map(async (reference) =>
          new TextDecoder().decode(await pipeline.order(reference)),
        ),
      );
      const [header] = /^UNA[^U]*/.exec(two as string) ?? [""];
      return new TextEncoder().encode(`${one}${(two as string).slice(header.length)}`);
    };
    const first = await refused(await both());
    const copy = await received(await corrected("IC000911"));
    const replay = await replayed(first);
    expect((await pipeline.message(replay)).code).toBe("INTERCHANGE_RECEIVED_ALREADY");
    expect((await pipeline.message(copy)).state).toBe("mapped");
    // The partner has the answer of its copy, and hears only of the other interchange.
    const answers = (await pipeline.contrls(replay)).flatMap(
      (contrl) => readContrl(contrl).acknowledgements,
    );
    expect(answers.map((a) => `${a.reference} ${a.outcome}`)).toEqual(["IC000910 rejected"]);
  });

  it("are processed by both replays read at the same moment, and held by one", async () => {
    const first = await refused(await pipeline.order("IC000905"));
    // The first replay, in the hands of another replica: its interchange is claimed, not committed.
    const one = await pipeline.replay(first, { start: false });
    const other = await pipeline.worker.connect();
    try {
      await other.query("BEGIN");
      await pipeline.store.earlierReadings(other, one);
      await other.query("SELECT api.try_transition($1, 'received', 'parsed', 'worker')", [one]);
      const key = {
        sender: PARTNER_GLN,
        senderQualifier: "14",
        recipient: recipientOf(await pipeline.order("IC000905")),
        recipientQualifier: "14",
        reference: "IC000905",
      };
      expect(await pipeline.store.claimInterchanges(other, one, [key])).toEqual([]);
      const second = replayed(first);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await other.query("COMMIT");
      expect(await end(await second)).toEqual(["mapped", null]);
      const { rows } = await pipeline.owner.query(
        "SELECT replay FROM api.interchanges WHERE message_id = ANY ($1) ORDER BY id",
        [[one, await second]],
      );
      expect(rows.map((row) => row["replay"])).toEqual([false, true]);
    } finally {
      other.release();
    }
  });

  it("are claimed by a replay whose original retention removed", async () => {
    const first = await refused(await pipeline.order("IC000912"));
    // Without the versions chosen for it, which a replay cannot keep alone before 0041.
    const { rows } = await pipeline.owner.query(
      `INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256, file_name, replay_of)
        SELECT environment_id, direction, partner_id, flow_id, file_sha256, 'again', id FROM api.messages WHERE id = $1
        RETURNING id, encode(file_sha256, 'hex') AS sha256`,
      [first],
    );
    await pipeline.owner.query("DELETE FROM api.messages WHERE id = $1", [first]);
    const replay = String(rows[0]?.id);
    await pipeline.send("messages", "message.parse", replay, { fileSha256: rows[0]?.sha256 });
    await pipeline.run();
    expect(await end(replay)).toEqual(["mapped", null]);
    expect(await end(await received(await corrected("IC000912")))).toEqual(["duplicate", replay]);
  });

  it("are processed by the replay of a duplicate, which somebody found to be new", async () => {
    const first = await received(await pipeline.order("IC000906"));
    const copy = await received(await corrected("IC000906"));
    expect(await end(copy)).toEqual(["duplicate", first]);
    expect(await end(await replayedAsNew(copy))).toEqual(["mapped", null]);
  });

  it("stay as they were marked when their row changes", async () => {
    const first = await refused(await pipeline.order("IC000907"));
    const replay = await replayed(first);
    await pipeline.result(replay, "failed");
    await replayed(first);
    await pipeline.owner.query(
      "UPDATE api.interchanges SET control_reference = control_reference WHERE message_id = $1",
      [replay],
    );
    expect(await end(await received(await corrected("IC000907")))).toEqual(["duplicate", replay]);
  });
});
