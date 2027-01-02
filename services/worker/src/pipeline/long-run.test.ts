import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { canonicalSide } from "@libredi/contracts/canonical-check";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { loadCsvFormat } from "@libredi/erp-formats";
import type { Mapping } from "@libredi/mapping";
import { consume, createQueue, type SqlClient, sendJob } from "@libredi/queue";
import { databaseWithPgmq } from "@libredi/queue/testing";
import { Registry } from "@libredi/service-kit";
import { held, longRuns, seeded } from "@libredi/service-kit/testing/held";
import { expect, it, onTestFailed } from "vitest";
import { parse } from "yaml";
import { PIPELINE_RETRY } from "../runtime/start.ts";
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
  pipelineJobs,
} from "./index.ts";

/*
 * The main loop of the worker for a long time, while the archive, the translator and the statements
 * of its jobs fail at random, in every way of docs/failure-modes.md: every message arrives, and the
 * process holds no more at the end than after a while. A run is a few seconds;
 * LIBREDI_LONG_RUN=20 makes it twenty times as long (docs/development.md).
 */

const repo = new URL("../../../../", import.meta.url);
const read = (path: string) => readFile(new URL(path, repo), "utf8");

const MESSAGES = 20;
const WARM_UP = 5;
const ROUNDS = 10 * longRuns;

it(
  "holds no more after a long run of failures, and loses no message",
  async () => {
    const seed = Number(process.env["LIBREDI_SEED"] ?? Date.now() % 1e9);
    onTestFailed(() => void process.stderr.write(`LIBREDI_SEED=${seed}\n`));
    const random = seeded(seed);
    const chance = (share: number) => random() < share;

    const db = await databaseWithPgmq();
    await createQueue(db, MESSAGES_QUEUE);
    await createQueue(db, DELIVER_QUEUE);
    const archive = new MemoryArchive();
    const files = { put: archive.put.bind(archive), get: archive.get.bind(archive) };
    const diskFails = () => {
      if (chance(0.04))
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC", syscall: "write" });
    };
    archive.put = async (bytes) => {
      diskFails();
      return files.put(bytes);
    };
    archive.get = async (sha256) => {
      diskFails();
      return files.get(sha256);
    };
    const store = new MemoryMessageStore();
    store.identifiers.set("1", [{ qualifier: "14", value: "9520000000011" }]);
    const mapping = parse(
      await read("examples/flows/orders-to-csv/orders.mapping.yaml"),
    ) as Mapping & {
      name: string;
      version: number;
    };
    const flow = {
      direction: "inbound",
      id: "orders-to-csv",
      message: { type: "ORDERS", version: "D", release: "96A", agency: "UN" },
      registries: corpusRegistries,
      mappings: [mapping],
      format: loadCsvFormat(parse(await read("examples/flows/orders-to-csv/orders.csv.yaml"))),
      outputName: "orders.csv",
      endpoint: "erp-orders",
    } as InboundFlow;

    // The translator: half its answers are right, the others fail in every way.
    const maps = new LocalTranslator({ ...archive, put: files.put, get: files.get } as never);
    const json = (response: ServerResponse, status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const troubles: ((response: ServerResponse) => void)[] = [
      (response) => void response.socket?.resetAndDestroy(),
      (response) => void response.socket?.end(),
      () => undefined, // never answers
      (response) => json(response, 500, { detail: "a bug" }),
      (response) => json(response, 502, "<html>"),
      (response) => json(response, 503, { type: "urn:libredi:problem:overloaded" }),
      (response) => json(response, 200, { output: null }),
      (response) => {
        response.writeHead(200, { "content-length": "1000" });
        response.write("{");
        setTimeout(() => response.destroy(), 5).unref();
      },
    ];
    const server = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk) => {
        text += chunk;
      });
      request.on("error", () => undefined);
      request.on("end", () => {
        if (chance(0.5)) return troubles[Math.floor(random() * troubles.length)]?.(response);
        if (request.method === "GET") return json(response, 200, { status: "ok" });
        const { mapping: asked, input } = JSON.parse(text) as {
          mapping: Mapping;
          input: { sha256: string };
        };
        maps.runMapping(asked, input.sha256).then(
          (sha256) => json(response, 200, { output: { sha256 }, canonical: canonicalSide(asked) }),
          () => json(response, 500, { detail: "the mapping failed" }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const translator = new HttpTranslator(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      60,
      {
        openMs: 5,
        maxOpenMs: 20,
        pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms / 100)),
        registry: new Registry(),
      },
    );

    // What the memory store holds goes back with the transaction of the job, or to a savepoint.
    const kept = [store.messages, store.transitions, store.documents] as Map<string, unknown>[];
    const snapshot = () => {
      const copies = kept.map((map) => structuredClone(map));
      return () => {
        for (const [i, map] of kept.entries()) {
          map.clear();
          for (const [key, value] of structuredClone(copies[i]) ?? []) map.set(key, value);
        }
      };
    };
    let savepoints: (() => void)[] = [];
    let inJob = false;
    const client = {
      query: async (text: string, values?: unknown[]) => {
        // The statements of a job fail now and then, which aborts its transaction. Those of the queue
        // itself do not: a worker that loses its database stops, and is started again. Nor does the
        // way back to a savepoint, which fails only with the connection.
        if (inJob && !text.includes("SAVEPOINT") && chance(0.01)) return db.query("SELECT 1/0");
        const answer = await db.query(text, values);
        if (text.startsWith("SAVEPOINT")) savepoints.push(snapshot());
        else if (text.startsWith("RELEASE SAVEPOINT")) savepoints.pop();
        else if (text.startsWith("ROLLBACK TO SAVEPOINT")) savepoints.at(-1)?.();
        return answer;
      },
    } as SqlClient;
    const pipeline = createPipeline({ store, archive, translator, flows: new MemoryFlows([flow]) });
    const handler: typeof pipeline = async (job, tx, delivery) => {
      const rollBack = snapshot();
      savepoints = [];
      inJob = true;
      try {
        await pipeline(job, tx, delivery);
      } catch (error) {
        rollBack();
        throw error;
      } finally {
        inJob = false;
      }
    };

    const stop = new AbortController();
    const warnings: string[] = [];
    const warned = (warning: Error) => warnings.push(`${warning.name}: ${warning.message}`);
    process.on("warning", warned);
    const outcomes: Record<string, number> = {};
    const count = async (queue: string) =>
      (await db.query(`SELECT FROM pgmq.q_${queue}`)).rows.length;
    // The consumer stops between two rounds, where it has found the queue empty: its database is one
    // connection, which the transaction that sends the jobs of a round needs for itself.
    let idle = Promise.withResolvers<void>();
    let sent = Promise.withResolvers<void>();
    const running = consume(client, pipelineJobs, MESSAGES_QUEUE, handler, {
      signal: stop.signal,
      batch: 5,
      // None is given up for its bad luck, half the answers of the translator being wrong.
      retry: { ...PIPELINE_RETRY, maxAttempts: 1_000 },
      onOutcome: (outcome) => {
        outcomes[outcome.result] = (outcomes[outcome.result] ?? 0) + 1;
      },
      wait: async () => {
        if ((await count(MESSAGES_QUEUE)) === 0) {
          idle.resolve();
          await sent.promise;
        }
        // The delays of the jobs are over.
        await db.query(`UPDATE pgmq.q_${MESSAGES_QUEUE} SET vt = clock_timestamp()`);
        await new Promise((resolve) => setTimeout(resolve, 2));
      },
    });

    const order = await read("examples/flows/orders-to-csv/fixtures/po-0100.edi");
    let interchange = 100;
    const round = async () => {
      await idle.promise;
      idle = Promise.withResolvers();
      for (const map of kept) map.clear();
      archive.objects.clear();
      await db.query("BEGIN");
      for (let i = 0; i < MESSAGES; i++) {
        const id = randomUUID();
        const file = order.replaceAll("IC000101", `IC${++interchange}`);
        const fileSha256 = await files.put(new TextEncoder().encode(file));
        const { partner, environment } = { partner: "1", environment: "test" } as const;
        store.add({ id, environment, flowId: flow.id, state: "received", fileSha256, partner });
        await sendJob(db, pipelineJobs, MESSAGES_QUEUE, {
          type: "message.parse",
          version: 1,
          messageId: id,
          environment,
          enqueuedAt: new Date().toISOString(),
          payload: { fileSha256 },
        });
      }
      await db.query("COMMIT");
      sent.resolve();
      sent = Promise.withResolvers();
      await idle.promise;
      expect([...store.messages.values()].map(({ state }) => state)).toEqual(
        Array(MESSAGES).fill("mapped"),
      );
      expect(await count(DELIVER_QUEUE)).toBe(MESSAGES);
      await db.query(`DELETE FROM pgmq.q_${DELIVER_QUEUE}`);
    };

    try {
      for (let i = 0; i < WARM_UP; i++) await round();
      const before = await held();
      for (let i = 0; i < ROUNDS; i++) await round();
      const after = await held();
      process.stdout.write(`${JSON.stringify({ seed, outcomes, before, after })}\n`);
      // It did fail, in every way, and nothing was given up.
      for (const result of ["done", "retry", "deferred"])
        expect(outcomes[result]).toBeGreaterThan(10);
      expect(outcomes["dead"]).toBeUndefined();
      expect(warnings).toEqual([]);
      expect(getEventListeners(stop.signal, "abort").length).toBeLessThanOrEqual(1);
      for (const [kind, n] of Object.entries(after.resources)) {
        expect(n, kind).toBeLessThanOrEqual((before.resources[kind] ?? 0) + 5);
      }
      expect(after.descriptors).toBeLessThanOrEqual(before.descriptors + 10);
      expect(after.heapMb).toBeLessThan(before.heapMb + 3 + 0.15 * longRuns);
    } finally {
      stop.abort();
      sent.resolve();
      await running;
      process.off("warning", warned);
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await db.close();
    }
  },
  60_000 * longRuns,
);
