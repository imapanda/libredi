import { TEST_DATABASE_URL } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigurationService } from "../configuration/service.ts";
import { PgConfigurationRepository } from "./configuration.ts";
import { type Answer, startTestApi, type TestApi } from "./testing.ts";
import { inTransaction } from "./transaction.ts";
import { PgUsageReader } from "./usage.ts";

/*
 * What a client sends and PostgreSQL would refuse is a client error, never a 500 (#580), and the
 * api answers what the contract says on a database as in memory (#582, #581): the api as server.ts
 * wires it, connected as libredi_api, called over HTTP. Skipped without LIBREDI_TEST_DATABASE_URL.
 */

/** U+0000, which PostgreSQL refuses in text and in jsonb. */
const NUL = "\u0000";
/** Half of a surrogate pair: jsonb refuses it, and UTF-8 has no form for it. */
const LONE = "\ud800";
const PAST_BIGINT = "99999999999999999999";

/** A small mapping (contracts/mapping): an order number, with one fixture. */
const MAPPING = {
  formatVersion: 1,
  name: "Order to ERP",
  version: 1,
  flow: {
    direction: "inbound",
    message: { syntax: "edifact", type: "ORDERS", version: "D.96A" },
    canonical: { documentType: "order", schemaVersion: 1 },
  },
  fields: { number: { expression: "documentNumber", confidence: "high" } },
  fixtures: [{ name: "one", input: { documentNumber: "PO-1" }, expected: { number: "PO-1" } }],
};

/** `value` inside `depth` objects. */
const nested = (depth: number, value: unknown = 1) =>
  JSON.parse(`${'{"a":'.repeat(depth)}${JSON.stringify(value)}${"}".repeat(depth)}`) as unknown;
/** The same as JSON text, past what JSON.stringify can write. */
const nestedJson = (depth: number) => `${'{"a":'.repeat(depth)}1${"}".repeat(depth)}`;

describe.skipIf(TEST_DATABASE_URL === "")("client input on PostgreSQL", () => {
  let api: TestApi;
  const ids = { partner: "", productionPartner: "", endpoint: "", mapping: "", flow: "" };
  const call: TestApi["call"] = (...request) => api.call(...request);
  const created = async (path: string, body: unknown): Promise<string> => {
    const answer = await call("POST", path, body);
    expect(answer.status, `${path}: ${JSON.stringify(answer.body)}`).toBe(201);
    return answer.body.id;
  };
  const file = (text: string) => new TextEncoder().encode(text);

  beforeAll(async () => {
    api = await startTestApi();
    ids.partner = await created("/environments/test/partners", { name: "Sample Retail" });
    ids.productionPartner = await created("/environments/production/partners", {
      name: "Sample Retail",
    });
    ids.endpoint = await created("/environments/test/endpoints", {
      name: "partner-drop",
      kind: "local-folder",
      partnerId: ids.partner,
    });
    ids.mapping = await created("/mappings", { name: "orders" });
    const version = await call("POST", `/mappings/${ids.mapping}/versions`, { document: MAPPING });
    expect(version.status).toBe(201);
    ids.flow = await created("/environments/test/flows", {
      partnerId: ids.partner,
      name: "Orders",
      direction: "inbound",
      messageType: "ORDERS",
      messageVersion: "D96A",
      mappings: [{ mappingId: ids.mapping, version: 1 }],
    });
  });
  afterAll(() => api?.close());
  beforeEach(() => {
    api.logged.length = 0;
  });

  /** Refused with one of `statuses`, as a problem, and nothing logged as a failure of the api. */
  const refused = (answer: Answer, what: string, ...statuses: number[]) => {
    expect(statuses, `${what}: ${JSON.stringify(answer.body).slice(0, 300)}`).toContain(
      answer.status,
    );
    expect(answer.body, what).toMatchObject({
      status: answer.status,
      title: expect.any(String),
      detail: expect.any(String),
    });
    expect(api.logged, what).toEqual([]);
  };

  describe("a partner that is not one of the environment (#580)", () => {
    it.each([
      ["of no partner", () => "999999"],
      ["of a partner of production", () => ids.productionPartner],
      ["past the numbers of the database", () => PAST_BIGINT],
      ["past the numbers of the database, in 19 digits", () => "9999999999999999999"],
      ["that is no number", () => "abc"],
      ["with a zero in front", () => `0${ids.partner}`],
    ])("refuses a file with the id %s", async (_what, id) => {
      const answer = await call(
        "POST",
        `/messages?environment=test&partnerId=${id()}`,
        file(`UNB+${id()}'`),
      );
      refused(answer, id(), 422);
    });
  });

  it("refuses a NUL or half a surrogate pair in text with 400, and says where", async () => {
    const t = "/environments/test";
    for (const bad of [NUL, LONE]) {
      const text = `a${bad}b`;
      const cases: [string, string, unknown, string, string?][] = [
        ["POST", `${t}/partners`, { name: text }, "/name"],
        ["PATCH", `${t}/partners/${ids.partner}`, { name: text }, "/name"],
        [
          "PATCH",
          `${t}/partners/${ids.partner}`,
          { identifiers: [{ scheme: "other", qualifier: "", value: text }] },
          "/identifiers/0/value",
        ],
        ["POST", `${t}/endpoints`, { name: text, kind: "local-folder" }, "/name"],
        [
          "PATCH",
          `${t}/endpoints/${ids.endpoint}`,
          { settings: { folders: [{ in: text }] } },
          "/settings/folders/0/in",
        ],
        [
          "PATCH",
          `${t}/endpoints/${ids.endpoint}`,
          { settings: { [text]: 1 } },
          `/settings/${text.replace(bad, "�")}`,
        ],
        ["POST", "/mappings", { name: text }, "/name"],
        [
          "POST",
          `/mappings/${ids.mapping}/versions`,
          { document: { ...MAPPING, name: text } },
          "/document/name",
        ],
        ["PATCH", `${t}/flows/${ids.flow}`, { settings: { note: text } }, "/settings/note"],
        ["POST", "/tokens", { name: text, role: "viewer" }, "/name"],
      ];
      for (const [method, path, body, at] of cases) {
        const answer = await call(method, path, body);
        refused(answer, `${method} ${path} ${at}`, 400);
        expect(answer.body.errors, `${method} ${path}`).toEqual([
          { location: "body", path: at, message: expect.stringMatching(/U\+0000|Unicode/) },
        ]);
      }
    }
  });

  it("refuses a NUL in the query and the path with a client error", async () => {
    const queries: [string, string, unknown?][] = [
      ["GET", "/messages?environment=test&q=a%00b"],
      ["GET", "/messages?environment=test&partnerId=a%00b"],
      ["GET", "/audit?tokenId=a%00b"],
      ["GET", "/audit?cursor=a%00b"],
      ["GET", "/environments/test/specifications?partnerId=a%00b"],
      [
        "POST",
        `/messages?environment=test&partnerId=${ids.partner}&fileName=a%00b.edi`,
        file("UNB+NUL'"),
      ],
      ["GET", "/mappings/a%00b/versions"],
      ["GET", "/messages/a%00b"],
      ["DELETE", "/tokens/a%00b"],
      ["POST", "/tokens/a%00b/rotation", {}],
      ["PATCH", "/environments/test/partners/a%00b", { active: true }],
    ];
    for (const [method, path, body] of queries) {
      refused(await call(method, path, body), `${method} ${path}`, 400, 404);
    }
  });

  it("answers 404 for an id past the numbers of the database, and 400 for a version", async () => {
    const t = "/environments/test";
    const missing: [string, string, unknown?][] = [
      ["PATCH", `${t}/partners/${PAST_BIGINT}`, { active: true }],
      ["PATCH", `${t}/endpoints/${PAST_BIGINT}`, { enabled: true }],
      ["PATCH", `${t}/flows/${PAST_BIGINT}`, { enabled: true }],
      ["POST", `${t}/endpoints/${PAST_BIGINT}/test`],
      ["GET", `${t}/endpoints/${PAST_BIGINT}/secrets`],
      ["GET", `/mappings/${PAST_BIGINT}/versions`],
      ["GET", `/mappings/${PAST_BIGINT}/versions/1`],
      ["POST", `/mappings/${PAST_BIGINT}/versions`, { document: MAPPING }],
      ["POST", `${t}/flows/${PAST_BIGINT}/promotion/check`],
    ];
    for (const [method, path, body] of missing) {
      refused(await call(method, path, body), `${method} ${path}`, 404);
    }
    // A version number of a body has no pattern: one the database cannot hold is no version.
    for (const version of [2 ** 31, Number.MAX_SAFE_INTEGER]) {
      refused(
        await call("PATCH", `${t}/flows/${ids.flow}`, {
          mappings: [{ mappingId: ids.mapping, version }],
        }),
        `version ${version}`,
        400,
      );
    }
  });

  it("refuses JSON nested past what the api reads with 400, whatever the field", async () => {
    const t = "/environments/test";
    const deep = nestedJson(20_000);
    const cases: [string, string, string, Record<string, string>?][] = [
      ["PATCH", `${t}/endpoints/${ids.endpoint}`, `{"settings":${deep}}`],
      ["PATCH", `${t}/flows/${ids.flow}`, `{"settings":${deep}}`],
      ["POST", `${t}/mappings/${ids.mapping}/versions/1/run`, `{"input":${deep}}`],
      [
        "POST",
        `${t}/mappings/${ids.mapping}/versions/1/run`,
        `{"input":${deep}}`,
        { "idempotency-key": "deep" },
      ],
      ["POST", `/mappings/${ids.mapping}/versions`, `{"document":${deep}}`],
      ["POST", `${t}/partners`, deep],
    ];
    for (const [method, path, body, headers] of cases) {
      refused(await call(method, path, body, headers), `${method} ${path}`, 400);
    }
    // What a document really nests is taken.
    const run = await call("POST", `${t}/mappings/${ids.mapping}/versions/1/run`, {
      input: { documentNumber: "PO-9", deep: nested(60) },
    });
    expect(run.body, JSON.stringify(run.body)).toMatchObject({
      ok: true,
      output: { number: "PO-9" },
    });
  });

  it("answers two changes made at the same moment as if one came after the other", async () => {
    const t = "/environments/test";
    const twice = (method: string, path: string, body: unknown, times = 6) =>
      Promise.all(Array.from({ length: times }, () => call(method, path, body)));
    for (let round = 0; round < 5; round++) {
      const flow = {
        partnerId: ids.partner,
        name: `Race ${round}`,
        direction: "outbound",
        messageType: "INVOIC",
        messageVersion: `R${round}`,
        mappings: [],
      };
      for (const [path, body] of [
        ["/mappings", { name: `race ${round}` }],
        [`${t}/partners`, { name: `race ${round}` }],
        [`${t}/endpoints`, { name: `race ${round}`, kind: "local-folder" }],
        [`${t}/flows`, flow],
      ] as const) {
        const answers = await twice("POST", path, body);
        // One is made; the others are refused, as the second of two would be.
        expect(answers.map((answer) => answer.status).sort(), path).toEqual([
          201, 409, 409, 409, 409, 409,
        ]);
        for (const { status, body: problem } of answers) {
          if (status === 409) expect(problem.detail).toMatch(/already (named|handles)/);
        }
      }
    }
    // Versions are numbered one after the other, however many at once: none is lost, none refused.
    const mapping = await created("/mappings", { name: "race of versions" });
    const versions = await twice(
      "POST",
      `/mappings/${mapping}/versions`,
      { document: MAPPING },
      20,
    );
    expect(versions.map((answer) => answer.body.version).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
    expect(api.logged).toEqual([]);
  }, 30_000);

  it("says to try again when production's partners are taken for too long (#655)", async () => {
    const holder = await api.owner.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT pg_advisory_xact_lock(hashtext('api.partners'), id) FROM api.environments WHERE key = 'production'",
      );
      // As many as the connections of the api: none is kept once its wait is over.
      const answers = await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          call("POST", "/environments/production/partners", { name: `waits ${index}` }),
        ),
      );
      for (const answer of answers) {
        refused(answer, "a partner that waits", 503);
        expect(answer.headers.get("retry-after")).toBe("5");
        expect(answer.body.detail).toMatch(/partners of production are being changed/);
      }
      await holder.query("ROLLBACK");
    } finally {
      holder.release();
    }
    await created("/environments/production/partners", { name: "waits no more" });
  }, 20_000);

  it("keeps the error of a lost connection, and drops the connection", async () => {
    const pool = new pg.Pool({ connectionString: api.database.url, max: 1 });
    pool.on("error", () => {});
    pool.on("connect", (client) => void client.on("error", () => {}));
    try {
      const failed = await inTransaction(pool, async (client) => {
        const [row] = (await client.query("SELECT pg_backend_pid() AS pid")).rows;
        await Promise.all([
          client.query("SELECT pg_sleep(5)"),
          api.owner.query("SELECT pg_terminate_backend($1)", [row.pid]),
        ]);
      }).catch((error: unknown) => error);
      // What ended the work (admin_shutdown), not the ROLLBACK that could not run after it.
      expect(failed).toMatchObject({ code: "57P01" });
      // The only connection of the pool is a new one.
      expect(
        await inTransaction(pool, async (client) => (await client.query("SELECT 1 AS n")).rows),
      ).toEqual([{ n: 1 }]);
    } finally {
      await pool.end();
    }
  });

  it("takes a time with its offset, and finds the same messages as in UTC (#582)", async () => {
    const received = await call(
      "POST",
      `/messages?environment=test&partnerId=${ids.partner}`,
      file("UNB+OFFSET'"),
    );
    expect(received.status).toBe(201);
    const at = new Date(received.body.receivedAt).getTime();
    /** The moment `at`, as a clock two and a half hours ahead writes it. */
    const ahead = (ms: number) =>
      encodeURIComponent(new Date(ms + 150 * 60_000).toISOString().replace("Z", "+02:30"));
    const found = async (from: string, to: string) => {
      const answer = await call(
        "GET",
        `/messages?environment=test&receivedFrom=${from}&receivedTo=${to}`,
      );
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      return answer.body.items.map((item: { id: string }) => item.id);
    };
    expect(await found(ahead(at), ahead(at + 1))).toEqual([received.body.id]);
    expect(await found(ahead(at + 1), ahead(at + 60_000))).toEqual([]);
    for (const wrong of ["2026-12-12T10:00:00", "2026-12-12", "2026-02-31T10:00:00Z", "now"]) {
      refused(
        await call("GET", `/messages?environment=test&receivedFrom=${wrong}`),
        `receivedFrom ${wrong}`,
        400,
      );
    }
  });

  it("counts in GET /usage what the database holds, per day, environment and direction (#582)", async () => {
    // Before 2000, so that the other tests of this file count for nothing here.
    await api.owner.query(
      `INSERT INTO api.archive_objects (sha256, size) SELECT decode(repeat(x, 32), 'hex'), 1000
        FROM unnest(ARRAY['a1', 'a2', 'a3', 'a4']) x`,
    );
    const message = async (
      environment: string,
      sha: string,
      receivedAt: string,
      extra: { state?: string; duplicateOf?: string; replayOf?: string; direction?: string } = {},
    ) =>
      (
        await api.owner.query(
          `INSERT INTO api.messages (environment_id, direction, file_sha256, received_at, state, duplicate_of, replay_of, error)
            SELECT id, $2, decode(repeat($3, 32), 'hex'), $4, $5::text, $6, $7,
              CASE WHEN $5::text = 'failed' THEN '{"code":"UNKNOWN","message":"fictitious"}'::jsonb END
              FROM api.environments WHERE key = $1
            RETURNING id`,
          [
            environment,
            extra.direction ?? "inbound",
            sha,
            receivedAt,
            extra.state ?? "received",
            extra.duplicateOf ?? null,
            extra.replayOf ?? null,
          ],
        )
      ).rows[0].id as string;
    // One flow each way, so that the messages have what the database asks of them.
    let original = "";
    await api.owner.query("ALTER TABLE api.messages DISABLE TRIGGER USER");
    // The one that says what a replay is (0041): a constraint asks for it.
    await api.owner.query("ALTER TABLE api.messages ENABLE TRIGGER mark_replay");
    try {
      const first = await message("test", "a1", "1999-06-01T00:00:00Z", { state: "delivered" });
      await message("test", "a1", "1999-06-01T23:59:59.999Z", {
        state: "duplicate",
        duplicateOf: first,
      });
      // 1 June in Paris, 31 May in UTC: the days are UTC's.
      const failed = await message("test", "a2", "1999-06-01T01:00:00+02:00", { state: "failed" });
      original = failed;
      await message("test", "a2", "1999-06-02T08:00:00Z", {
        state: "acknowledged",
        replayOf: failed,
      });
      await message("production", "a3", "1999-06-02T00:00:00Z", { direction: "outbound" });
      await message("production", "a4", "1999-06-03T00:00:00Z");
    } finally {
      await api.owner.query("ALTER TABLE api.messages ENABLE TRIGGER USER");
    }
    const report = await call("GET", "/usage?from=1999-05-31&to=1999-06-02");
    expect(report.status).toBe(200);
    const row = (day: string, environment: string, direction: string, counted: object) => ({
      day,
      environment,
      direction,
      received: 0,
      duplicates: 0,
      delivered: 0,
      failed: 0,
      archivedBytes: 0,
      translationMs: 0,
      translations: 0,
      ...counted,
    });
    expect(report.body.rows).toEqual([
      row("1999-05-31", "test", "inbound", { received: 1, archivedBytes: 1000, failed: 1 }),
      row("1999-06-01", "test", "inbound", {
        received: 1,
        archivedBytes: 1000,
        delivered: 1,
        duplicates: 1,
      }),
      row("1999-06-02", "production", "outbound", { received: 1, archivedBytes: 1000 }),
      // A replay is no file received; where it has got to counts.
      row("1999-06-02", "test", "inbound", { delivered: 1 }),
    ]);
    expect(report.body.totals).toMatchObject({ received: 3, duplicates: 1, archivedBytes: 3000 });
    // Retention removes the message that was replayed: its replay is still no file received (0041).
    await api.owner.query("DELETE FROM api.messages WHERE id = $1", [original]);
    const later = await call("GET", "/usage?from=1999-06-02&to=1999-06-02");
    expect(later.body.rows).toEqual(report.body.rows.slice(2));

    // A file received now is counted now, and a token of test sees test only.
    await call("POST", `/messages?environment=test&partnerId=${ids.partner}`, file("UNB+USAGE'"));
    const today = await call("GET", "/usage");
    expect(today.body.totals.received).toBeGreaterThan(0);
    const testAdmin = await call("POST", "/tokens", { name: "test only", role: "admin" });
    const testOnly = await call("GET", "/usage?from=1999-05-31&to=1999-06-02", undefined, {
      authorization: `Bearer ${testAdmin.body.secret}`,
    });
    expect(new Set(testOnly.body.rows.map((r: { environment: string }) => r.environment))).toEqual(
      new Set(["test"]),
    );
  });

  it("reads one report of usage for several that ask the same at once", async () => {
    let queries = 0;
    const pool = {
      query: async () => {
        queries += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { rows: [] };
      },
    } as unknown as pg.Pool;
    const usage = new PgUsageReader(pool);
    await Promise.all([
      usage.report("2026-12-01", "2026-12-31", ["test", "production"]),
      usage.report("2026-12-01", "2026-12-31", ["production", "test"]),
    ]);
    expect(queries).toBe(1);
    // Past a few at once, the connections are the intake's.
    const first = usage.report("2026-11-01", "2026-11-30", ["test"]);
    const second = usage.report("2026-10-01", "2026-10-31", ["test"]);
    await expect(usage.report("2026-09-01", "2026-09-30", ["test"])).rejects.toMatchObject({
      statusCode: 503,
      expose: true,
      retryAfterSeconds: 5,
    });
    await Promise.all([first, second]);
    expect(queries).toBe(3);
    // Another period, other environments, or the same once answered: read.
    await usage.report("2026-12-01", "2026-12-30", ["test", "production"]);
    await usage.report("2026-12-01", "2026-12-31", ["test"]);
    await usage.report("2026-12-01", "2026-12-31", ["test", "production"]);
    expect(queries).toBe(6);
  });

  it("answers a period of usage at the ends of the calendar, and refuses a day it has not (#582)", async () => {
    for (const period of ["from=0001-01-01&to=0001-01-02", "from=9999-12-30&to=9999-12-31"]) {
      const answer = await call("GET", `/usage?${period}`);
      expect(answer.status, `${period}: ${JSON.stringify(answer.body)}`).toBe(200);
    }
    for (const period of [
      "from=2026-02-01&to=2026-02-31",
      "from=2026-13-01",
      "to=0000-01-01",
      "from=2026-02-29&to=2026-03-01",
    ]) {
      refused(await call("GET", `/usage?${period}`), period, 400);
    }
  });

  it("shows the latest version of the mappings without reading one document (#581)", async () => {
    const large = { ...MAPPING, name: "Large" };
    large.fixtures = Array.from({ length: 50 }, (_, index) => ({
      name: `fixture ${index}`,
      input: { documentNumber: "x".repeat(4_000) },
      expected: { number: "x".repeat(4_000) },
    }));
    const id = await created("/mappings", { name: "large" });
    for (let version = 1; version <= 3; version++) {
      expect((await call("POST", `/mappings/${id}/versions`, { document: large })).status).toBe(
        201,
      );
    }
    // What the database gives the repository for each call, in bytes of JSON.
    let bytes = 0;
    let queries = 0;
    const pool = new pg.Pool({ connectionString: api.database.url, max: 1 });
    const counting = {
      query: async (sql: string, values: unknown[]) => {
        const result = await pool.query(sql, values);
        queries += 1;
        bytes += JSON.stringify(result.rows).length;
        return result;
      },
    } as unknown as pg.Pool;
    try {
      const service = new ConfigurationService({
        repository: new PgConfigurationRepository(counting),
      });
      const mappings = await service.listMappings();
      expect(mappings.find((mapping) => mapping.id === id)?.latestVersion).toBe(3);
      expect(queries).toBe(1);
      await service.listVersions(id, { limit: 50 });
      await service.versionInfo(id, 3);
      expect(bytes).toBeLessThan(5_000);
    } finally {
      await pool.end();
    }
    const page = await call("GET", `/mappings/${id}/versions?limit=2`);
    expect(page.body).toMatchObject({
      items: [{ version: 3 }, { version: 2 }],
      nextCursor: "2",
    });
    expect(page.body.items[0]).not.toHaveProperty("document");
    const last = await call(
      "GET",
      `/mappings/${id}/versions?limit=2&cursor=${page.body.nextCursor}`,
    );
    expect(last.body).toMatchObject({ items: [{ version: 1 }], nextCursor: null });
    for (const query of ["limit=0", "limit=101", "cursor=0", "cursor=x", "cursor=9999999999"]) {
      refused(await call("GET", `/mappings/${id}/versions?${query}`), query, 400);
    }
  });
});
