import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuditQuery } from "../audit/log.ts";
import type { MessageFilter } from "../messages/repository.ts";
import { PgAuditLog } from "./audit.ts";
import { PgMessageRepository } from "./postgres.ts";

/*
 * What the lists of the api read on tables of some size: a page must cost a few pages of the
 * tables, whatever it looks for, and however rare that is. 30,000 messages and as many entries are
 * enough to tell an index from a table read whole (docs/performance.md has the measures on 2
 * million). The counts are PostgreSQL's own (EXPLAIN ANALYZE), not times, which vary.
 *
 * Skipped without LIBREDI_TEST_DATABASE_URL.
 */

const MESSAGES = 30_000;

/** The pages of 8 KB that each statement of `work` read, and the tables it read whole. */
async function readBy(
  url: string,
  work: (pool: pg.Pool) => Promise<unknown>,
): Promise<{ pages: number; whole: string[] }> {
  const pool = new pg.Pool({ connectionString: url, max: 1, options: "-c role=libredi_api" });
  const statements: { text: string; values: unknown[] }[] = [];
  const query = pool.query.bind(pool) as (text: string, values?: unknown[]) => Promise<unknown>;
  pool.query = ((text: string, values: unknown[] = []) => {
    statements.push({ text, values });
    return query(text, values);
  }) as typeof pool.query;
  try {
    await work(pool);
    let pages = 0;
    const whole: string[] = [];
    const walk = (node: Record<string, unknown>) => {
      const name = node["Relation Name"];
      if (node["Node Type"] === "Seq Scan" && (name === "messages" || name === "audit_log")) {
        whole.push(name);
      }
      for (const child of (node["Plans"] as Record<string, unknown>[] | undefined) ?? []) {
        walk(child);
      }
    };
    for (const { text, values } of statements) {
      const { rows } = (await query(
        `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${text}`,
        values,
      )) as { rows: { "QUERY PLAN": [{ Plan: Record<string, unknown> }] }[] };
      const plan = rows[0]?.["QUERY PLAN"][0].Plan as Record<string, unknown>;
      pages += Number(plan["Shared Hit Blocks"]) + Number(plan["Shared Read Blocks"]);
      walk(plan);
    }
    return { pages, whole };
  } finally {
    await pool.end();
  }
}

describe.skipIf(TEST_DATABASE_URL === "")("the lists, on tables of some size", () => {
  let database: TestDatabase;
  /** The id of the partner named, in production. */
  const partners = new Map<string, string>();
  /** Message n was received n minutes after this moment. */
  const started = Date.parse("2030-10-15T00:00:00Z");

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    const owner = new pg.Client(database.url);
    await owner.connect();
    try {
      await owner.query(
        "INSERT INTO api.environments (key, name) VALUES ('test', 'Test'), ('production', 'Production')",
      );
      const { rows } = await owner.query<{ id: string; name: string }>(
        `INSERT INTO api.partners (environment_id, name)
          SELECT id, partner FROM api.environments, unnest(ARRAY['Busy', 'Quiet', 'Silent']) AS partner
          WHERE key = 'production' RETURNING id::text AS id, name`,
      );
      for (const row of rows) partners.set(row.name, row.id);
      // Triggers off: they refuse a message that is not new.
      await owner.query("SET session_replication_role = replica");
      // All of one partner in production but for the first ten, of another; two that are stuck.
      await owner.query(
        `INSERT INTO api.messages (environment_id, direction, partner_id, file_name, state, received_at)
          SELECT e.id, 'inbound', CASE WHEN n <= 10 THEN $2::bigint ELSE $1::bigint END,
            'order-' || n || '.edi',
            CASE WHEN n IN (7, 15000) THEN 'mapped' ELSE 'delivered' END,
            $4::timestamptz + make_interval(mins => n)
          FROM api.environments e, generate_series(1, $3) AS n WHERE e.key = 'production'`,
        [partners.get("Busy"), partners.get("Quiet"), MESSAGES, new Date(started)],
      );
      await owner.query(
        `INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id, details)
          SELECT e.id, 'token', CASE n WHEN 5 THEN 'rare' ELSE 'connectors' END,
            CASE n WHEN 9 THEN 'partner.update' ELSE 'message.receive' END, 'message', n::text,
            jsonb_build_object('recordedBy', 'api', 'environment', e.key, 'tokenName', 'Token',
              'role', 'operator', 'via', CASE n WHEN 11 THEN 'console' ELSE 'api' END,
              'outcome', 'success', 'details', '{}'::jsonb)
          FROM api.environments e, generate_series(1, $1) AS n WHERE e.key = 'production'`,
        [MESSAGES],
      );
      // What the trigger would have written.
      await owner.query(
        "INSERT INTO api.messages_in_progress SELECT id FROM api.messages WHERE state = 'mapped'",
      );
      await owner.query("RESET session_replication_role");
      await owner.query("VACUUM (ANALYZE) api.messages, api.messages_in_progress, api.audit_log");
    } finally {
      await owner.end();
    }
  }, 60_000);
  afterAll(async () => database?.drop());

  const list = async (filter: Partial<MessageFilter>) => {
    let found: readonly { readonly fileName: string | null }[] = [];
    const read = await readBy(database.url, async (pool) => {
      found = await new PgMessageRepository(pool).list({
        environment: "production",
        limit: 51,
        ...filter,
      });
    });
    return { ...read, files: found.map((message) => message.fileName) };
  };

  it("lists the newest messages, and an environment with none, from the index", async () => {
    const newest = await list({});
    expect(newest.files).toHaveLength(51);
    expect(newest.files[0]).toBe(`order-${MESSAGES}.edi`);
    expect(newest.pages).toBeLessThan(400);
    expect(await list({ environment: "test" })).toMatchObject({ files: [], whole: [] });
    expect((await list({ environment: "test" })).pages).toBeLessThan(20);
  });

  it("lists a partner with few messages, or none, from the index of the partners", async () => {
    const quiet = await list({ partnerId: partners.get("Quiet") });
    expect(quiet.files).toEqual(Array.from({ length: 10 }, (_, i) => `order-${10 - i}.edi`));
    expect(quiet.pages).toBeLessThan(80);
    const silent = await list({ partnerId: partners.get("Silent") });
    expect(silent).toMatchObject({ files: [], whole: [] });
    expect(silent.pages).toBeLessThan(20);
    // Not an id: no partner has it, as before.
    expect(await list({ partnerId: "x" })).toMatchObject({ files: [], pages: 0 });
  });

  it("finds the messages in a state that few are in, or none, without reading the others", async () => {
    const mapped = await list({ state: "mapped" });
    expect(mapped.files).toEqual(["order-15000.edi", "order-7.edi"]);
    expect(mapped.whole).toEqual([]);
    expect(mapped.pages).toBeLessThan(200);
    for (const state of ["received", "failed", "duplicate"] as const) {
      const none = await list({ state });
      expect(none, state).toMatchObject({ files: [], whole: [] });
      expect(none.pages, state).toBeLessThan(20);
    }
  });

  it("finds a part of a file name, or that none has it, without reading the others", async () => {
    const one = await list({ text: "ER-12345." });
    expect(one).toMatchObject({ files: ["order-12345.edi"], whole: [] });
    expect(one.pages).toBeLessThan(300);
    const none = await list({ text: "no such file" });
    expect(none).toMatchObject({ files: [], whole: [] });
    expect(none.pages).toBeLessThan(100);
  });

  it("lists a day long past without reading the days since", async () => {
    const day = 24 * 60;
    const at = (n: number) => new Date(started + n * 60_000);
    const past = await list({ receivedFrom: at(day), receivedTo: at(2 * day) });
    expect(past.files).toHaveLength(51);
    expect(past.files[0]).toBe(`order-${2 * day - 1}.edi`);
    expect(past.whole).toEqual([]);
    expect(past.pages).toBeLessThan(400);
  });

  it.each<[string, Partial<AuditQuery>, number]>([
    ["an action nobody did lately", { action: "partner.update" }, 1],
    ["an action nobody ever did", { action: "token.revoke" }, 0],
    ["a token that did little", { tokenId: "rare" }, 1],
    ["a token that did nothing", { tokenId: "none" }, 0],
    ["a channel that is little used", { via: "console" }, 1],
    ["a channel nobody uses", { via: "mcp" }, 0],
    ["an environment without entries", { environment: "test" }, 0],
    ["a reader of an environment without entries", { visibleEnvironments: ["test"] }, 0],
  ])("finds in the audit log %s, without reading it whole", async (_, query, entries) => {
    let found = -1;
    const read = await readBy(database.url, async (pool) => {
      found = (await new PgAuditLog(pool).list({ limit: 50, ...query })).items.length;
    });
    expect(found).toBe(entries);
    expect(read.whole).toEqual([]);
    expect(read.pages).toBeLessThan(200);
  });
});
