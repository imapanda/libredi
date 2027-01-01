import fc from "fast-check";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { freshDatabase, sqlState, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * Gap-free numbering (reliability rule 7): transactions allocate references at the same time, and
 * some of them roll back. They call api.allocate_reference as its owner: the worker reaches it
 * through api.allocate_flow_reference (stores.test.ts, #558). Whatever the order, the references of the
 * transactions that commit are 1, 2, 3... with no gap and no repeat, and the counter is ready for
 * the next one.
 */

const CONNECTIONS = 8;

describe.skipIf(TEST_DATABASE_URL === "")("api.allocate_reference", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  let environment: number;
  let run = 0;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    pool = new pg.Pool({ connectionString: database.url, max: CONNECTIONS });
    environment = Number(
      (
        await pool.query(
          "INSERT INTO api.environments (key, name) VALUES ('production', 'Production') RETURNING id",
        )
      ).rows[0]?.id,
    );
    // What a transaction that numbers keeps: the reference, as the outbound interchange would.
    await pool.query(
      "CREATE TABLE public.allocated (partner_id bigint, kind text, reference text)",
    );
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  /** One transaction: allocate, keep the reference, then commit or roll back. */
  const allocate = async (partner: number, kind: string, commit: boolean, pauseMs: number) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // No service calls it (#558): the worker numbers through api.allocate_flow_reference.
      await client.query("SET LOCAL ROLE libredi_owner");
      const { rows } = await client.query<{ reference: string }>(
        "SELECT api.allocate_reference($1::smallint, $2, $3) AS reference",
        [environment, partner, kind],
      );
      await client.query("RESET ROLE");
      await client.query("INSERT INTO public.allocated VALUES ($1, $2, $3)", [
        partner,
        kind,
        rows[0]?.reference,
      ]);
      // Work done while the counter is held, so that the others queue up behind it.
      if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
      await client.query(commit ? "COMMIT" : "ROLLBACK");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };

  it("gives the committed transactions 1, 2, 3... with no gap and no repeat, under concurrency", {
    timeout: 60_000,
  }, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            kind: fc.constantFrom("interchange", "message"),
            // Two partners at once: their counters are independent and do not wait for each other.
            partner: fc.constantFrom(0, 1),
            commit: fc.boolean(),
            pauseMs: fc.integer({ min: 0, max: 3 }),
          }),
          { minLength: 1, maxLength: 40 },
        ),
        async (operations) => {
          // New partners for each run, so that each run starts its counters at 1.
          run += 1;
          const { rows: created } = await pool.query<{ id: string }>(
            "INSERT INTO api.partners (environment_id, name) VALUES ($1, $2), ($1, $3) RETURNING id",
            [environment, `Run ${run} A`, `Run ${run} B`],
          );
          const partners = created.map((row) => Number(row.id));
          await Promise.all(
            operations.map((op) =>
              allocate(partners[op.partner] as number, op.kind, op.commit, op.pauseMs),
            ),
          );
          for (const [index, partner] of partners.entries())
            for (const kind of ["interchange", "message"]) {
              const committed = operations.filter(
                (op) => op.partner === index && op.kind === kind && op.commit,
              ).length;
              const { rows } = await pool.query<{ reference: string }>(
                "SELECT reference FROM public.allocated WHERE partner_id = $1 AND kind = $2",
                [partner, kind],
              );
              const numbers = rows.map((row) => Number(row.reference)).sort((a, b) => a - b);
              expect(numbers).toEqual(Array.from({ length: committed }, (_, i) => i + 1));
              const next = await pool.query<{ next_value: string }>(
                "SELECT next_value FROM api.reference_counters WHERE partner_id = $1 AND kind = $2",
                [partner, kind],
              );
              // A counter first used by a transaction that rolled back is not there at all.
              expect(Number(next.rows[0]?.next_value ?? 1)).toBe(committed + 1);
            }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("writes the prefix and the width of the counter, and refuses a number that does not fit", async () => {
    const partner = Number(
      (
        await pool.query(
          "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Padded') RETURNING id",
          [environment],
        )
      ).rows[0]?.id,
    );
    await pool.query(
      "INSERT INTO api.reference_counters (environment_id, partner_id, kind, next_value, prefix, width) VALUES ($1, $2, 'interchange', 98, 'IC', 2)",
      [environment, partner],
    );
    const next = () =>
      pool.query<{ reference: string }>(
        "SELECT api.allocate_reference($1::smallint, $2, 'interchange') AS reference",
        [environment, partner],
      );
    expect((await next()).rows[0]?.reference).toBe("IC98");
    expect((await next()).rows[0]?.reference).toBe("IC99");
    expect(await sqlState(next)).toBe("22003");
    // The refusal rolled the counter back: it still says 100, and nothing was used.
    const counter = await pool.query(
      "SELECT next_value FROM api.reference_counters WHERE partner_id = $1",
      [partner],
    );
    expect(Number(counter.rows[0]?.next_value)).toBe(100);
    await pool.query("UPDATE api.reference_counters SET width = 3 WHERE partner_id = $1", [
      partner,
    ]);
    expect((await next()).rows[0]?.reference).toBe("IC100");
  });

  it("refuses a counter that would write more than 14 characters", async () => {
    const partner = Number(
      (
        await pool.query(
          "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Long') RETURNING id",
          [environment],
        )
      ).rows[0]?.id,
    );
    expect(
      await sqlState(() =>
        pool.query(
          "INSERT INTO api.reference_counters (environment_id, partner_id, kind, prefix, width) VALUES ($1, $2, 'message', 'ABCDEFGH', 7)",
          [environment, partner],
        ),
      ),
    ).toBe("23514");
  });

  describe("api.set_interchange_numbering", () => {
    let partner: number;
    beforeEach(async () => {
      const { rows } = await pool.query(
        "INSERT INTO api.partners (environment_id, name) VALUES ($1, $2) RETURNING id",
        [environment, `Set ${run++}`],
      );
      partner = Number(rows[0]?.id);
    });

    interface Counter {
      prefix: string;
      width: number;
      next_value: string;
      starts_at: string | null;
    }
    /** As the api: it has no other right on the counters than to read them. */
    const set = async (prefix: string, width: number, next: number | null) => {
      const client = await pool.connect();
      try {
        await client.query("SET ROLE libredi_api");
        const { rows } = await client.query<Counter>(
          "SELECT prefix, width, next_value, starts_at FROM api.set_interchange_numbering($1, $2, $3::smallint, $4)",
          [partner, prefix, width, next],
        );
        return rows[0] as Counter;
      } finally {
        await client.query("RESET ROLE");
        client.release();
      }
    };
    const give = async () => {
      const { rows } = await pool.query<{ reference: string }>(
        "SELECT api.allocate_reference($1::smallint, $2, 'interchange') AS reference",
        [environment, partner],
      );
      return rows[0]?.reference;
    };

    it("goes on from the numbers of the provider before", async () => {
      expect(await set("IC", 6, 4712)).toEqual({
        prefix: "IC",
        width: 6,
        next_value: "4712",
        starts_at: "4712",
      });
      expect([await give(), await give()]).toEqual(["IC004712", "IC004713"]);
    });

    it("goes back while no number was given, and only forward after", async () => {
      await set("", 0, 47120);
      expect(await set("", 0, 4712)).toMatchObject({ next_value: "4712", starts_at: "4712" });
      expect(await give()).toBe("4712");
      expect(await sqlState(() => set("", 0, 4712))).toBe("55000");
      expect(await sqlState(() => set("", 0, 1))).toBe("55000");
      // How a number is written may change, and the next one stays.
      expect(await set("A", 5, null)).toMatchObject({ prefix: "A", width: 5, next_value: "4713" });
      expect(await set("A", 5, 4713)).toMatchObject({ next_value: "4713" });
      expect(await give()).toBe("A04713");
      // Further on, and not back to where a number was given.
      expect(await set("A", 5, 5000)).toMatchObject({ next_value: "5000" });
      expect(await sqlState(() => set("A", 5, 4999))).toBe("55000");
      expect(await give()).toBe("A05000");
    });

    it("takes a counter it did not set for one that gave numbers", async () => {
      // Made by the first interchange, or by hand as its owner (docs/disaster-recovery.md).
      await give();
      expect(await sqlState(() => set("", 0, 1))).toBe("55000");
      expect(await set("", 0, 2)).toMatchObject({ next_value: "2", starts_at: null });
      // Moved by a restore, which cannot know what was sent since the backup.
      await set("", 0, 10);
      await pool.query(
        "UPDATE api.reference_counters SET next_value = next_value + 1000 WHERE partner_id = $1",
        [partner],
      );
      expect(await sqlState(() => set("", 0, 1009))).toBe("55000");
    });

    it("asks for the number of a counter that is not there: 1 is a choice too", async () => {
      expect(await sqlState(() => set("IC", 6, null))).toBe("22004");
      expect(await set("IC", 6, 1)).toMatchObject({ next_value: "1", starts_at: "1" });
      expect(await set("", 0, null)).toMatchObject({ next_value: "1", starts_at: "1" });
    });

    it("refuses a number that does not fit, a form that is not one, and a partner that is not there", async () => {
      expect(await sqlState(() => set("IC", 3, 1000))).toBe("22003");
      expect(await sqlState(() => set("ABCDEFGH", 0, 1_000_000))).toBe("22003");
      expect(await sqlState(() => set("", 0, 0))).toBe("23514");
      for (const [prefix, width] of [
        ["ic", 6],
        ["ABCDEFGHI", 0],
        ["ABCDEFGH", 7],
        ["", 15],
      ] as const) {
        expect(await sqlState(() => set(prefix, width, 1)), `${prefix} ${width}`).toBe("23514");
      }
      // Nothing was kept of any of them.
      expect(await give()).toBe("1");
      // Nor is the next number of a counter that gave some narrowed out of its width.
      await set("", 0, 1000);
      expect(await sqlState(() => set("", 3, null))).toBe("22003");
      partner = 999_999;
      expect(await sqlState(() => set("", 0, 1))).toBe("23503");
    });

    it("waits for the interchange being numbered, and does not go back to its number", async () => {
      const worker = await pool.connect();
      try {
        for (const last of [1, 2]) {
          await worker.query("BEGIN");
          await worker.query("SELECT api.allocate_reference($1::smallint, $2, 'interchange')", [
            environment,
            partner,
          ]);
          const setting = sqlState(() => set("", 0, last));
          await new Promise((resolve) => setTimeout(resolve, 100));
          await worker.query("COMMIT");
          expect(await setting).toBe("55000");
        }
      } finally {
        worker.release();
      }
    });
  });
});
