import { getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import { FaultyLink } from "@libredi/db/testing/faults";
import { held, longRuns, seeded } from "@libredi/service-kit/testing/held";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from "vitest";
import { type ApiServer, createApiServer } from "../server.ts";

/*
 * The api for a long time on a PostgreSQL whose network cuts, freezes and refuses at random, with
 * clients that leave in the middle (docs/failure-modes.md): a caller is told to come back and never
 * that it is wrong, each file it was told is recorded is there once, and the process holds no more at
 * the end than after a while. A run is a few seconds; LIBREDI_LONG_RUN=20 makes it twenty times as
 * long (docs/development.md).
 */

const TOKEN = `libredi_0123456789abcde7_${"s".repeat(43)}`;
const CONNECTIONS = 4;
const CALLERS = 8;
/** A token may send 60 files a minute, those the api could not record included. */
const TOKENS = 60 * Math.min(longRuns, 4);
/** Requests of a round, and rounds before and after the first count. */
const REQUESTS = 200;
const WARM_UP = 2;
const ROUNDS = 4 * longRuns;
/** What a caller may be told while the database comes and goes. */
const EXPECTED = new Set([200, 201, 503]);

describe.skipIf(TEST_DATABASE_URL === "")("a long run of the api on PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let archive: string;
  let link: FaultyLink;
  let api: ApiServer;
  let base: string;
  let partner: string;
  const senders: string[] = [];

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    await owner.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'libredi_test_api_long') THEN
        CREATE ROLE libredi_test_api_long LOGIN PASSWORD 'test-only-password' IN ROLE libredi_api;
      END IF;
    END $$`);
    await owner.query(
      "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') ON CONFLICT DO NOTHING",
    );
    const direct = new URL(database.url);
    direct.username = "libredi_test_api_long";
    direct.password = "test-only-password";
    const through = await FaultyLink.to(direct.toString());
    link = through.link;
    archive = await mkdtemp(join(tmpdir(), "libredi-api-long-"));
    api = await createApiServer(
      {
        LIBREDI_DATABASE_URL: through.url,
        LIBREDI_ARCHIVE_DIR: archive,
        LIBREDI_ADMIN_TOKEN: TOKEN,
        LIBREDI_API_DATABASE_CONNECTIONS: String(CONNECTIONS),
        LIBREDI_API_REQUESTS_PER_MINUTE: "1000000",
        LIBREDI_API_REQUESTS_PER_MINUTE_PER_TOKEN: "1000000",
        LIBREDI_PARTNER_FILES_PER_MINUTE: "1000000",
      },
      false,
    );
    await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const created = await fetch(`${base}/environments/test/partners`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Sample Retail", identifiers: [] }),
    });
    expect(created.status).toBe(201);
    partner = String(((await created.json()) as { id: string | number }).id);
    for (let i = 0; i < TOKENS; i++) {
      const given = await fetch(`${base}/tokens`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ name: `erp-${i}`, role: "operator", environments: ["test"] }),
      });
      senders.push(((await given.json()) as { secret: string }).secret);
    }
    expect(senders[TOKENS - 1]).toMatch(/^libredi_/);
  }, 60_000);
  afterAll(async () => {
    await api?.close();
    await link?.close();
    await owner?.end();
    await database?.drop();
    if (archive) await rm(archive, { recursive: true, force: true });
  });

  it(
    "tells nobody anything wrong, records each file once, and holds no more at the end",
    async () => {
      const seed = Number(process.env["LIBREDI_SEED"] ?? Date.now() % 1e9);
      onTestFailed(() => void process.stderr.write(`LIBREDI_SEED=${seed}\n`));
      const random = seeded(seed);
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      /** Runs `work` while the network between the api and its database comes and goes. */
      const inBadWeather = async (work: () => Promise<void>) => {
        let over = false;
        const weather = async () => {
          while (!over) {
            const draw = random();
            if (draw < 0.2) link.cut();
            else if (draw < 0.35) link.freeze();
            else if (draw < 0.5) link.refuse();
            await pause(10 + random() * 60);
            link.heal();
            await pause(20 + random() * 150);
          }
        };
        const blowing = weather();
        try {
          await work();
        } finally {
          over = true;
          await blowing;
        }
      };

      const told: Record<string, number> = {};
      const wrong: string[] = [];
      /** One request: its status, or undefined when it got no answer or its client left. */
      const ask = async (path: string, init: RequestInit = {}): Promise<number | undefined> => {
        const leaves = random() < 0.1 ? AbortSignal.timeout(Math.ceil(random() * 30)) : undefined;
        try {
          const answer = await fetch(`${base}${path}`, {
            ...init,
            headers: { authorization: `Bearer ${TOKEN}`, ...init.headers },
            ...(leaves === undefined ? {} : { signal: leaves }),
          });
          const text = await answer.text();
          told[answer.status] = (told[answer.status] ?? 0) + 1;
          if (!EXPECTED.has(answer.status)) wrong.push(`${answer.status} ${path}: ${text}`);
          return answer.status;
        } catch {
          told["none"] = (told["none"] ?? 0) + 1;
          return undefined;
        }
      };
      let files = 0;
      /** A file, sent again with its key until the api says that it has it, as a client does. */
      const send = async () => {
        const n = ++files;
        for (;;) {
          const status = await ask(
            `/messages?environment=test&partnerId=${partner}&fileName=order-${n}.edi`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${senders[n % TOKENS]}`,
                "content-type": "application/edifact",
                "idempotency-key": `long-run-${n}`,
              },
              body: `UNB+UNOC:3+SENDER+RECEIVER+301015:0830+L${n}'UNZ+0+L${n}'`,
            },
          );
          // Recorded, or refused for good, which is told as wrong.
          if (status !== undefined && status !== 503) return;
          await pause(5 + random() * 40);
        }
      };
      const round = async () => {
        let left = REQUESTS;
        const caller = async () => {
          while (left-- > 0) {
            const draw = random();
            if (draw < 0.3) await send();
            else if (draw < 0.6) await ask("/messages?environment=test");
            else if (draw < 0.9) await ask(`/environments/test/partners`);
            else await ask("/readyz");
          }
        };
        await Promise.all(Array.from({ length: CALLERS }, caller));
      };
      const list = () =>
        fetch(`${base}/messages?environment=test`, {
          headers: { authorization: `Bearer ${TOKEN}` },
        }).then(async (answer) => {
          await answer.arrayBuffer();
          return answer.status;
        });
      /** What the process holds once the network is well, with every connection of its pool open. */
      const settled = async () => {
        for (let i = 0; i < 3; i++) {
          // The first ones may find the connections that the last cut broke.
          await Promise.all(Array.from({ length: 2 * CONNECTIONS }, list));
        }
        await pause(100);
        return held();
      };

      const warnings: string[] = [];
      const warned = (warning: Error) => warnings.push(`${warning.name}: ${warning.message}`);
      process.on("warning", warned);
      try {
        await inBadWeather(async () => {
          for (let i = 0; i < WARM_UP; i++) await round();
        });
        const before = await settled();
        await inBadWeather(async () => {
          for (let i = 0; i < ROUNDS; i++) await round();
        });
        const after = await settled();
        process.stdout.write(`${JSON.stringify({ seed, files, told, before, after })}\n`);

        expect(wrong).toEqual([]);
        expect(told["503"]).toBeGreaterThan(10);
        expect(await list()).toBe(200);
        const { rows } = await owner.query<{ n: string; names: string }>(
          "SELECT count(*) AS n, count(DISTINCT file_name) AS names FROM api.messages",
        );
        expect(rows).toEqual([{ n: String(files), names: String(files) }]);
        const open = await owner.query(
          "SELECT FROM pg_stat_activity WHERE usename = 'libredi_test_api_long'",
        );
        expect(open.rowCount).toBeLessThanOrEqual(CONNECTIONS);
        expect(warnings).toEqual([]);
        expect(getEventListeners(process, "warning").length).toBeLessThan(5);
        for (const [kind, n] of Object.entries(after.resources)) {
          expect(n, kind).toBeLessThanOrEqual((before.resources[kind] ?? 0) + 10);
        }
        expect(after.descriptors).toBeLessThanOrEqual(before.descriptors + 15);
        expect(after.heapMb).toBeLessThan(before.heapMb + 5 + 0.3 * longRuns);
      } finally {
        process.off("warning", warned);
      }
    },
    90_000 * longRuns,
  );
});
