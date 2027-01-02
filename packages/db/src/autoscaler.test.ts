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
    const waiting = AUTOSCALER_QUEUES.flatMap((queue) =>
      ["IS NULL", "IS NOT NULL"].map(
        (read) =>
          `(SELECT vt FROM pgmq.q_${queue} WHERE last_read_at ${read} AND vt <= statement_timestamp() LIMIT 400)`,
      ),
    ).join(" UNION ALL ");
    await withClient(url(), async (client) => {
      const { rows } = await client.query(
        `SELECT count(*)::int AS waiting FROM (${waiting}) AS waiting`,
      );
      expect(rows).toEqual([{ waiting: 1 }]);
    });
    // No queue is read whole, whatever is in it: 100,000 jobs wait for their time, half of them
    // taken before, and PostgreSQL has not counted them since.
    await withClient(database.url, (client) =>
      client.query(
        `INSERT INTO pgmq.q_messages (vt, last_read_at, headers, message)
          SELECT now() + interval '1 hour', CASE WHEN g % 2 = 0 THEN now() END,
            jsonb_build_object('x-pgmq-group', 'p' || g % 200), '{}' FROM generate_series(1, 100000) g`,
      ),
    );
    await withClient(url(), async (client) => {
      const { rows } = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${waiting}`);
      const plan = rows[0]["QUERY PLAN"][0].Plan;
      expect(JSON.stringify(plan).match(/"q_\w+_(fresh|read)_idx"/g)).toHaveLength(6);
      expect(plan["Shared Hit Blocks"] + plan["Shared Read Blocks"]).toBeLessThan(1500);
      expect(plan["Actual Rows"]).toBe(1);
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
