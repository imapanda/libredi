import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TEST_DATABASE_URL } from "@libredi/db/testing";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  restoreRelease,
  type StoredRelease,
} from "../../../../packages/compatibility/src/stored.ts";
import { folderArchive } from "./archive.ts";
import { readConfig } from "./config.ts";
import { type RunningWorker, startWorker } from "./start.ts";

/*
 * The flows that the last release stored still run, and give the files they gave
 * (docs/compatibility.md): its database and its archive, upgraded to this version, and for each
 * message that it delivered, the same file again under other references. The worker of this version
 * runs the mapping versions as they were stored, and hands the connectors a file that is, byte for
 * byte, the one the release made.
 */

interface Delivered {
  readonly id: string;
  readonly environment: string;
  readonly direction: string;
  readonly source: string;
  readonly output: string;
  readonly endpoint: string;
}

describe.skipIf(TEST_DATABASE_URL === "")("the flows that the last release stored", () => {
  let stored: StoredRelease;
  let owner: pg.Pool;
  let worker: RunningWorker | undefined;
  let delivered: Delivered[] = [];

  beforeAll(async () => {
    stored = await restoreRelease();
    owner = new pg.Pool({ connectionString: stored.database.url, max: 2 });
    // Roles belong to the server, not to the database of the test: one run may have left it.
    await owner.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'libredi_test_worker') THEN
        CREATE ROLE libredi_test_worker LOGIN PASSWORD 'test-only-password' IN ROLE libredi_worker;
      END IF;
    END $$`);
    const registries = join(stored.work, "registries");
    await mkdir(registries);
    for (const [i, registry] of corpusRegistries.entries()) {
      await writeFile(join(registries, `${i}.json`), JSON.stringify(registry));
    }
    // One message of each flow and environment, with the first file it gave.
    delivered = (
      await owner.query<Delivered>(
        `SELECT DISTINCT ON (m.environment_id, m.direction) m.id, e.key AS environment, m.direction,
            encode(m.file_sha256, 'hex') AS source, encode(f.sha256, 'hex') AS output,
            d.name AS endpoint
          FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
          JOIN api.outputs o ON o.message_id = m.id JOIN api.output_files f ON f.output_id = o.id
          JOIN api.flows w ON w.id = m.flow_id JOIN api.endpoints d ON d.id = w.destination_endpoint_id
          WHERE m.state IN ('delivered', 'acknowledged')
          ORDER BY m.environment_id, m.direction, m.id`,
      )
    ).rows;

    const url = new URL(stored.database.url);
    url.username = "libredi_test_worker";
    url.password = "test-only-password";
    worker = await startWorker(
      readConfig({
        LIBREDI_DATABASE_URL: url.toString(),
        LIBREDI_ARCHIVE_DIR: stored.archive,
        LIBREDI_REGISTRIES_DIR: registries,
        LIBREDI_ALERTS_FILE: join(stored.work, "alerts.json"),
      }),
      () => {},
    );
  }, 60_000);

  afterAll(async () => {
    worker?.stop();
    await worker?.closed();
    await owner?.end();
    await stored?.remove();
  });

  it("are an inbound one in test and in production, and an outbound one", () => {
    expect(delivered.map((one) => `${one.environment} ${one.direction}`)).toEqual([
      "test inbound",
      "test outbound",
      "production inbound",
    ]);
  });

  it("give the file they gave, byte for byte but for the references", async () => {
    const archive = await folderArchive(stored.archive);
    const text = async (sha256: string) =>
      Buffer.from(await archive.get(sha256)).toString("latin1");
    /** The same file of another day: another interchange, another despatch. */
    const again = (file: string) =>
      file.replaceAll(/IC000\d{3}/g, "IC000777").replaceAll("DES-0001", "DES-0777");
    /**
     * An interchange says when it was prepared, has the next number of its partner, and may say that
     * it is a test (UNB 0035), which no release had to.
     */
    const undated = (file: string) =>
      again(file)
        .replace(/^(UNB\+[^+]*\+[^+]*\+[^+]*\+)[^+]*/m, "$1<prepared>")
        .replace(/^(UNB\+.*?\+IC000777)\+*1?'/m, "$1'");

    for (const one of delivered) {
      const fileSha256 = await archive.put(Buffer.from(again(await text(one.source)), "latin1"));
      await owner.query(
        "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), 1) ON CONFLICT DO NOTHING",
        [fileSha256],
      );
      // As the api's intake records it: it finds the flow (services/api, stored-data.test.ts).
      const { rows } = await owner.query<{ id: string }>(
        `INSERT INTO api.messages (environment_id, direction, partner_id, endpoint_id, flow_id, file_name, file_sha256)
          SELECT environment_id, direction, partner_id, endpoint_id, flow_id, file_name, decode($2, 'hex')
          FROM api.messages WHERE id = $1 RETURNING id`,
        [one.id, fileSha256],
      );
      const id = rows[0]?.id as string;
      await owner.query("SELECT pgmq.send('messages', $1::jsonb)", [
        JSON.stringify({
          type: "message.parse",
          version: 1,
          messageId: id,
          environment: one.environment,
          enqueuedAt: new Date().toISOString(),
          payload: { fileSha256 },
        }),
      ]);

      const what = `${one.environment} ${one.direction}`;
      let job: { payload: Record<string, string> } | undefined;
      let message: { state: string; error: unknown } | undefined;
      for (let i = 0; i < 200 && job === undefined && message?.state !== "failed"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        job = (
          await owner.query(
            "SELECT message FROM pgmq.q_connectors_deliver WHERE message ->> 'messageId' = $1",
            [id],
          )
        ).rows[0]?.message;
        message = (await owner.query("SELECT state, error FROM api.messages WHERE id = $1", [id]))
          .rows[0];
      }
      expect(message?.error, what).toBeNull();
      expect(job?.payload["endpoint"], what).toBe(one.endpoint);
      const given = await text(job?.payload["archiveSha256"] as string);
      expect(undated(given), what).toBe(undated(await text(one.output)));
    }
  }, 60_000);
});
