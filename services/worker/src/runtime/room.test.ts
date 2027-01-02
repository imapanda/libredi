import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigError } from "./config.ts";
import { type AdmissionClient, admit, LEFT_TO_OTHERS } from "./room.ts";

/** A PostgreSQL whose counts change at each look; the last one stays. */
const postgres = (...rooms: { usable: number; used: number; others: number }[]) => {
  let looks = 0;
  const end = vi.fn(async () => {});
  const client = {
    query: async (text: string) => ({
      rows: text.includes("pg_stat_activity")
        ? [rooms[Math.min(looks++, rooms.length - 1)]]
        : ([] as unknown[]),
    }),
    end,
  } as unknown as AdmissionClient;
  return { connect: async () => client, end, looks: () => looks };
};
const NOW = { times: 5, everyMs: 0 };

describe("the connections a worker replica needs", () => {
  const check = async (database: ReturnType<typeof postgres>, needed = 12) => {
    const logs: Record<string, unknown>[] = [];
    const done = await admit(database.connect, needed, (entry) => logs.push(entry), NOW);
    // Its own connection lasts until the replica has opened the others.
    expect(database.end).not.toHaveBeenCalled();
    await done();
    await done();
    expect(database.end).toHaveBeenCalledTimes(1);
    return logs;
  };

  it("are there: it says how many it takes", async () => {
    // Thirteen replicas by default: 197 connections, less the 30 of the others, hold 13.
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
    expect(full.looks()).toBe(NOW.times);
    expect(full.end).toHaveBeenCalledTimes(1);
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

  it("are not waited for by a replica that is told to stop, which leaves nothing open", async () => {
    const full = postgres({ usable: 100, used: 95, others: LEFT_TO_OTHERS });
    const stop = new AbortController();
    const waiting = admit(
      full.connect,
      12,
      () => stop.abort(new Error("told to stop")),
      { times: 10, everyMs: 60_000 },
      stop.signal,
    );
    await expect(waiting).rejects.toThrow("told to stop");
    expect(full.looks()).toBe(1);
  });

  it("are not counted when PostgreSQL does not say: it starts, and its connections say why", async () => {
    const end = vi.fn(async () => {});
    const broken = {
      query: async () => Promise.reject(new Error("canceling statement due to lock timeout")),
      end,
    };
    const logs: Record<string, unknown>[] = [];
    await (
      await admit(
        async () => broken,
        12,
        (entry) => logs.push(entry),
        NOW,
      )
    )();
    expect(logs).toEqual([
      expect.objectContaining({ level: "warn", msg: "cannot count PostgreSQL's connections" }),
    ]);
    expect(end).toHaveBeenCalledTimes(1);
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("replicas that start together", () => {
  let database: TestDatabase;
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => database?.drop());

  it("count one after the other, each once the one before has opened its connections", async () => {
    const connect = async () => {
      const client = new pg.Client(database.url);
      await client.connect();
      return client;
    };
    const events: string[] = [];
    const replica = async (name: string) => {
      const done = await admit(connect, 1, () => {});
      events.push(`${name} admitted`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      events.push(`${name} open`);
      await done();
    };
    await Promise.all(["a", "b", "c"].map(replica));
    expect(events).toHaveLength(6);
    for (let n = 0; n < 6; n += 2) {
      const [admitted, open] = [events[n], events[n + 1]];
      expect(admitted).toMatch(/ admitted$/);
      expect(open).toBe(admitted?.replace("admitted", "open"));
    }
  });
});
