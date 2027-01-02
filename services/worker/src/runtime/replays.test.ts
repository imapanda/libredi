import { TEST_DATABASE_URL } from "@libredi/db/testing";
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

  it("are processed by both replays read at the same moment, and held by one", async () => {
    const first = await refused(await pipeline.order("IC000905"));
    const replays = [await pipeline.replay(first), await pipeline.replay(first)];
    await Promise.all([pipeline.run(), pipeline.run()]);
    expect(await Promise.all(replays.map(async (id) => (await end(id))[0]))).toEqual([
      "mapped",
      "mapped",
    ]);
    const { rows } = await pipeline.owner.query(
      "SELECT replay FROM api.interchanges WHERE message_id = ANY ($1) ORDER BY replay",
      [replays],
    );
    expect(rows.map((row) => row["replay"])).toEqual([false, true]);
  });

  it("are processed by the replay of a duplicate, which somebody found to be new", async () => {
    const first = await received(await pipeline.order("IC000906"));
    const copy = await received(await corrected("IC000906"));
    expect(await end(copy)).toEqual(["duplicate", first]);
    // As api.replay_message records it, which refuses a duplicate until #680.
    const { rows } = await pipeline.owner.query(
      `INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, file_sha256, file_name, replay_of)
        SELECT environment_id, direction, partner_id, flow_id, file_sha256, 'again', id FROM api.messages WHERE id = $1
        RETURNING id, encode(file_sha256, 'hex') AS sha256`,
      [copy],
    );
    const replay = String(rows[0]?.id);
    await pipeline.send("messages", "message.parse", replay, { fileSha256: rows[0]?.sha256 });
    await pipeline.run();
    expect(await end(replay)).toEqual(["mapped", null]);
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
