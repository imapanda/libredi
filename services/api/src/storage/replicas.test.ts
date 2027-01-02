import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, createApiClient } from "@libredi/api-client";
import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import { type RunningService, startService } from "@libredi/service-kit";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiServer, createApiServer, SERVICE } from "../server.ts";

/*
 * Two replicas of the api on one PostgreSQL and one archive, as `docker compose up --scale api=2`
 * runs them: what one records, the other knows at the next request, and what a partner may send is
 * counted once for both. What stays per replica (docs/scaling.md) is pinned here too.
 */

const ADMIN_TOKEN = `libredi_0123456789abcde1_${"s".repeat(43)}`;
const REQUESTS_PER_TOKEN = 300;

interface Replica {
  readonly api: ApiServer;
  readonly running: RunningService;
  readonly baseUrl: string;
}

describe.skipIf(TEST_DATABASE_URL === "")("replicas of the api on one PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let archive: string;
  let databaseUrl: string;
  let a: Replica;
  let b: Replica;
  const replicas: Replica[] = [];

  const start = async (token = ADMIN_TOKEN): Promise<Replica> => {
    const api = await createApiServer(
      {
        LIBREDI_DATABASE_URL: databaseUrl,
        LIBREDI_ARCHIVE_DIR: archive,
        LIBREDI_ADMIN_TOKEN: token,
        LIBREDI_API_DATABASE_CONNECTIONS: "4",
        LIBREDI_API_REQUESTS_PER_MINUTE_PER_TOKEN: String(REQUESTS_PER_TOKEN),
        LIBREDI_PARTNER_FILES_PER_MINUTE: "5",
      },
      false,
    );
    const running = await startService({
      service: SERVICE,
      createServer: () => api.server,
      onClose: () => api.close(),
      port: 0,
      host: "127.0.0.1",
    });
    const replica = { api, running, baseUrl: `http://127.0.0.1:${running.port}` };
    replicas.push(replica);
    return replica;
  };
  const client = (replica: Replica, token = ADMIN_TOKEN) =>
    createApiClient({ baseUrl: replica.baseUrl, token });
  const statusOf = async (work: Promise<unknown>) =>
    work.then(
      () => 200,
      (error: unknown) => (error instanceof ApiError ? error.status : error),
    );
  const upload = (replica: Replica, partnerId: string, body: string, key?: string) =>
    fetch(
      `${replica.baseUrl}/messages?environment=test&partnerId=${partnerId}&fileName=order.edi`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${ADMIN_TOKEN}`,
          "content-type": "application/edifact",
          ...(key === undefined ? {} : { "idempotency-key": key }),
        },
        body,
      },
    );
  const partner = async (name: string) =>
    String(
      (
        await client(a).createPartner({
          params: { environment: "test" },
          body: { name, identifiers: [] },
        })
      ).id,
    );

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    await owner.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'libredi_test_api_replica') THEN
        CREATE ROLE libredi_test_api_replica LOGIN PASSWORD 'test-only-password' IN ROLE libredi_api;
      END IF;
    END $$`);
    await owner.query(
      "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') ON CONFLICT DO NOTHING",
    );
    const url = new URL(database.url);
    url.username = "libredi_test_api_replica";
    url.password = "test-only-password";
    databaseUrl = url.toString();
    archive = await mkdtemp(join(tmpdir(), "libredi-api-replicas-"));
    // Started together, as Compose starts them on a new installation.
    [a, b] = await Promise.all([start(), start()]);
  }, 60_000);
  afterAll(async () => {
    await Promise.all(replicas.map((replica) => replica.running.close()));
    await owner?.end();
    await database?.drop();
    if (archive) await rm(archive, { recursive: true, force: true });
  });

  it("start together with a bootstrap token the database does not know yet", async () => {
    for (let n = 2; n < 6; n++) {
      const token = `libredi_0123456789abcde${n}_${"s".repeat(43)}`;
      const started = await Promise.all([start(token), start(token), start(token)]);
      for (const replica of started) {
        expect((await client(replica, token).getCurrentToken()).role).toBe("admin");
        await replica.running.close();
      }
    }
  }, 60_000);

  it("refuse a token at the next request after another replica revoked it", async () => {
    const { token, secret } = await client(a).createToken({
      body: { name: "erp", role: "viewer" },
    });
    expect((await client(b, secret).getCurrentToken()).id).toBe(token.id);
    await client(a).revokeToken({ params: { id: token.id } });
    expect(await statusOf(client(b, secret).getCurrentToken())).toBe(401);
  });

  it("show a partner that another replica registered at the next request", async () => {
    const created = await client(a).createPartner({
      params: { environment: "test" },
      body: { name: "Sample Wholesale", identifiers: [] },
    });
    const listed = await client(b).listPartners({ params: { environment: "test" } });
    expect(JSON.stringify(listed)).toContain(String(created.id));
  });

  it("record a file once when its sender tries again on another replica", async () => {
    const sender = await partner("Retrying Retail");
    const answers = await Promise.all(
      [a, b, a, b].map((replica) => upload(replica, sender, "UNB+RETRIED'", "retry-1")),
    );
    const messages = await Promise.all(answers.map((answer) => answer.json()));
    expect(new Set(messages.map((message) => (message as { id: string }).id)).size).toBe(1);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 200, 200, 201]);
  });

  it("find the original of a file that another replica received at the same moment", async () => {
    const sender = await partner("Repeating Retail");
    const answers = await Promise.all(
      [a, b].map((replica, n) => upload(replica, sender, "UNB+REPEATED'", `repeat-${n}`)),
    );
    const messages = (await Promise.all(answers.map((answer) => answer.json()))) as {
      state: string;
    }[];
    expect(messages.map((message) => message.state).sort()).toEqual(["duplicate", "received"]);
  });

  it("count what a partner sends once for all of them", async () => {
    const sender = await partner("Busy Retail");
    const answers = await Promise.all(
      Array.from({ length: 8 }, async (_, n) => {
        // Four at a time per token and replica: the others wait their turn, as a client does.
        for (;;) {
          const answer = await upload(n % 2 === 0 ? a : b, sender, `UNB+BUSY${n}'`);
          if (answer.status !== 503) return answer.status;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }),
    );
    expect(answers.filter((status) => status === 201)).toHaveLength(5);
    expect(answers.filter((status) => status === 429)).toHaveLength(3);
  }, 30_000);

  it("count the requests of a token each for itself: N replicas let N times the limit pass", async () => {
    const { secret } = await client(a).createToken({
      body: { name: "busy", role: "viewer" },
    });
    const spend = async (replica: Replica) => {
      const statuses = await Promise.all(
        Array.from({ length: REQUESTS_PER_TOKEN + 1 }, () =>
          statusOf(client(replica, secret).getCurrentToken()),
        ),
      );
      return statuses.filter((status) => status === 200).length;
    };
    expect(await spend(a)).toBe(REQUESTS_PER_TOKEN);
    // The other replica has counted nothing of it (docs/scaling.md, "What each replica keeps").
    expect(await spend(b)).toBe(REQUESTS_PER_TOKEN);
  }, 30_000);
});
