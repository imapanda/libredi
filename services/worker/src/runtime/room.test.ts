import type { SqlClient } from "@libredi/queue";
import { describe, expect, it } from "vitest";
import { ConfigError } from "./config.ts";
import { LEFT_TO_OTHERS, requireConnections } from "./room.ts";

/** A PostgreSQL whose counts change at each look; the last one stays. */
const postgres = (...rooms: { usable: number; used: number; others: number }[]) => {
  let looks = 0;
  const client = {
    query: async () => ({ rows: [rooms[Math.min(looks++, rooms.length - 1)]] }),
  } as unknown as SqlClient;
  return { client, looks: () => looks };
};
const NOW = { times: 5, everyMs: 0 };

describe("the connections a worker replica needs", () => {
  const check = async (database: ReturnType<typeof postgres>, needed = 12) => {
    const logs: Record<string, unknown>[] = [];
    await requireConnections(database.client, needed, (entry) => logs.push(entry), NOW);
    return logs;
  };

  it("are there: it says how many it takes", async () => {
    // Fifteen replicas by default: 197 connections, less the 30 of the others, hold 13.
    const logs = await check(postgres({ usable: 197, used: 12 * 12 + 1, others: 0 }));
    expect(logs).toEqual([
      { level: "info", msg: "PostgreSQL connections", replica: 12, usable: 197, used: 145 },
    ]);
  });

  it("are not: the replica takes none of those left to the other services, and says what to change", async () => {
    // 156 of 13 workers, and 1 of this one: 41 free, of which 30 are not the workers'.
    const full = postgres({ usable: 197, used: 157, others: 0 });
    await expect(check(full)).rejects.toThrow(
      /takes 12 connections and 11 are free, 30 being left to the other services.*LIBREDI_WORKER_CONCURRENCY.*LIBREDI_POSTGRES_MAX_CONNECTIONS/,
    );
    await expect(check(full)).rejects.toBeInstanceOf(ConfigError);
    expect(full.looks()).toBe(2 * NOW.times);
    // What the others hold already is theirs: it is not kept a second time.
    await expect(check(postgres({ usable: 197, used: 157, others: 26 }))).resolves.toHaveLength(1);
  });

  it("come when the replica it replaces ends its sessions", async () => {
    const logs = await check(
      postgres({ usable: 60, used: 31, others: 6 }, { usable: 60, used: 19, others: 6 }),
    );
    expect(logs.map((entry) => entry["level"])).toEqual(["warn", "info"]);
  });

  it("can never be there: it says so at once", async () => {
    const small = postgres({ usable: LEFT_TO_OTHERS + 11, used: 1, others: 0 });
    await expect(check(small)).rejects.toBeInstanceOf(ConfigError);
    expect(small.looks()).toBe(1);
  });

  it("are not counted when PostgreSQL does not answer: it starts, and its connections say why", async () => {
    const broken = {
      query: async () => Promise.reject(new Error("the connection is closed")),
    } as unknown as SqlClient;
    const logs: Record<string, unknown>[] = [];
    await requireConnections(broken, 12, (entry) => logs.push(entry), NOW);
    expect(logs).toEqual([
      expect.objectContaining({ level: "warn", msg: "cannot count PostgreSQL's connections" }),
    ]);
  });
});
