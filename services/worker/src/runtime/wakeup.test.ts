import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Wakeup } from "./wakeup.ts";

/*
 * The wakeup of a consumer by pgmq's notifications (migration 0012), on PostgreSQL. Skipped without
 * LIBREDI_TEST_DATABASE_URL (scripts/test-database.sh sets it).
 */

describe.skipIf(TEST_DATABASE_URL === "")("waking the worker when a job is sent", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  const logs: Record<string, unknown>[] = [];
  const connect = async () => {
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    return client;
  };
  const send = (pool: pg.Pool | pg.Client = owner) =>
    pool.query("SELECT pgmq.send('messages', '{}'::jsonb)");
  const timed = async (work: Promise<void>) => {
    const started = performance.now();
    await work;
    return performance.now() - started;
  };
  const eventually = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(check()).toBe(true);
  };

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
  });
  afterAll(async () => {
    await owner?.end();
    await database?.drop();
  });

  it("ends a wait as soon as a job is sent, and keeps one sent while the consumer was busy", async () => {
    const wakeup = new Wakeup(connect, "messages", (entry) => logs.push(entry), {
      safetyMs: 30_000,
    });
    await wakeup.start();
    try {
      expect(wakeup.listening).toBe(true);
      const signal = new AbortController().signal;
      await wakeup.wait(30_000, signal); // the read after starting
      const waiting = wakeup.wait(30_000, signal);
      setTimeout(() => void send(), 50);
      expect(await timed(waiting)).toBeLessThan(2_000);
      // Sent between a read and the next wait, past the 100 ms throttle: that wait returns at once.
      await new Promise((r) => setTimeout(r, 150));
      await send();
      await new Promise((r) => setTimeout(r, 200));
      expect(await timed(wakeup.wait(30_000, signal))).toBeLessThan(50);
    } finally {
      await wakeup.close();
    }
  });

  it("reads once more shortly after a notification, for the jobs the throttle did not notify", async () => {
    const wakeup = new Wakeup(connect, "messages", () => {}, { safetyMs: 30_000, catchUpMs: 150 });
    await wakeup.start();
    try {
      const signal = new AbortController().signal;
      await wakeup.wait(30_000, signal); // the read after starting
      await new Promise((r) => setTimeout(r, 200)); // past the throttle of the start
      const waiting = wakeup.wait(30_000, signal);
      setTimeout(() => void send(), 50);
      await waiting;
      // Woken by a notification: the next wait is the short one, with no notification needed.
      const short = await timed(wakeup.wait(30_000, signal));
      expect(short).toBeGreaterThanOrEqual(140);
      expect(short).toBeLessThan(1_000);
      // Then the long one again, until a job is sent.
      const long = wakeup.wait(30_000, signal);
      setTimeout(() => void send(), 300);
      expect(await timed(long)).toBeGreaterThanOrEqual(250);
    } finally {
      await wakeup.close();
    }
  });

  it("lets the services send jobs with the trigger in place, as their own roles", async () => {
    const api = new pg.Client({ connectionString: database.url, options: "-c role=libredi_api" });
    await api.connect();
    try {
      await expect(send(api)).resolves.toBeDefined();
    } finally {
      await api.end();
    }
  });

  it("polls every idleMs while its connection is lost, then listens again", async () => {
    const wakeup = new Wakeup(connect, "messages", (entry) => logs.push(entry), {
      safetyMs: 30_000,
      reconnectMs: 300,
    });
    await wakeup.start();
    try {
      const signal = new AbortController().signal;
      await wakeup.wait(30_000, signal);
      await owner.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE 'LISTEN %' AND pid <> pg_backend_pid()",
      );
      await eventually(() => !wakeup.listening);
      expect(
        logs.some((entry) => entry["msg"] === "notifications lost: polling until they are back"),
      ).toBe(true);
      const polled = await timed(wakeup.wait(100, signal));
      expect(polled).toBeGreaterThanOrEqual(90);
      expect(polled).toBeLessThan(1_000);
      await eventually(() => wakeup.listening);
      await wakeup.wait(30_000, signal); // the read after listening again
      const waiting = wakeup.wait(30_000, signal);
      setTimeout(() => void send(), 50);
      expect(await timed(waiting)).toBeLessThan(2_000);
    } finally {
      await wakeup.close();
    }
  });

  it("ends a wait when the consumer stops", async () => {
    const wakeup = new Wakeup(connect, "messages", () => {}, { safetyMs: 30_000 });
    await wakeup.start();
    const stop = new AbortController();
    await wakeup.wait(30_000, stop.signal);
    const waiting = wakeup.wait(30_000, stop.signal);
    setTimeout(() => stop.abort(), 50);
    expect(await timed(waiting)).toBeLessThan(2_000);
    await wakeup.close();
  });
});
