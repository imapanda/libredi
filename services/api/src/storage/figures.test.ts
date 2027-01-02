import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { incidentId } from "@libredi/alerts";
import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuidv7 } from "../messages/uuid.ts";
import { PgMessageFigures } from "./postgres.ts";

/*
 * The figures of the gauges of metrics.ts (#453), counted as libredi_api, the role of the api
 * service, so that a missing grant fails here. Skipped without LIBREDI_TEST_DATABASE_URL
 * (scripts/test-database.sh sets it).
 */

describe.skipIf(TEST_DATABASE_URL === "")("PgMessageFigures", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let api: pg.Pool;
  let made = 0;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    api = new pg.Pool({ connectionString: database.url, max: 2, options: "-c role=libredi_api" });
    await owner.query(
      "INSERT INTO api.environments (key, name) VALUES ('test', 'Test'), ('production', 'Production')",
    );
  });
  afterAll(async () => {
    await api?.end();
    await owner?.end();
    await database?.drop();
  });

  /** A message of the environment, test by default, moved through `states` from `received`. */
  async function message(
    direction: "inbound" | "outbound",
    states: string[],
    environment = "test",
  ): Promise<string> {
    const id = uuidv7(Date.now());
    const sha = Buffer.alloc(32, ++made);
    await owner.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES ($1, 1) ON CONFLICT DO NOTHING",
      [sha],
    );
    await owner.query(
      `INSERT INTO api.messages (id, environment_id, direction, file_sha256)
        SELECT $1, id, $2, $3 FROM api.environments WHERE key = $4`,
      [id, direction, sha, environment],
    );
    let from = "received";
    for (const to of states) {
      await owner.query(
        "SELECT api.record_transition($1, $2, $3, 'worker', NULL, NULL, NULL, $4)",
        [id, from, to, to === "failed" ? { code: "X" } : null],
      );
      from = to;
    }
    return id;
  }

  /** The interchange of a message, which asks for a CONTRL or not: made before it is delivered. */
  const interchange = (id: string, reference: string, asks: boolean | null = true) =>
    owner.query(
      `INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id,
          recipient_id, control_reference, acknowledgement_requested)
        SELECT id, 1, environment_id, direction, 'SENDER', 'RECIPIENT', $2, $3 FROM api.messages
        WHERE id = $1`,
      [id, reference, asks],
    );

  /** An outbound message whose interchange asks for a CONTRL, delivered, then moved through `after`. */
  async function sent(
    reference: string,
    asks: boolean | null,
    after: string[] = [],
    environment = "test",
  ): Promise<string> {
    const id = await message("outbound", ["parsed", "validated", "mapped"], environment);
    await interchange(id, reference, asks);
    let from = "mapped";
    for (const to of ["delivered", ...after]) {
      await owner.query(
        "SELECT api.record_transition($1, $2, $3, 'worker', NULL, NULL, NULL, $4)",
        [id, from, to, to === "failed" ? { code: "X" } : null],
      );
      from = to;
    }
    return id;
  }

  it("counts the messages of every environment in every step, and those that wait for a CONTRL", async () => {
    const empty = await new PgMessageFigures(api).read();
    // Every environment, the four steps and `failed`, at zero: a gauge that empties says so.
    expect(empty.states).toHaveLength(2 * 5);
    expect(empty.states.every((figure) => figure.count === 0)).toBe(true);
    expect(empty.acknowledgements).toEqual(
      expect.arrayContaining([
        { environment: "test", awaited: 0, oldestSeconds: 0 },
        { environment: "production", awaited: 0, oldestSeconds: 0 },
      ]),
    );
    expect(empty.inProgress.every((figure) => figure.oldestSeconds === 0)).toBe(true);

    await message("inbound", []);
    const replayed = await message("inbound", ["parsed", "failed"]);
    await message("inbound", ["parsed", "validated", "mapped", "failed"]);
    // Delivered to the ERP: no CONTRL is awaited for a message without an interchange.
    await message("inbound", ["parsed", "validated", "mapped", "delivered"]);
    await sent("1001", true);
    // Nothing is awaited once it came, or refused the message; nor by an interchange that did not ask
    // for it (#653), nor by one recorded before the api knew.
    await sent("1002", true, ["acknowledged"]);
    await sent("1005", true, ["failed"]);
    await sent("1003", false);
    await sent("1004", null);

    const figures = await new PgMessageFigures(api).read();
    const count = (environment: string, state: string) =>
      figures.states.find((f) => f.environment === environment && f.state === state)?.count;
    expect(count("test", "received")).toBe(1);
    expect(count("test", "failed")).toBe(3);
    expect(count("production", "failed")).toBe(0);
    // What is done with is not counted: millions of messages, which the console and SQL can count.
    expect(count("test", "delivered")).toBeUndefined();
    // Three failed, the one its partner refused among them, none replayed: all wait for a person.
    expect(figures.failedUnhandled.find((f) => f.environment === "test")?.count).toBe(3);
    // One replayed: its replay carries it on, it no longer waits.
    const replay = uuidv7(Date.now());
    await owner.query(
      `INSERT INTO api.messages (id, environment_id, direction, file_sha256, state, replay_of)
        SELECT $1, environment_id, direction, file_sha256, 'received', id FROM api.messages WHERE id = $2`,
      [replay, replayed],
    );
    const after = await new PgMessageFigures(api).read();
    expect(after.failedUnhandled.find((f) => f.environment === "test")?.count).toBe(2);
    // The replay fails in turn: it waits for a person, its original still does not.
    let from = "received";
    for (const to of ["parsed", "failed"]) {
      await owner.query(
        "SELECT api.record_transition($1, $2, $3, 'worker', NULL, NULL, NULL, $4)",
        [replay, from, to, to === "failed" ? { code: "X" } : null],
      );
      from = to;
    }
    const chain = await new PgMessageFigures(api).read();
    expect(chain.failedUnhandled.find((f) => f.environment === "test")?.count).toBe(3);

    // The message still `received`, a moment ago.
    const inStep = (environment: string, state: string) =>
      figures.inProgress.find((f) => f.environment === environment && f.state === state);
    expect(inStep("test", "received")?.oldestSeconds).toBeGreaterThanOrEqual(0);
    expect(inStep("test", "received")?.oldestSeconds).toBeLessThan(120);
    // Every environment and step, at zero: the figures of one step are not another's.
    expect(figures.inProgress).toHaveLength(2 * 4);
    expect(inStep("production", "mapped")?.oldestSeconds).toBe(0);

    const test = figures.acknowledgements.find((f) => f.environment === "test");
    expect(test?.awaited).toBe(1);
    // Delivered a moment ago.
    expect(test?.oldestSeconds).toBeGreaterThanOrEqual(0);
    expect(test?.oldestSeconds).toBeLessThan(120);
    expect(figures.acknowledgements.find((f) => f.environment === "production")).toEqual({
      environment: "production",
      awaited: 0,
      oldestSeconds: 0,
    });
  });

  it("ages a message from its last transition, not from its receipt, and awaits only what was sent", async () => {
    await owner.query("INSERT INTO api.environments (key, name) VALUES ('staging', 'Staging')");
    const ago = (id: string, received: string, moved: string) =>
      Promise.all([
        owner.query(
          `UPDATE api.messages
            SET received_at = now() - $2::interval, updated_at = now() - $3::interval
            WHERE id = $1`,
          [id, received, moved],
        ),
        owner.query(`UPDATE api.transitions SET at = now() - $2::interval WHERE message_id = $1`, [
          id,
          moved,
        ]),
      ]);
    // Received three hours ago, parsed ten minutes ago: in its step for ten minutes.
    const parsed = await message("inbound", ["parsed"], "staging");
    await ago(parsed, "3 hours", "10 minutes");
    // Received five hours ago, delivered two hours ago: its CONTRL awaited for two hours.
    const delivered = await sent("2001", true, [], "staging");
    const awaitedFor = (time: string) =>
      owner.query(
        `UPDATE api.interchanges SET acknowledgement_awaited_since = now() - $2::interval
          WHERE message_id = $1`,
        [delivered, time],
      );
    await ago(delivered, "5 hours", "2 hours");
    await awaitedFor("2 hours");

    const figures = await new PgMessageFigures(api).read();
    const inStep = (state: string) =>
      figures.inProgress.find((f) => f.environment === "staging" && f.state === state)
        ?.oldestSeconds ?? -1;
    expect(inStep("parsed")).toBeGreaterThanOrEqual(600);
    expect(inStep("parsed")).toBeLessThan(700);
    expect(inStep("mapped")).toBe(0);
    const awaited = figures.acknowledgements.find((f) => f.environment === "staging");
    expect(awaited?.awaited).toBe(1);
    expect(awaited?.oldestSeconds).toBeGreaterThanOrEqual(7200);
    expect(awaited?.oldestSeconds).toBeLessThan(7300);
    // Past the days the in-app alerts look back, a CONTRL that never came is no longer awaited.
    await awaitedFor("9 days 1 minute");
    const later = await new PgMessageFigures(api).read();
    expect(later.acknowledgements.find((f) => f.environment === "staging")).toEqual({
      environment: "staging",
      awaited: 0,
      oldestSeconds: 0,
    });
  });

  it("counts a message once, whatever its interchanges, and from its delivery", async () => {
    await owner.query("INSERT INTO api.environments (key, name) VALUES ('late', 'Late')");
    const id = await message("outbound", ["parsed", "validated", "mapped"], "late");
    await interchange(id, "3001");
    await owner.query(
      `INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id,
          recipient_id, control_reference, acknowledgement_requested)
        SELECT id, 2, environment_id, direction, 'SENDER', 'RECIPIENT', '3002', true
        FROM api.messages WHERE id = $1`,
      [id],
    );
    await owner.query("SELECT api.record_transition($1, 'mapped', 'delivered', 'worker')", [id]);
    // Received long ago, and delivered now: its partner has just got it.
    await owner.query(
      "UPDATE api.messages SET received_at = now() - interval '20 days' WHERE id = $1",
      [id],
    );
    const { acknowledgements } = await new PgMessageFigures(api).read();
    expect(acknowledgements.find((f) => f.environment === "late")).toMatchObject({ awaited: 1 });
  });

  it("no longer awaits an acknowledgement that a person dealt with", async () => {
    await owner.query("INSERT INTO api.environments (key, name) VALUES ('asked', 'Asked')");
    const awaited = async () =>
      (await new PgMessageFigures(api).read()).acknowledgements.find(
        (f) => f.environment === "asked",
      )?.awaited;
    const taken = await sent("4001", true, [], "asked");
    const again = await sent("4002", true, [], "asked");
    expect(await awaited()).toBe(2);

    // Its alert acknowledged, as the console names it.
    const { rows } = await api.query<{ since: Date }>(
      "SELECT max(at) AS since FROM api.transitions WHERE message_id = $1",
      [taken],
    );
    const incident = incidentId("missing-acknowledgement", {
      id: taken,
      environment: "test",
      state: "delivered",
      since: rows[0]?.since ?? new Date(0),
    });
    await api.query(
      `INSERT INTO api.alert_acknowledgements (environment_id, incident, token_id)
        SELECT id, $1, 'token-1' FROM api.environments WHERE key = 'asked'`,
      [incident],
    );
    expect(await awaited()).toBe(1);

    // Sent again: it waits no more, and its replay will once it is delivered in its turn.
    await owner.query(
      `INSERT INTO api.messages (id, environment_id, direction, file_sha256, state, replay_of)
        SELECT $1, environment_id, direction, file_sha256, 'received', id FROM api.messages WHERE id = $2`,
      [uuidv7(Date.now()), again],
    );
    expect(await awaited()).toBe(0);
  });

  it("answers each question from the index made for it, never from a table that grows", async () => {
    // Enough messages that are done with for PostgreSQL to choose as it does on a real installation,
    // where a few rows would be read whole whatever the index.
    await owner.query("INSERT INTO api.environments (key, name) VALUES ('bulk', 'Bulk')");
    // Without the triggers, which take a message through its steps one by one.
    await owner.query(
      `BEGIN;
      SET LOCAL session_replication_role = replica;
      WITH made AS (
        INSERT INTO api.messages (id, environment_id, direction, file_sha256, state, received_at)
        SELECT gen_random_uuid(), e.id, 'outbound', sha256(convert_to(n::text, 'UTF8')),
          'acknowledged', now() - n * interval '30 seconds'
        FROM api.environments e, generate_series(1, 20000) n
        WHERE e.key = 'bulk'
        RETURNING id, environment_id
      )
      INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id,
        recipient_id, control_reference, acknowledgement_requested)
      SELECT id, 1, environment_id, 'outbound', 'SENDER', 'RECIPIENT', right(id::text, 12), true
      FROM made;
      COMMIT`,
    );
    await owner.query("ANALYZE api.messages, api.interchanges, api.messages_in_progress");
    const client = await api.connect();
    const plans: { scanned: string[]; indexes: string[] }[] = [];
    const explain = {
      query: async (text: string, values?: unknown[]) => {
        const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
          `EXPLAIN (FORMAT JSON) ${text}`,
          values,
        );
        const plan = { scanned: [] as string[], indexes: [] as string[] };
        JSON.stringify(rows[0]?.["QUERY PLAN"], (_, value: unknown) => {
          const node = value as Record<string, string> | null;
          if (node?.["Node Type"] === "Seq Scan") plan.scanned.push(node["Relation Name"] ?? "?");
          if (typeof node?.["Index Name"] === "string") plan.indexes.push(node["Index Name"]);
          return value;
        });
        plans.push(plan);
        return client.query(text, values);
      },
    };
    try {
      await new PgMessageFigures(explain as unknown as pg.Pool).read();
      // What a wrong question would show: the messages of an environment, all of them.
      await explain.query(
        "SELECT count(*) FROM api.messages WHERE environment_id = 1 AND state = 'failed'",
      );
    } finally {
      client.release();
    }
    const whole = (plan: { scanned: string[] } | undefined) =>
      plan?.scanned.filter((table) => table === "messages" || table === "interchanges");
    const [steps, failed, unhandled, acknowledgements, , wrong] = plans;
    expect(steps?.indexes).toContain("messages_pkey");
    expect(failed?.indexes).toEqual(["messages_failed"]);
    expect(unhandled?.indexes).toContain("messages_failed");
    expect(acknowledgements?.indexes).toContain("interchanges_acknowledgement_awaited");
    for (const plan of [steps, failed, unhandled, acknowledgements])
      expect(whole(plan)).toEqual([]);
    const read = [...(whole(wrong) ?? []), ...(wrong?.indexes ?? [])];
    expect(read.length).toBeGreaterThan(0);
    expect(read).not.toContain("messages_failed");
  });

  it("no longer counts a failed message once its alert is acknowledged, or after nine days (#668)", async () => {
    await owner.query("INSERT INTO api.environments (key, name) VALUES ('ops', 'Operations')");
    const waiting = async () =>
      (await new PgMessageFigures(api).read()).failedUnhandled.find((f) => f.environment === "ops")
        ?.count;
    const taken = await message("inbound", ["parsed", "failed"], "ops");
    await message("inbound", ["parsed", "failed"], "ops");
    expect(await waiting()).toBe(2);

    // The incident as the sweeps and the console name it: @libredi/alerts, in milliseconds.
    const { rows } = await api.query<{ since: Date }>(
      "SELECT max(at) AS since FROM api.transitions WHERE message_id = $1",
      [taken],
    );
    const incident = incidentId("failed", {
      id: taken,
      environment: "test",
      state: "failed",
      since: rows[0]?.since ?? new Date(0),
    });
    const acknowledge = (environment: string) =>
      api.query(
        `INSERT INTO api.alert_acknowledgements (environment_id, incident, token_id)
          SELECT id, $2, 'token-1' FROM api.environments WHERE key = $1`,
        [environment, incident],
      );
    await acknowledge("test"); // another environment's: not this message's
    expect(await waiting()).toBe(2);
    await acknowledge("ops");
    expect(await waiting()).toBe(1);

    // scripts/check-stack.sh counts the same, from its own query.
    const script = readFileSync(
      fileURLToPath(new URL("../../../../scripts/check-stack.sh", import.meta.url)),
      "utf8",
    );
    const query = /figures=\$\(psql "(SELECT e\.key,[\s\S]*?ORDER BY e\.key)"\)/.exec(script)?.[1];
    if (query === undefined) throw new Error("the query of the messages is not in the script");
    const counted = async () => {
      // As the shell passes it: \" is a quote inside its double quotes. Two columns are named count.
      const result = await owner.query<unknown[]>({
        text: query.replaceAll('\\"', '"'),
        rowMode: "array",
      });
      return result.rows.find(([key]) => key === "ops")?.[1];
    };
    expect(await counted()).toBe("1");

    // With the alerts on failed messages off in the environment, nothing can be acknowledged there,
    // and nothing waits.
    await owner.query(
      `INSERT INTO api.alert_settings (environment_id, settings)
        SELECT id, '{"failed": false, "channels": []}' FROM api.environments WHERE key = 'ops'`,
    );
    expect(await waiting()).toBe(0);
    expect(await counted()).toBe("0");
    await owner.query("DELETE FROM api.alert_settings");

    // Past the days the in-app alerts look back, nobody can acknowledge it: it stops counting.
    await owner.query(
      "UPDATE api.messages SET received_at = now() - interval '9 days 1 minute' WHERE id <> $1 AND environment_id = (SELECT id FROM api.environments WHERE key = 'ops')",
      [taken],
    );
    expect(await waiting()).toBe(0);
  });

  it("gives the expiry of the token in force that expires first, among the lasting ones", async () => {
    const next = async () => (await new PgMessageFigures(api).read()).nextTokenExpiry;
    expect(await next()).toBeUndefined();
    const token = (id: string, created: string, expires: string, bootstrap = false) =>
      owner.query(
        `INSERT INTO api.tokens (id, name, role, secret_hash, created_at, expires_at, bootstrap)
          VALUES ($1, $1, 'operator', $2, now() + $3::interval, now() + $4::interval, $5)`,
        [id, "0".repeat(64), created, expires, bootstrap],
      );
    await token("long-gone", "-98 days", "-8 days");
    await token("for-a-week", "-1 day", "6 days");
    await token("bootstrap", "-40 days", "1 day", true);
    expect(await next()).toBeUndefined();
    await token("expired", "-91 days", "-1 day");
    const days = (date: Date | undefined) => ((date?.getTime() ?? 0) - Date.now()) / 86_400_000;
    // What used it stopped yesterday: told until someone revokes it, for a week.
    expect(days(await next())).toBeCloseTo(-1, 1);
    await owner.query("UPDATE api.tokens SET revoked_at = now() WHERE id = 'expired'");
    await token("connectors", "-355 days", "10 days");
    await token("probe", "-1 day", "89 days");
    expect(days(await next())).toBeCloseTo(10, 1);
    // Rotated: revoked from a moment to come, it still works, and needs nobody any more.
    await owner.query(
      "UPDATE api.tokens SET revoked_at = now() + interval '1 day' WHERE id = 'connectors'",
    );
    expect(days(await next())).toBeCloseTo(89, 1);
  });
});
