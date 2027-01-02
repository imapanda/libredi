import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { PgMessageStore } from "./stores/messages.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * What two workers do to the same rows at the same moment (#786): each test holds one transaction
 * open while the other runs, so that it fails when a lock of the SQL functions is taken away, or
 * taken in another order.
 */

describe.skipIf(TEST_DATABASE_URL === "")("two workers at once, on PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let environment: number;
  let partner: string;
  const store = new PgMessageStore();

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 5 });
    environment = (
      await owner.query(
        "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id",
      )
    ).rows[0].id;
    partner = (
      await owner.query(
        "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail') RETURNING id",
        [environment],
      )
    ).rows[0].id;
  }, 60_000);
  afterAll(async () => {
    await owner?.end();
    await database?.drop();
  });

  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  const message = async (daysAgo = 0, duplicateOf: string | null = null): Promise<string> =>
    (
      await owner.query(
        `INSERT INTO api.messages (environment_id, direction, partner_id, state, duplicate_of, received_at)
          VALUES ($1, 'inbound', $2, CASE WHEN $3::uuid IS NULL THEN 'received' ELSE 'duplicate' END,
            $3, now() - make_interval(days => $4)) RETURNING id`,
        [environment, partner, duplicateOf, daysAgo],
      )
    ).rows[0].id;

  interface Session {
    client: pg.PoolClient;
    pid: number;
  }
  /** Runs `work` with sessions of the worker, each in a transaction of its own, ended afterwards. */
  async function sessions(count: number, work: (sessions: Session[]) => Promise<void>) {
    const opened: Session[] = [];
    try {
      for (let i = 0; i < count; i++) {
        const client = await owner.connect();
        await client.query("BEGIN; SET LOCAL ROLE libredi_worker; SET LOCAL lock_timeout = '20s'");
        const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
        opened.push({ client, pid: rows[0].pid });
      }
      await work(opened);
    } finally {
      for (const { client } of opened) {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    }
  }
  /** A statement that waits: its failure is thrown when it is asked for, not when nobody listens. */
  const settled = <T>(statement: Promise<T>): (() => Promise<T>) => {
    statement.catch(() => undefined);
    return () => statement;
  };
  /** Waits until a session waits for a lock, and returns the sessions it waits for. */
  async function blockersOf(session: Session): Promise<number[]> {
    for (let tries = 0; tries < 200; tries++) {
      const { rows } = await owner.query("SELECT pg_blocking_pids($1) AS pids", [session.pid]);
      if (rows[0].pids.length > 0) return rows[0].pids;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return [];
  }
  const all = <T extends number>(sessions: Session[], count: T) => {
    if (sessions.length !== count) throw new Error(`${sessions.length} sessions`);
    return sessions as Session[] & { length: T };
  };

  it("says that all the files are delivered when their last two results come together", async () => {
    const id = await message();
    const [a, b] = [sha256("orders"), sha256("lines")];
    await sessions(1, async ([only]) => {
      const client = (only as Session).client;
      await store.setOutputs(client, id, [
        { name: "orders.csv", sha256: a, size: 10 },
        { name: "lines.csv", sha256: b, size: 20 },
      ]);
      await client.query("COMMIT");
    });
    await sessions(2, async (pair) => {
      const [first, second] = all(pair, 2) as unknown as [Session, Session];
      expect(await store.markDelivered(first.client, id, a)).toBe("some");
      const marking = settled(store.markDelivered(second.client, id, b));
      // Without the lock on the message, the second would not see the first and answer "some" too:
      // the message would stay `mapped` for ever, with every file delivered.
      expect(await blockersOf(second)).toEqual([first.pid]);
      await first.client.query("COMMIT");
      expect(await marking()).toBe("all");
    });
  }, 30_000);

  it("claims the interchanges of two files in one order, whatever the order of each file", async () => {
    const interchange = (reference: string) => ({
      sender: "9520000000011",
      senderQualifier: "14",
      recipient: "9520000000035",
      recipientQualifier: "14",
      reference,
    });
    const [holding, one, other] = [await message(), await message(), await message()];
    await sessions(3, async (three) => {
      const [holder, first, second] = all(three, 3) as unknown as [Session, Session, Session];
      await store.claimInterchanges(holder.client, holding, [interchange("IC2")]);
      const claims = [
        settled(
          store.claimInterchanges(first.client, one, [interchange("IC1"), interchange("IC2")]),
        ),
      ];
      expect(await blockersOf(first)).toEqual([holder.pid]); // it has IC1, and waits for IC2
      claims.push(
        settled(
          store.claimInterchanges(second.client, other, [interchange("IC2"), interchange("IC1")]),
        ),
      );
      // It asks for IC1 first too, and holds nothing that the other will ask for: no deadlock.
      expect(await blockersOf(second)).toEqual([first.pid]);
      await holder.client.query("ROLLBACK");
      expect(await claims[0]?.()).toEqual([]);
      await first.client.query("COMMIT");
      expect((await claims[1]?.())?.map((repeat) => repeat.originalMessageId)).toEqual([one, one]);
    });
  }, 60_000);

  const failed = async (daysAgo: number) => {
    const id = await message(daysAgo);
    await owner.query(
      "SELECT api.try_transition($1, 'received', 'failed', 'worker', NULL, NULL, NULL, NULL)",
      [id],
    );
    return id;
  };
  const sweep = (client: Pick<pg.Client, "query">, limit: number) =>
    client.query("SELECT * FROM api.worker_retention_apply('test', 'P90D', '{}', '{}', $1)", [
      limit,
    ]);
  const left = async () =>
    (await owner.query<{ id: string }>("SELECT id FROM api.messages")).rows.map((row) => row.id);

  it("keeps a message whose legal hold is set while the retention sweep runs", async () => {
    const [held, expired] = [await failed(400), await failed(400)];
    const person = await owner.connect();
    try {
      await sessions(1, async ([only]) => {
        const worker = only as Session;
        await person.query("BEGIN");
        await person.query("UPDATE api.messages SET legal_hold = true WHERE id = $1", [held]);
        const sweeping = settled(sweep(worker.client, 1000)); // it read the message as not on hold
        const blockers = await blockersOf(worker);
        await person.query("COMMIT"); // whatever comes next: the sweep waits for it
        expect(blockers).toHaveLength(1);
        await sweeping();
        await worker.client.query("COMMIT");
      });
    } finally {
      await person.query("ROLLBACK");
      person.release();
    }
    const messages = await left();
    expect(messages).toContain(held);
    expect(messages).not.toContain(expired);
  }, 30_000);

  it("removes an original with the last message that repeats it, whatever fits in a batch", async () => {
    const original = await failed(700);
    const duplicate = await message(650, original);
    const both = async () => (await left()).filter((id) => [original, duplicate].includes(id));
    // A batch of one holds the original, not its duplicate, which refers to it.
    await sweep(owner, 1);
    expect([0, 2]).toContain((await both()).length);
    for (let sweeps = 0; sweeps < 3; sweeps++) await sweep(owner, 1000);
    expect(await both()).toEqual([]);
  }, 30_000);
});
