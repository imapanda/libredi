import type { Archive } from "@libredi/archive";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Probe, Readiness } from "./readiness.ts";
import { archiveWith, json, memoryArchive, post, startReplica } from "./testing.ts";

/** How long a test waits for what should come at once: a runner may be very busy. */
const SOON = { timeout: 10_000 };

const settled = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a probe", () => {
  it("asks once for everyone who asks at the same time, and keeps the answer for a moment", async () => {
    const run = vi.fn(async () => undefined);
    const probe = new Probe(run, 1000, 1000);
    expect(await Promise.all([probe.ok(), probe.ok(), probe.ok()])).toEqual([true, true, true]);
    expect(await probe.ok()).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("says no in time when what it asks hangs, and does not ask again meanwhile", async () => {
    let answer!: () => void;
    const run = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));
    const probe = new Probe(run, 20, 0);
    expect(await probe.ok()).toBe(false);
    expect(await probe.ok()).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    // It answers at last: the next probe asks again.
    answer();
    await settled(5);
    const next = probe.ok();
    answer();
    expect(await next).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe("the readiness of a replica", () => {
  const setup = (archive: Archive | undefined, mapOne: () => Promise<unknown>) =>
    new Readiness({ service: "translator", archive, mapOne, limitMs: 50, freshMs: 0 });
  const works = async () => undefined;
  const fails = (): Promise<undefined> => Promise.reject(new Error("no worker"));

  it("is true when the archive answers and a worker has mapped a document", async () => {
    const mapOne = vi.fn(works);
    const ready = setup(memoryArchive(), mapOne);
    expect(await ready.report()).toEqual({
      status: "ready",
      service: "translator",
      checks: { archive: "ok", workers: "ok" },
    });
    expect(mapOne).toHaveBeenCalledTimes(1);
  });

  it("is false without an archive, with one that fails, and with one that hangs", async () => {
    const broken = archiveWith({ stat: () => Promise.reject(new Error("EIO")) });
    const hanging = archiveWith({ stat: () => new Promise(() => undefined) });
    for (const archive of [undefined, broken, hanging]) {
      expect(await setup(archive, works).report()).toMatchObject({
        status: "not_ready",
        checks: { archive: "failed", workers: "ok" },
      });
    }
  });

  it("is false while no worker answers, and true again by itself", async () => {
    const mapOne = vi.fn(fails);
    const ready = setup(memoryArchive(), mapOne);
    expect(await ready.report()).toMatchObject({
      status: "not_ready",
      checks: { archive: "ok", workers: "failed" },
    });
    // No document comes to a replica that is not ready: the probe is what sees that it works again.
    mapOne.mockImplementation(works);
    expect((await ready.report()).status).toBe("ready");
  });

  it("says when it changes, and why, once", async () => {
    const changes: unknown[] = [];
    const gone = Object.assign(new Error("the volume is gone"), { code: "EIO" });
    let fail = true;
    const archive = archiveWith({
      stat: () => (fail ? Promise.reject(gone) : Promise.resolve(undefined)),
    });
    const ready = new Readiness({
      service: "translator",
      archive,
      mapOne: works,
      onChange: (...change) => changes.push(change),
      limitMs: 50,
      freshMs: 0,
    });
    await ready.report();
    await ready.report();
    fail = false;
    await ready.report();
    await ready.report();
    expect(changes).toEqual([
      [false, { archive: gone }],
      [true, {}],
    ]);
  });

  it("does not wake a worker up once one has answered, unless several fail in a row", async () => {
    const mapOne = vi.fn(fails);
    const ready = setup(memoryArchive(), mapOne);
    ready.workerAnswered();
    expect((await ready.report()).status).toBe("ready");
    ready.workerFailed();
    ready.workerFailed();
    expect((await ready.report()).status).toBe("ready");
    ready.workerAnswered();
    for (let i = 0; i < 2; i++) ready.workerFailed();
    expect((await ready.report()).status).toBe("ready");
    expect(mapOne).not.toHaveBeenCalled();
    ready.workerFailed();
    expect((await ready.report()).status).toBe("not_ready");
  });
});

describe("GET /readyz", () => {
  const one = (expression: string) => ({ fields: { a: { expression } } });
  afterEach(() => vi.restoreAllMocks());

  it("is a 200 when the replica can map a document, and a 503 when it cannot", async () => {
    const working = await startReplica(memoryArchive());
    const without = await startReplica(undefined);
    try {
      // Until its first worker has started, which takes a while on a machine that is busy.
      await vi.waitFor(
        async () => {
          const yes = await fetch(`${working.base}/readyz`);
          expect([yes.status, await yes.json()]).toMatchObject([200, { status: "ready" }]);
        },
        { timeout: 10_000, interval: 100 },
      );
      const no = await fetch(`${without.base}/readyz`);
      expect(no.status).toBe(503);
      expect(no.headers.get("cache-control")).toBe("no-store");
      expect(await no.json()).toMatchObject({
        status: "not_ready",
        service: "translator",
        checks: { archive: "failed" },
      });
      // The process runs all the same.
      expect((await fetch(`${without.base}/healthz`)).status).toBe(200);
    } finally {
      await working.stop();
      await without.stop();
    }
  });

  it("is a 503 as soon as the replica stops, which ends what it has and takes nothing new", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const working = memoryArchive();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const archive = archiveWith(
      {
        async *read(sha256) {
          await gate;
          yield* working.read(sha256);
        },
      },
      working,
    );
    const replica = await startReplica(archive, { poolSize: 1 });
    try {
      const { sha256 } = await working.put(new TextEncoder().encode("{}"));
      const ask = () => post(replica, json({ mapping: one("1"), input: { sha256 } }));
      const placed = [ask(), ask()];
      await vi.waitFor(() => expect(replica.app.places.taken).toBe(2), SOON);
      const waiting = ask();
      await vi.waitFor(() => expect(replica.app.places.waiting).toBe(1), SOON);
      replica.app.drain();
      for (const answer of [await waiting, await ask()]) {
        expect(answer.status).toBe(503);
        expect(answer.headers.get("connection")).toBe("close");
        expect(await answer.json()).toMatchObject({
          type: "urn:libredi:problem:overloaded",
          detail: "This replica is stopping: try another one.",
        });
      }
      const probe = await fetch(`${replica.base}/readyz`);
      expect([probe.status, await probe.json()]).toEqual([
        503,
        { status: "not_ready", service: "translator", checks: {} },
      ]);
      open();
      for (const answer of await Promise.all(placed)) {
        expect(answer.status).toBe(200);
        expect(answer.headers.get("connection")).toBe("close");
      }
    } finally {
      open();
      await replica.stop();
    }
  });
});
