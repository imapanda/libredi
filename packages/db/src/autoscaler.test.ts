import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { AUTOSCALER_QUEUES, autoscalerPasswordFromEnv, ensureAutoscaler } from "./autoscaler.ts";
import { migrate } from "./migrate.ts";
import {
  freshDatabase,
  sqlState,
  TEST_DATABASE_URL,
  type TestDatabase,
  withClient,
} from "./testing.ts";

const PASSWORD = "0123456789abcdef0123456789abcdef";

describe("the password of the autoscaler", () => {
  it("is that of its variable, and nothing when it is unset or empty", () => {
    expect(autoscalerPasswordFromEnv({ LIBREDI_AUTOSCALER_DB_PASSWORD: PASSWORD })).toBe(PASSWORD);
    expect(autoscalerPasswordFromEnv({ LIBREDI_AUTOSCALER_DB_PASSWORD: "" })).toBeUndefined();
    expect(autoscalerPasswordFromEnv({})).toBeUndefined();
  });

  it("is refused, without being quoted, when it is too short", () => {
    const run = () => autoscalerPasswordFromEnv({ LIBREDI_AUTOSCALER_DB_PASSWORD: "hunter2" });
    expect(run).toThrow(/^LIBREDI_AUTOSCALER_DB_PASSWORD must be/);
    expect(run).not.toThrow(/hunter2/);
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("the login of the autoscaler, on PostgreSQL", () => {
  let database: TestDatabase;
  const role = `libredi_test_scaler_${randomBytes(4).toString("hex")}`;
  const url = (password = PASSWORD): string => {
    const own = new URL(database.url);
    own.username = role;
    own.password = password;
    return own.toString();
  };
  afterEach(async () => {
    await database.drop();
    const server = new URL(TEST_DATABASE_URL);
    server.pathname = "/postgres";
    await withClient(server.toString(), (client) => client.query(`DROP ROLE IF EXISTS ${role}`));
  });

  it("counts the jobs that wait, and reads, writes and sends none", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    await ensureAutoscaler(database.url, PASSWORD, role);
    await withClient(database.url, (client) =>
      client.query(`SELECT pgmq.send('messages', '{"secret": true}'::jsonb)`),
    );
    // The query of infra/helm/libredi/templates/autoscaling.yaml.
    const waiting = AUTOSCALER_QUEUES.map(
      (queue) =>
        `(SELECT vt FROM pgmq.q_${queue} WHERE vt <= statement_timestamp() ORDER BY vt LIMIT 400)`,
    ).join(" UNION ALL ");
    await withClient(url(), async (client) => {
      const { rows } = await client.query(
        `SELECT count(*)::int AS waiting FROM (${waiting}) AS waiting`,
      );
      expect(rows).toEqual([{ waiting: 1 }]);
      // It can read the index on vt, and only it: no queue is read whole, whatever is in it.
      await client.query("SET enable_seqscan = off");
      await client.query("SET enable_bitmapscan = off");
      const plan = await client.query(`EXPLAIN (COSTS OFF) ${waiting}`);
      const nodes = plan.rows.map((row) => row["QUERY PLAN"] as string).join("\n");
      expect(nodes.match(/Index (Only )?Scan using q_\w+_vt_idx/g)).toHaveLength(3);
      expect(nodes).not.toMatch(/Seq Scan|Sort/);
    });
    for (const sql of [
      "SELECT message FROM pgmq.q_messages",
      "SELECT vt FROM pgmq.q_messages_dlq",
      "SELECT * FROM pgmq.read('messages', 1, 1)",
      "SELECT pgmq.send('messages', '{}'::jsonb)",
      "SELECT pgmq.purge_queue('messages')",
      "DELETE FROM pgmq.q_messages",
      "UPDATE pgmq.q_messages SET vt = now()",
      "SELECT * FROM api.messages",
      "SELECT * FROM api.tokens",
    ]) {
      expect(await sqlState(() => withClient(url(), (client) => client.query(sql))), sql).toBe(
        "42501",
      );
    }
  });

  it("takes its new password at the next start, and a queue made again", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    await ensureAutoscaler(database.url, PASSWORD, role);
    await withClient(database.url, async (client) => {
      await client.query("SET ROLE libredi_owner");
      await client.query(`REVOKE ALL (vt) ON pgmq.q_messages FROM ${role}`);
    });
    const changed = "fedcba9876543210fedcba9876543210";
    await ensureAutoscaler(database.url, changed, role);
    await withClient(url(changed), (client) => client.query("SELECT vt FROM pgmq.q_messages"));
    expect(await sqlState(() => withClient(url(), async () => undefined))).toBe("28P01");
  });
});
