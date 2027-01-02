import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgTokens } from "./postgres.ts";

/*
 * Two admins revoke each other at the same moment, through two replicas (#786). One must stay: an
 * installation without an admin token cannot be administered any more. A third connection holds
 * the tokens until both revocations wait, so that they are inside at the same time for certain.
 */

describe.skipIf(TEST_DATABASE_URL === "")("two revocations of the last two admin tokens", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 3 });
  }, 60_000);
  afterAll(async () => {
    await owner?.end();
    await database?.drop();
  });

  it("lets one pass and refuses the other, which would leave none", async () => {
    const replicas = ["replica-a", "replica-b"].map(
      (name) =>
        new pg.Pool({
          connectionString: database.url,
          max: 1,
          application_name: name,
          options: "-c role=libredi_api",
        }),
    );
    const holder = await owner.connect();
    try {
      const [first, second] = replicas.map((pool) => new PgTokens(pool)) as [PgTokens, PgTokens];
      for (const id of ["admin-a", "admin-b"]) {
        await first.insert({
          id,
          name: id,
          role: "admin",
          environments: ["test"],
          secretHash: "2".repeat(64),
          createdAt: new Date("2026-01-01T00:00:00Z"),
          expiresAt: null,
          revokedAt: null,
          assistant: false,
          bootstrap: false,
        });
      }
      await holder.query("BEGIN");
      await holder.query("SELECT FROM api.tokens FOR UPDATE");
      const keepOne = (
        target: { id: string },
        admins: readonly { id: string; revokedAt: Date | null }[],
      ) => {
        if (!admins.some((admin) => admin.id !== target.id && admin.revokedAt === null))
          throw new Error("the last admin token cannot be revoked");
      };
      const at = new Date("2026-02-01T00:00:00Z");
      const revocations = Promise.allSettled([
        first.revoke("admin-a", at, keepOne),
        second.revoke("admin-b", at, keepOne),
      ]);
      const waiting = async () =>
        (
          await owner.query(
            "SELECT FROM pg_stat_activity WHERE application_name LIKE 'replica-%' AND wait_event_type = 'Lock'",
          )
        ).rowCount;
      for (let tries = 0; (await waiting()) !== 2; tries++) {
        if (tries > 200) throw new Error("the two revocations never waited together");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await holder.query("COMMIT");
      expect((await revocations).map((result) => result.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      const active = (await first.list()).filter((token) => token.revokedAt === null);
      expect(active).toHaveLength(1);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      await Promise.all(replicas.map((pool) => pool.end()));
    }
  }, 30_000);
});
