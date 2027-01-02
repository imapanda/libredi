import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { PGlite } from "@electric-sql/pglite";
import { ArchiveError } from "@libredi/archive";
import { canonicalSide } from "@libredi/contracts/canonical-check";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { loadCsvFormat } from "@libredi/erp-formats";
import type { Mapping } from "@libredi/mapping";
import {
  createQueue,
  deadLetterQueue,
  deferralSeconds,
  type Outcome,
  type ProcessOptions,
  processJobs,
  sendJob,
  UnavailableError,
} from "@libredi/queue";
import { databaseWithPgmq } from "@libredi/queue/testing";
import { Registry } from "@libredi/service-kit";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { parse } from "yaml";
import { HttpTranslator } from "../runtime/translator.ts";
import {
  createPipeline,
  DELIVER_QUEUE,
  type InboundFlow,
  LocalTranslator,
  MESSAGES_QUEUE,
  MemoryArchive,
  MemoryFlows,
  MemoryMessageStore,
  MemoryReferences,
  pipelineJobs,
  type References,
  type Translator,
} from "./index.ts";
import { createDeadLetterHandler } from "./stopped.ts";

/*
 * The pipeline while the archive or the translator fails (docs/failure-modes.md): no message is
 * given up for an outage, whatever its length; the work that does not need what is down goes on; and
 * everything goes on by itself once it is back. The queue is pgmq in PGlite, the translator a
 * server of the test that fails as asked.
 */

const repo = new URL("../../../../", import.meta.url);
const yaml = async (path: string) =>
  parse(await readFile(new URL(path, repo), "utf8")) as Record<string, unknown>;

let db: PGlite;
let archive: MemoryArchive;
let store: MemoryMessageStore;
let flow: InboundFlow;
let interchange = 100;

beforeEach(async () => {
  db = await databaseWithPgmq();
  await createQueue(db, MESSAGES_QUEUE);
  await createQueue(db, DELIVER_QUEUE);
  archive = new MemoryArchive();
  store = new MemoryMessageStore();
  store.identifiers.set("1", [{ qualifier: "14", value: "9520000000011" }]);
  const mapping = await yaml("examples/flows/orders-to-csv/orders.mapping.yaml");
  flow = {
    direction: "inbound",
    id: "orders-to-csv",
    message: { type: "ORDERS", version: "D", release: "96A", agency: "UN" },
    registries: corpusRegistries,
    mappings: [mapping as unknown as Mapping & { name: string; version: number }],
    format: loadCsvFormat(
      await yaml("examples/flows/orders-to-csv/orders.csv.yaml"),
    ) as InboundFlow["format"],
    outputName: "orders.csv",
    endpoint: "erp-orders",
  };
}, 15_000);
afterEach(() => db.close());

/** An order received, with an interchange reference of its own, and its first job. */
async function receive(change = (file: string) => file): Promise<string> {
  const id = randomUUID();
  const file = await readFile(
    new URL("examples/flows/orders-to-csv/fixtures/po-0100.edi", repo),
    "utf8",
  );
  const fileSha256 = await archive.put(
    new TextEncoder().encode(change(file.replaceAll("IC000101", `IC${++interchange}`))),
  );
  store.add({
    id,
    environment: "test",
    flowId: flow.id,
    state: "received",
    fileSha256,
    partner: "1",
  });
  await sendJob(db, pipelineJobs, MESSAGES_QUEUE, {
    type: "message.parse",
    version: 1,
    messageId: id,
    environment: "test",
    enqueuedAt: new Date().toISOString(),
    payload: { fileSha256 },
  });
  return id;
}

/** What the memory store holds, put back when a job fails: the rollback of its transaction. */
function snapshot(): () => void {
  const kept = [store.messages, store.transitions, store.documents] as Map<string, unknown>[];
  const copies = kept.map((map) => structuredClone(map));
  return () => {
    for (const [i, map] of kept.entries()) {
      map.clear();
      for (const [key, value] of copies[i] as Map<string, unknown>) map.set(key, value);
    }
  };
}

/** Handles the jobs that can be read now, those they lead to included. */
async function work(
  translator: Translator,
  options: ProcessOptions = {},
  references?: References,
): Promise<Outcome[]> {
  const pipeline = createPipeline({
    store,
    archive,
    translator,
    flows: new MemoryFlows([flow]),
    ...(references === undefined ? {} : { references }),
  });
  const handler: typeof pipeline = async (job, client, delivery) => {
    const rollBack = snapshot();
    try {
      await pipeline(job, client, delivery);
    } catch (error) {
      rollBack();
      throw error;
    }
  };
  const all: Outcome[] = [];
  for (;;) {
    const outcomes = await processJobs(db, pipelineJobs, MESSAGES_QUEUE, handler, {
      batch: 5,
      onDeadLetter: createDeadLetterHandler({ store }),
      ...options,
    });
    if (outcomes.length === 0) return all;
    all.push(...outcomes);
  }
}

/** The delays of the jobs are over. */
const later = () => db.query(`UPDATE pgmq.q_${MESSAGES_QUEUE} SET vt = clock_timestamp()`);
const states = () => [...store.messages.values()].map((message) => message.state);
const deliveries = async () => (await db.query(`SELECT FROM pgmq.q_${DELIVER_QUEUE}`)).rows.length;
const letters = async () =>
  (await db.query(`SELECT FROM pgmq.q_${deadLetterQueue(MESSAGES_QUEUE)}`)).rows.length;

/** An error of the file system, as Node.js throws it. */
const systemError = (code: string) =>
  Object.assign(new Error(`${code}: a failure of the disk`), { code, syscall: "write", errno: -1 });

describe("the archive fails", () => {
  it.each(["ENOSPC", "EROFS", "EIO", "ESTALE"])(
    "%s on a write: the message waits however long it lasts, then goes on by itself",
    async (code) => {
      await receive();
      const put = archive.put.bind(archive);
      archive.put = async () => {
        throw systemError(code);
      };
      const translator = new LocalTranslator(archive);
      for (let attempt = 0; attempt < 8; attempt++) {
        const outcomes = await work(translator);
        expect(outcomes).toMatchObject([
          { result: "deferred", errorName: "ArchiveUnavailable", errorCode: code },
        ]);
        await later();
      }
      expect(states()).toEqual(["received"]);
      archive.put = put;
      await work(translator);
      expect(states()).toEqual(["mapped"]);
      expect(await deliveries()).toBe(1);
      expect(await letters()).toBe(0);
    },
  );

  it("counts the attempts of a failure that is not the storage's, such as a bug", async () => {
    await receive();
    archive.get = async () => {
      throw new TypeError("undefined is not a function");
    };
    const outcomes = await work(new LocalTranslator(archive));
    expect(outcomes).toMatchObject([{ result: "retry", errorName: "TypeError" }]);
  });

  it.each([
    ["NOT_FOUND", "ARCHIVE_FILE_MISSING", "missing"],
    ["CORRUPTED", "ARCHIVE_FILE_DAMAGED", "damaged"],
  ] as const)(
    "%s for a file: the message fails after two more tries, and says to restore the file",
    async (code, stored, word) => {
      const lost = await receive();
      const sha256 = store.messages.get(lost)?.fileSha256;
      await receive();
      const get = archive.get.bind(archive);
      archive.get = async (asked) => {
        if (asked === sha256) throw new ArchiveError(code, `Object ${asked} is lost`, asked);
        return get(asked);
      };
      const results: string[] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        results.push(...(await work(new LocalTranslator(archive))).map((o) => o.result));
        await later();
      }
      // The other message is not held back.
      expect(results.sort()).toEqual(["dead", "done", "retry", "retry"]);
      expect(states()).toEqual(["failed", "mapped"]);
      const error = store.transitions.get(lost)?.at(-1)?.error;
      expect(error?.code).toBe(stored);
      expect(error?.message).toContain(`a file of the message is ${word} in the archive`);
      expect(error?.message).toContain("Restore the archive from a backup, then replay");
    },
  );
});

describe("the translator fails", () => {
  let server: Server;
  let answer: (response: ServerResponse, input: string) => void;

  beforeEach(async () => {
    server = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk) => {
        text += chunk;
      });
      request.on("end", () => answer(response, text));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const respond = (response: ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const works = (response: ServerResponse, text: string) => {
    const { mapping, input } = JSON.parse(text) as { mapping: Mapping; input: { sha256: string } };
    void new LocalTranslator(archive)
      .runMapping(mapping, input.sha256)
      .then((sha256) =>
        respond(response, 200, { output: { sha256 }, canonical: canonicalSide(mapping) }),
      )
      .catch(() => respond(response, 422, { detail: "The mapping failed." }));
  };
  let now = 0;
  const translator = (timeoutMs = 2_000) =>
    new HttpTranslator(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, timeoutMs, {
      now: () => now,
      registry: new Registry(),
    });

  it.each([
    [
      "is stopped",
      async () => {
        const { port } = server.address() as AddressInfo;
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        return () => new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
      },
    ],
    [
      "cannot use its archive",
      async () => {
        answer = (response) =>
          respond(response, 503, { type: "urn:libredi:problem:archive-unavailable" });
      },
    ],
    [
      "is replaced by a proxy's error page",
      async () => {
        answer = (response) => response.writeHead(502).end("<html>");
      },
    ],
    [
      "is behind something that refuses the worker",
      async () => {
        answer = (response) => response.writeHead(403).end("<html>");
      },
    ],
  ])("%s: every message is checked and waits, and goes on once it works", async (_what, fail) => {
    answer = works;
    const client = translator();
    for (let i = 0; i < 8; i++) await receive();
    const repair = await fail();
    for (let round = 0; round < 8; round++) {
      const outcomes = await work(client);
      // The first round also reads the files: their parse jobs are done.
      expect(new Set(outcomes.map((o) => o.result))).toEqual(
        new Set(round === 0 ? ["done", "deferred"] : ["deferred"]),
      );
      await later();
    }
    expect(states()).toEqual(Array(8).fill("validated"));
    await repair?.();
    answer = works;
    now += 60_000;
    await work(client);
    await later();
    await work(client);
    expect(states()).toEqual(Array(8).fill("mapped"));
    expect(await deliveries()).toBe(8);
    expect(await letters()).toBe(0);
  });

  it.each([
    ["resets the call", (response: ServerResponse) => response.socket?.resetAndDestroy()],
    [
      "cuts its answer short",
      (response: ServerResponse) => {
        response.writeHead(200, { "content-length": "90" });
        response.write('{"output":{"sha256":"aaaa');
        setTimeout(() => response.destroy(), 5);
      },
    ],
  ])(
    "%s for one document, which may bring it down: that one runs out of attempts",
    async (_what, fails) => {
      const client = translator();
      const poison = await receive();
      await receive();
      let bad = "";
      answer = (response, text) => {
        const { input } = JSON.parse(text) as { input: { sha256: string } };
        if (bad === "") bad = input.sha256;
        if (input.sha256 === bad) fails(response);
        else works(response, text);
      };
      for (let attempt = 0; attempt < 5; attempt++) {
        await work(client, { retry: { maxAttempts: 4 } });
        await later();
      }
      expect(states()).toEqual(["failed", "mapped"]);
      expect(store.transitions.get(poison)?.at(-1)?.error?.code).toBe("PROCESSING_STOPPED");
    },
  );

  it("does not answer in time though it is well: the attempt counts, for the document may be the cause", async () => {
    await receive();
    answer = (response, text) => {
      if (text === "") respond(response, 200, { status: "ok" }); // the health check
    };
    const outcomes = await work(translator(40));
    expect(outcomes).toMatchObject([
      { result: "done" },
      { result: "retry", errorName: "TranslatorInterrupted" },
    ]);
  });

  it("hangs: after a few calls it is left alone, and the files that arrive are read at once", async () => {
    const client = translator(40);
    for (let i = 0; i < 20; i++) await receive();
    answer = () => undefined;
    // Counted where they start: a busy server may not see a call that is given up after 40 ms.
    const calls = vi.spyOn(globalThis, "fetch");
    onTestFinished(() => calls.mockRestore());
    await work(client);
    expect(states()).toEqual(Array(20).fill("validated"));
    // Twenty messages, each asked for twice (in its parse job, then in its own): five calls in all.
    expect(calls.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(5);
  });

  it("answers a 500 for one document: that one runs out of attempts, the others go on", async () => {
    const client = translator();
    const poison = await receive();
    await receive();
    let bad = "";
    answer = (response, text) => {
      const { input } = JSON.parse(text) as { input: { sha256: string } };
      if (bad === "") bad = input.sha256;
      if (input.sha256 === bad) respond(response, 500, { title: "Internal Server Error" });
      else works(response, text);
    };
    // More failures in a row than open the circuit, with no other document in between.
    for (let attempt = 0; attempt < 6; attempt++) {
      await work(client, { retry: { maxAttempts: 7 } });
      await later();
    }
    await receive();
    expect((await work(client, { retry: { maxAttempts: 7 } })).map((o) => o.result)).toEqual([
      "dead",
      "done",
    ]);
    expect(states()).toEqual(["failed", "mapped", "mapped"]);
    expect(store.transitions.get(poison)?.at(-1)?.error?.code).toBe("PROCESSING_STOPPED");
  });

  it("is at its capacity: it is kept busy until an old backlog is done, and never taken as down", async () => {
    // As the translator does: two documents mapped at a time, four calls held, the others refused.
    const MAPPED = 2;
    const HELD = 4;
    let held = 0;
    let mapping = 0;
    let refused = 0;
    const waiting: (() => void)[] = [];
    const next = () => {
      if (mapping >= MAPPED) return;
      const start = waiting.shift();
      if (start === undefined) return;
      mapping += 1;
      start();
    };
    answer = (response) => {
      if (held >= HELD) {
        refused += 1;
        respond(response, 503, { type: "urn:libredi:problem:overloaded", retryAfter: 1 });
        return;
      }
      held += 1;
      waiting.push(() =>
        setTimeout(() => {
          held -= 1;
          mapping -= 1;
          respond(response, 200, { output: { sha256: "c".repeat(64) } });
          next();
        }, 2),
      );
      next();
    };
    const states: string[] = [];
    const client = new HttpTranslator(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      2_000,
      {
        registry: new Registry(),
        onChange: (state) => states.push(state),
        // A second of it lasts a millisecond here.
        pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms / 1000)),
      },
    );
    // Twelve consumers, three times what it holds, on messages ten minutes old. A job put back waits
    // as the queue would have it, a second of it lasting a millisecond here.
    const jobs = Array.from({ length: 400 }, () => ({ readyAt: 0 }));
    const longest: number[] = [];
    const consume = async () => {
      for (;;) {
        const at = jobs.findIndex((job) => job.readyAt <= performance.now());
        if (at === -1) {
          if (jobs.length === 0) return;
          await new Promise((resolve) => setTimeout(resolve, 1));
          continue;
        }
        const [job] = jobs.splice(at, 1) as [{ readyAt: number }];
        try {
          await client.runMapping({} as Mapping, "a".repeat(64));
        } catch (error) {
          expect(error).toBeInstanceOf(UnavailableError);
          const seconds = deferralSeconds(
            Math.min(600, (error as UnavailableError).downForSeconds ?? 600),
          );
          longest.push(seconds);
          job.readyAt = performance.now() + seconds;
          jobs.push(job);
        }
      }
    };
    await Promise.all(Array.from({ length: 12 }, consume));
    expect(refused).toBeGreaterThan(0);
    expect(states).toEqual([]);
    expect(Math.max(0, ...longest)).toBeLessThanOrEqual(6);
  });

  it("restarts in front of an old backlog: the messages wait for seconds, not for as long as they have", async () => {
    const client = translator();
    for (let i = 0; i < 4; i++) await receive();
    answer = (response) => response.writeHead(502).end();
    await work(client);
    await db.query(
      `UPDATE pgmq.q_${MESSAGES_QUEUE} SET vt = clock_timestamp(),
          enqueued_at = clock_timestamp() - interval '2 hours'`,
    );
    const outcomes = await work(client);
    expect(outcomes).toHaveLength(4);
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ result: "deferred", errorName: "TranslatorUnavailable" });
      expect((outcome as { delaySeconds: number }).delaySeconds).toBeLessThanOrEqual(6);
    }
  });

  it("is slow with a file that wants a CONTRL: the CONTRL goes, and the mapping has a job of its own", async () => {
    await receive((file) => file.replace(/^(UNA.{6}\r?\n?)?(UNB[^']*)'/, "$1$2++++1'"));
    flow = { ...flow, acknowledgements: { endpoint: "distributor-sftp" } };
    answer = () => undefined;
    const outcomes = await work(
      translator(),
      { timeoutMs: 60, graceMs: 5_000 },
      new MemoryReferences({ prefix: "CT", first: 1 }),
    );
    expect(outcomes).toMatchObject([
      { result: "done" },
      { result: "retry", errorName: "JobTooLongError" },
    ]);
    expect(states()).toEqual(["validated"]);
    // The CONTRL, committed with the reading of the file: it is not sent again with the mapping.
    expect(await deliveries()).toBe(1);
  });

  it("does not see the archive of the worker: the messages wait for the two to share one", async () => {
    await receive();
    answer = (response) =>
      respond(response, 404, { type: "urn:libredi:problem:archive-object-not-found" });
    const outcomes = await work(translator());
    expect(outcomes).toMatchObject([
      { result: "done" },
      { result: "deferred", errorName: "ArchiveNotShared" },
    ]);
  });

  it("is slow: a job that goes past its time limit stops between two calls, and the worker goes on", async () => {
    const client = translator();
    await receive();
    answer = () => undefined;
    const started = performance.now();
    const outcomes = await work(client, { timeoutMs: 60, graceMs: 5_000 });
    expect(outcomes).toMatchObject([
      { result: "done" }, // its parse is kept: the mapping is a job of its own
      { result: "retry", errorName: "JobTooLongError", errorCode: "JOB_TOO_LONG" },
    ]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
