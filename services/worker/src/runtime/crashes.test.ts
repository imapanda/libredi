import { TEST_DATABASE_URL } from "@libredi/db/testing";
import { acknowledge } from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresPipeline } from "./testing.ts";

/*
 * No message lost, none done twice, wherever a worker stops (docs/vision.md, ADR 12). The jobs of a
 * message are run with the process ended after each of their statements in turn, then by another
 * worker; and with the process held up before each of them while another worker takes the job. Each
 * time, the message ends as it does without an accident: the same history, the same files handed to
 * the connectors, once, and the next reference of the partner's counter, without a gap.
 *
 * Every statement is a place to stop: one added to the pipeline is covered without a change here.
 */

describe.skipIf(TEST_DATABASE_URL === "")("a worker that stops anywhere", () => {
  let pipeline: PostgresPipeline;
  beforeAll(async () => {
    pipeline = await PostgresPipeline.open();
  }, 30_000);
  afterAll(() => pipeline?.close());

  /** What a message left behind, without what differs from one message to the next. */
  const left = async (id: string) => {
    const { state, code } = await pipeline.message(id);
    const count = async (sql: string) =>
      Number((await pipeline.owner.query(sql, [id])).rows[0]?.count);
    return {
      state,
      code,
      history: await pipeline.history(id),
      delivered: (await pipeline.deliveries(id)).map(({ endpoint, fileName }) => [
        endpoint,
        fileName.replace(id, "<id>").replace(/^\d+/, "<reference>"),
      ]),
      outputs: await count("SELECT count(*) FROM api.outputs WHERE message_id = $1"),
      documents: await count("SELECT count(*) FROM api.documents WHERE message_id = $1"),
      interchanges: await count("SELECT count(*) FROM api.interchanges WHERE message_id = $1"),
      jobs: await count(
        "SELECT (SELECT count(*) FROM pgmq.q_messages WHERE message ->> 'messageId' = $1) + (SELECT count(*) FROM pgmq.q_messages_dlq WHERE message -> 'message' ->> 'messageId' = $1) + (SELECT count(*) FROM pgmq.q_worker_events WHERE message ->> 'messageId' = $1) AS count",
      ),
    };
  };

  /** A despatch sent to the partner, and the partner's CONTRL for it, received and not read yet. */
  const answered = async (options: { rejected?: boolean } = {}) => {
    const sent = await pipeline.receive(pipeline.despatches, await pipeline.despatch());
    await pipeline.run();
    const [delivery] = await pipeline.deliveries(sent);
    const contrl = acknowledge(await pipeline.archive.get(delivery?.archiveSha256 as string), {
      reference: "CT1",
      validate: { registries: [...corpusRegistries] },
      ...options,
    }).interchanges[0]?.contrl as Uint8Array;
    return [sent, await pipeline.receive(pipeline.orders, contrl)];
  };

  /** What is received, whose jobs are then run: the messages to look at, and the queue. */
  const cases: [string, "messages" | "events", () => Promise<string[]>][] = [
    [
      "an order, its CONTRL and its file for the ERP",
      "messages",
      async () => [await pipeline.receive(pipeline.orders, await pipeline.order())],
    ],
    [
      "an order refused, and the CONTRL that says so",
      "messages",
      async () => {
        const text = new TextDecoder().decode(await pipeline.order());
        const wrong = text.replace(/UNT\+(\d+)\+/, (_all, n) => `UNT+${Number(n) + 1}+`);
        return [await pipeline.receive(pipeline.orders, new TextEncoder().encode(wrong))];
      },
    ],
    [
      "a despatch, its reference and its file for the partner",
      "messages",
      async () => [await pipeline.receive(pipeline.despatches, await pipeline.despatch())],
    ],
    [
      "a CONTRL that comes before the result of the delivery",
      "messages",
      async () => await answered(),
    ],
    [
      "a CONTRL that rejects what was sent",
      "messages",
      async () => await answered({ rejected: true }),
    ],
    [
      "the result of a delivery",
      "events",
      async () => {
        const id = await pipeline.receive(pipeline.orders, await pipeline.order());
        await pipeline.run();
        const [erp] = (await pipeline.deliveries(id)).filter((d) => d.endpoint === "erp-in");
        await pipeline.send("worker_events", "transport.result", id, {
          deliveryId: erp?.id,
          archiveSha256: erp?.archiveSha256,
          outcome: "delivered",
          at: new Date().toISOString(),
          attempt: 1,
        });
        return [id];
      },
    ],
  ];

  /** The references the partner's counter gave, in the order the files were handed over. */
  const references = async () =>
    (
      await pipeline.owner.query(
        "SELECT message -> 'payload' ->> 'fileName' AS name FROM pgmq.q_connectors_deliver WHERE message -> 'payload' ->> 'endpoint' = 'partner-in' ORDER BY msg_id",
      )
    ).rows.map((row) => Number(/^\d+/.exec(row.name)?.[0]));

  const work = (queue: "messages" | "events") =>
    queue === "messages" ? pipeline.run() : pipeline.events();

  it.each(cases)(
    "ends, after every statement, and another does %s as if nothing happened",
    async (_name, queue, receive) => {
      const clean = await receive();
      const statements = await pipeline.crash(queue, Number.POSITIVE_INFINITY);
      const expected = await Promise.all(clean.map(left));
      expect(statements).toBeGreaterThan(5);
      expect(expected.at(-1)?.jobs).toBe(0);
      for (let after = 0; after < statements; after++) {
        const ids = await receive();
        expect(await pipeline.crash(queue, after)).toBe(after);
        await work(queue);
        expect(await Promise.all(ids.map(left)), `ended after ${after} statements`).toEqual(
          expected,
        );
      }
      const given = await references();
      expect(given).toEqual(given.map((_, i) => i + 1));
    },
    120_000,
  );

  it.each(cases)(
    "is held up, before every statement, while another does %s, once",
    async (_name, queue, receive) => {
      const clean = await receive();
      const statements = await pipeline.crash(queue, Number.POSITIVE_INFINITY);
      const expected = await Promise.all(clean.map(left));
      for (let before = 0; before < statements; before++) {
        const ids = await receive();
        const slow = pipeline.stall(queue, before);
        await slow.paused;
        await pipeline.leasesEnd();
        const other = work(queue);
        // The other worker ends, or waits for a row the first one holds.
        await Promise.race([other, new Promise((resolve) => setTimeout(resolve, 50))]);
        slow.release();
        await Promise.all([slow.done, other]);
        await pipeline.leasesEnd();
        await work(queue);
        expect(await Promise.all(ids.map(left)), `held up before statement ${before}`).toEqual(
          expected,
        );
      }
      const given = await references();
      expect(given).toEqual(given.map((_, i) => i + 1));
    },
    120_000,
  );
});
