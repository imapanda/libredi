import { request } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { IntakeService } from "./intake.ts";
import { type IntakeArchive, MemoryIntakeArchive } from "./ports.ts";

/*
 * The files that come in are never whole in the memory of the api: its container has 512 MiB, and as
 * many files of 50 MiB as it receives at once, each put together in one piece, filled it in a few
 * rounds. What is counted here is what the api has taken from the connection, and what the archive
 * has of it: the difference is what the api holds.
 */

const MIB = 1024 * 1024;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** An api whose archive takes the parts of a file only while `open`, and counts them. */
async function serve() {
  const stored = { bytes: 0, parts: 0 };
  let open = true;
  let reopen = () => {};
  const memory = new MemoryIntakeArchive();
  const archive: IntakeArchive = {
    read: (sha256) => memory.read(sha256),
    stat: (sha256) => memory.stat(sha256),
    put: (content, options) => {
      if (content instanceof Uint8Array) throw new Error("the file came whole");
      async function* counted(parts: AsyncIterable<Uint8Array>) {
        for await (const part of parts) {
          stored.bytes += part.byteLength;
          stored.parts += 1;
          if (!open) await new Promise<void>((resolve) => (reopen = resolve));
          yield part;
        }
      }
      return memory.put(counted(content), options);
    },
  };
  const tokens = new TokenService(new InMemoryTokenRepository());
  const { secret } = await tokens.create({ name: "sender", role: "operator" });
  const app = buildApp({ tokens, intake: new IntakeService({ archive }) });
  let connection: Socket | undefined;
  app.server.on("connection", (socket) => {
    connection = socket;
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(async () => {
    app.server.closeAllConnections();
    await app.close();
  });
  const upload = (size: number) => {
    const sent = request({
      port: (app.server.address() as AddressInfo).port,
      host: "127.0.0.1",
      method: "POST",
      path: "/messages?environment=test&partnerId=1",
      agent: false,
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/octet-stream",
        "content-length": String(size),
      },
    });
    const status = new Promise<number | undefined>((resolve, reject) => {
      sent.once("error", reject);
      sent.once("response", (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode));
      });
    });
    return { sent, status };
  };
  return {
    stored,
    upload,
    taken: () => connection?.bytesRead ?? 0,
    close: () => {
      open = false;
    },
    open: () => {
      open = true;
      reopen();
    },
  };
}

describe("the memory of uploads", () => {
  it("has the parts of a file in the archive before the next ones are sent", async () => {
    const { stored, upload } = await serve();
    const { sent, status } = upload(4 * MIB);
    for (let n = 1; n <= 4; n++) {
      sent.write(Buffer.alloc(MIB, n));
      await expect.poll(() => stored.bytes, { timeout: 4_000 }).toBe(n * MIB);
    }
    sent.end();
    expect(await status).toBe(201);
  });

  it("takes no more of a file than the archive does: its sender waits", async () => {
    const { stored, upload, taken, close, open } = await serve();
    close();
    const { sent, status } = upload(32 * MIB);
    sent.end(Buffer.alloc(32 * MIB));
    await expect.poll(() => stored.parts).toBe(1);
    // The archive keeps the api waiting: the api keeps its sender waiting.
    let before = -1;
    while (taken() !== before) {
      before = taken();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(taken()).toBeLessThan(MIB);
    open();
    expect(await status).toBe(201);
    expect(stored.bytes).toBe(32 * MIB);
  });
});
