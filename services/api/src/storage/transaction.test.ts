import type pg from "pg";
import { describe, expect, it } from "vitest";
import { inTransaction, sharedPool } from "./transaction.ts";

/** A pool of one connection, which keeps what it was asked. */
function onePool() {
  const asked: string[] = [];
  const query = (where: string) => async (sql: string) => {
    asked.push(`${where}: ${sql}`);
    return { rows: [] };
  };
  const client = { query: query("client"), release: () => asked.push("release") };
  const pool = { query: query("pool"), connect: async () => client } as unknown as pg.Pool;
  return { asked, pool: sharedPool(pool) };
}

describe("a query through the pool", () => {
  it("runs in the transaction that is open around it, and outside of it otherwise", async () => {
    const { asked, pool } = onePool();
    await pool.query("SELECT 1");
    await inTransaction(pool, () => pool.query("SELECT 2"));
    expect(asked).toEqual([
      "pool: SELECT 1",
      "client: BEGIN",
      "client: SELECT 2",
      "client: COMMIT",
      "release",
    ]);
  });

  it("is refused once that transaction ended: its connection serves others", async () => {
    const { asked, pool } = onePool();
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    let forgotten: Promise<unknown> = Promise.resolve();
    await inTransaction(pool, async () => {
      // Started in the transaction, and not awaited by it.
      forgotten = ended.then(() => pool.query("SELECT late"));
    });
    end();
    await expect(forgotten).rejects.toThrow("after the end of its transaction");
    expect(asked).toEqual(["client: BEGIN", "client: COMMIT", "release"]);
  });
});
