import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { UnavailableError } from "@libredi/queue";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  countingArchive,
  countingTranslator,
  ordersFile,
  startWorker,
} from "../pipeline/testing/orders.ts";
import { HttpTranslator } from "./translator.ts";

/*
 * A backlog of files against a translator that has a number of places and refuses what is past them,
 * as it does: the load of the worker is no failure of any message. Counted, in no real time.
 */

let archive: Awaited<ReturnType<typeof countingArchive>>;
let server: Server;
let url = "";
/** The calls the translator takes at once, and how many it refused. */
let admitted = 16;
let refused = 0;

beforeEach(async () => {
  archive = await countingArchive();
  const translator = countingTranslator(archive);
  refused = 0;
  let inHand = 0;
  server = createServer(async (request, response) => {
    const { input } = JSON.parse(await text(request)) as { input: { sha256: string } };
    if (inHand >= admitted) {
      refused++;
      response.writeHead(503, { "retry-after": "1" });
      response.end('{"type":"urn:libredi:problem:overloaded","detail":"This replica is busy"}');
      return;
    }
    inHand++;
    try {
      const sha256 = await translator.runMapping({ fields: {} }, input.sha256);
      // A moment in a place, for the others to find it taken.
      await new Promise((resolve) => setTimeout(resolve, 2));
      response.writeHead(200).end(JSON.stringify({ output: { sha256 } }));
    } finally {
      inHand--;
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  await archive.close();
});

/** Waits a hundredth of what it is asked, and long enough for a place to be free again. */
const waits: number[] = [];
const pause = (ms: number) => {
  waits.push(ms);
  return new Promise((resolve) => setTimeout(resolve, Math.max(5, ms / 100)));
};

/** `replicas` of the worker, each with four files at once: three of 50 orders and one of 150. */
async function backlog(replicas: number) {
  const files = [50, 50, 50, 150].map((orders, i) => ordersFile(orders, 1, `IC${i}`));
  const runs = await Promise.all(
    Array.from({ length: replicas }, () => {
      const receive = startWorker(archive, new HttpTranslator(url, 30_000, { pause }), {
        mappingsAtOnce: 4,
      });
      return Promise.all(files.map(receive));
    }),
  );
  return runs.flat();
}

describe("a backlog of files and the capacity of the translator", () => {
  it("is never asked more by a replica than one call for each of its jobs", async () => {
    admitted = 4;
    for (const run of await backlog(1)) {
      expect(run.transitions.at(-1)).toEqual(["mapped", null]);
      expect(run.jobs.filter((job) => job.failed !== undefined)).toEqual([]);
    }
    expect(refused).toBe(0);
  }, 60_000);

  it("ends without a failed attempt when the replicas ask for more than it takes", async () => {
    admitted = 6;
    waits.length = 0;
    for (const run of await backlog(3)) {
      expect(run.transitions.at(-1)).toEqual(["mapped", null]);
      expect(run.jobs.filter((job) => job.failed !== undefined)).toEqual([]);
    }
    expect(refused).toBeGreaterThan(0);
    // A replica waits as a whole, a little at first, and as long as the translator asks and as much
    // again at most.
    expect(waits.length).toBeLessThanOrEqual(refused);
    expect(Math.min(...waits)).toBeLessThan(200);
    expect(Math.max(...waits)).toBeLessThanOrEqual(2000);
  }, 60_000);

  it("is not waited for past the signal of the job", async () => {
    admitted = 0;
    const job = new AbortController();
    const forEver = () => {
      job.abort(new Error("the job has no more time"));
      return new Promise(() => {});
    };
    const client = new HttpTranslator(url, 30_000, { pause: forEver });
    const calls = [1, 2, 3].map(() =>
      client.runMapping({ fields: {} }, "a".repeat(64), job.signal),
    );
    for (const call of calls) await expect(call).rejects.toThrow("the job has no more time");
  });

  it("is waited for by the job, no attempt spent, when it takes no call for long", async () => {
    admitted = 0;
    waits.length = 0;
    const call = new HttpTranslator(url, 30_000, { pause }).runMapping(
      { fields: {} },
      "a".repeat(64),
    );
    const error = await call.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UnavailableError);
    expect(error).toMatchObject({
      name: "TranslatorBusy",
      message: "the translator answered 503: This replica is busy",
      downForSeconds: 0,
    });
    const waited = waits.reduce((sum, ms) => sum + ms, 0);
    expect(waited).toBeGreaterThanOrEqual(60_000);
    expect(waited).toBeLessThan(62_000);
  });
});
