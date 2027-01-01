import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { FilesystemArchive } from "@libredi/archive";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { IntakeService } from "./intake.ts";
import { MemoryMessageRepository } from "./repository.ts";
import { CONCURRENT_UPLOADS, CONCURRENT_UPLOADS_PER_TOKEN } from "./routes.ts";

/*
 * The files that come in are never whole in the memory of the api: it is given 512 MiB, and as many
 * files of 50 MiB as it receives at once would fill it in a few rounds.
 */

setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

const MIB = 1024 * 1024;
const FILE_MIB = 16;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("the memory of uploads", () => {
  it("does not grow with the size of the files, nor from one round to the next", async () => {
    const root = await mkdtemp(join(tmpdir(), "libredi-uploads-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const tokens = new TokenService(new InMemoryTokenRepository());
    const secrets: string[] = [];
    for (let n = 0; n < CONCURRENT_UPLOADS / CONCURRENT_UPLOADS_PER_TOKEN; n++) {
      secrets.push((await tokens.create({ name: `sender ${n}`, role: "operator" })).secret);
    }
    const messages = new MemoryMessageRepository();
    const intake = new IntakeService({ archive: await FilesystemArchive.open(root), messages });
    const app = buildApp({ tokens, intake });
    await app.listen({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => app.close());
    const { port } = app.server.address() as AddressInfo;

    // One part of 1 MiB, sent again and again, so that what is counted is the api's, not the test's.
    const part = Buffer.alloc(MIB, "UNB+UNOC:3+5412345000013:14'");
    const upload = (n: number) =>
      new Promise<number | undefined>((resolve, reject) => {
        const sent = request({
          port,
          host: "127.0.0.1",
          method: "POST",
          path: "/messages?environment=test&partnerId=1",
          agent: false,
          headers: {
            authorization: `Bearer ${secrets[n % secrets.length]}`,
            "content-type": "application/octet-stream",
            "content-length": String(FILE_MIB * MIB),
          },
        });
        sent.once("error", reject);
        sent.once("response", (response) => {
          response.resume();
          response.once("end", () => resolve(response.statusCode));
        });
        function* parts() {
          for (let m = 0; m < FILE_MIB; m++) yield part;
        }
        Readable.from(parts(), { highWaterMark: 1 }).pipe(sent);
      });

    // What is in use, and not what waits to be collected: collected first, then counted.
    const inUse = () => {
      collect();
      return process.memoryUsage().arrayBuffers;
    };
    const before = inUse();
    let most = 0;
    const watch = setInterval(() => {
      most = Math.max(most, inUse() - before);
    }, 10);
    try {
      for (let round = 0; round < 3; round++) {
        const statuses = await Promise.all(
          Array.from({ length: CONCURRENT_UPLOADS }, (_, n) => upload(n)),
        );
        expect(statuses).toEqual(Array(CONCURRENT_UPLOADS).fill(201));
      }
    } finally {
      clearInterval(watch);
    }
    expect(await messages.list({ environment: "test", limit: 100 })).toHaveLength(
      3 * CONCURRENT_UPLOADS,
    );
    // Whole, the four files of a round take 64 MiB, and twice that once put together.
    expect(most / MIB).toBeLessThan(FILE_MIB);
    expect(await readdir(join(root, "tmp"))).toEqual([]);
  }, 30_000);
});
