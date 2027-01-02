// The conformance suite against a real S3-compatible server, through the AWS SDK v3 client that
// production uses: request signing, `If-None-Match: *`, `x-amz-checksum-sha256` and the error codes
// as a server sends them, which the in-process fake only imitates. Skipped unless
// LIBREDI_TEST_S3_ENDPOINT is set: `scripts/test-archive-s3.sh` starts a server and sets it.
import { randomBytes, randomUUID } from "node:crypto";
import { type AddressInfo, createServer, connect as dial } from "node:net";
import { S3 } from "@aws-sdk/client-s3";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { sha256Of } from "./archive.ts";
import { archiveConformance } from "./conformance.ts";
import { S3Archive, type S3ArchiveOptions } from "./s3.ts";

const endpoint = process.env["LIBREDI_TEST_S3_ENDPOINT"];
const bucket = process.env["LIBREDI_TEST_S3_BUCKET"] ?? "libredi";

/**
 * A network between the client and the server that cuts each connection once `bytes` went through
 * it in one direction: a cable unplugged in the middle of a transfer.
 */
async function cutNetwork(to: URL, direction: "up" | "down", bytes: number) {
  let cuts = 0;
  const proxy = createServer((near) => {
    const far = dial(Number(to.port), to.hostname);
    const end = () => {
      near.destroy();
      far.destroy();
    };
    for (const [from, into, counted] of [
      [near, far, direction === "up"],
      [far, near, direction === "down"],
    ] as const) {
      let left = counted ? bytes : Number.POSITIVE_INFINITY;
      from.on("error", end).on("close", end);
      from.on("data", (chunk: Buffer) => {
        into.write(chunk.subarray(0, left));
        left -= chunk.length;
        if (left > 0) return;
        cuts++;
        // What was let through arrives, and nothing after it.
        from.pause();
        setTimeout(end, 50);
      });
    }
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  return {
    endpoint: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
    cuts: () => cuts,
    close: () => proxy.close(),
  };
}

describe.skipIf(endpoint === undefined)("the S3 archive on a real server", () => {
  const connect = (to: string, maxAttempts = 3) =>
    new S3({
      endpoint: to,
      region: "us-east-1",
      forcePathStyle: true,
      maxAttempts,
      credentials: {
        accessKeyId: process.env["LIBREDI_TEST_S3_ACCESS_KEY"] ?? "libredi",
        secretAccessKey: process.env["LIBREDI_TEST_S3_SECRET_KEY"] ?? "libredi-secret",
      },
    });
  const client = connect(endpoint ?? "http://127.0.0.1:1");
  const closing: (() => void)[] = [];
  afterEach(() => {
    for (const close of closing.splice(0)) close();
  });

  beforeAll(async () => {
    await client.createBucket({ Bucket: bucket }).catch((error: { name?: string }) => {
      if (error.name !== "BucketAlreadyOwnedByYou") throw error;
    });
  });

  // Each archive under a prefix of its own, so the tests do not see each other's objects.
  archiveConformance("S3 (server)", {
    create: async () => new S3Archive(client, { bucket, prefix: `${randomUUID()}/` }),
    damage: async (archive, sha256, bytes) => {
      // A plain write, without the condition the archive sends: as an operator or a fault would.
      await client.putObject({
        Bucket: bucket,
        Key: (archive as S3Archive).keyOf(sha256),
        Body: bytes,
      });
    },
  });

  // 3 MiB: what is cut is the body, far from the headers, and not yet the end.
  const file = new Uint8Array(randomBytes(3 * 1024 * 1024));
  const through = async (
    direction: "up" | "down",
    bytes: number,
    prefix: string,
    options: Partial<S3ArchiveOptions> = {},
  ) => {
    const network = await cutNetwork(new URL(endpoint as string), direction, bytes);
    const near = connect(network.endpoint, 1);
    closing.push(network.close, () => near.destroy());
    return { network, archive: new S3Archive(near, { bucket, prefix, backoffMs: 0, ...options }) };
  };

  it("shows nothing of an object whose upload was cut, whenever it was cut", async () => {
    const prefix = `${randomUUID()}/`;
    const direct = new S3Archive(client, { bucket, prefix });
    for (const bytes of [100, 2000, 1024 * 1024, file.length - 1]) {
      const { network, archive } = await through("up", bytes, prefix);
      await expect(archive.put(file), `cut after ${bytes}`).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(network.cuts()).toBeGreaterThan(0);
      expect(await direct.has(sha256Of(file)), `cut after ${bytes}`).toBe(false);
    }
    // The same bytes sent again are stored, as if nothing had happened.
    expect((await direct.put(file)).created).toBe(true);
    expect(sha256Of(await direct.get(sha256Of(file)))).toBe(sha256Of(file));
  });

  it("says that a download was cut, never that the object is damaged, and gives no end", async () => {
    const prefix = `${randomUUID()}/`;
    await new S3Archive(client, { bucket, prefix }).put(file);
    for (const bytes of [2000, 1024 * 1024, file.length - 1]) {
      const { network, archive } = await through("down", bytes, prefix, { attempts: 1 });
      let read = 0;
      const error = await (async () => {
        for await (const chunk of archive.read(sha256Of(file))) read += chunk.length;
      })().catch((thrown: unknown) => thrown);
      expect(error, `cut after ${bytes}`).toMatchObject({ code: "UNAVAILABLE" });
      expect(read).toBeLessThan(file.length);
      expect(network.cuts()).toBeGreaterThan(0);
    }
  });

  it("goes on with a download that is cut each time, from where it stopped", async () => {
    const prefix = `${randomUUID()}/`;
    await new S3Archive(client, { bucket, prefix }).put(file);
    const MiB = 1024 * 1024;
    const { network, archive } = await through("down", MiB, prefix, { partSize: MiB / 2 });
    expect(sha256Of(await archive.get(sha256Of(file)))).toBe(sha256Of(file));
    expect(network.cuts()).toBeGreaterThanOrEqual(3);
  });

  it("stores a large stream in parts, each checked by the server, and lists it", async () => {
    // Parts of 5 MiB, the least S3 takes.
    const prefix = `${randomUUID()}/a b+c/é%/`;
    const archive = new S3Archive(client, { bucket, prefix, partSize: 5 * 1024 * 1024 });
    const large = new Uint8Array(randomBytes(12 * 1024 * 1024 + 7));
    async function* chunks() {
      for (let at = 0; at < large.length; at += 300_000) yield large.subarray(at, at + 300_000);
    }
    const sha256 = sha256Of(large);
    expect(await archive.put(chunks())).toEqual({ sha256, size: large.length, created: true });
    expect(sha256Of(await archive.get(sha256))).toBe(sha256);
    expect((await archive.put(chunks())).created).toBe(false);
    await expect(archive.put(chunks(), { expectedSha256: "0".repeat(64) })).rejects.toMatchObject({
      code: "HASH_MISMATCH",
    });
    const { Contents } = await client.listObjectsV2({ Bucket: bucket, Prefix: prefix });
    expect(Contents?.map(({ Key }) => Key)).toEqual([archive.keyOf(sha256)]);
    const { Uploads } = await client.listMultipartUploads({ Bucket: bucket, Prefix: prefix });
    expect(Uploads ?? []).toEqual([]);
  });

  it("lists more objects than a page holds, from any point", async () => {
    const archive = new S3Archive(client, { bucket, prefix: `${randomUUID()}/` });
    const addresses: string[] = [];
    for (let at = 0; at < 1_100; at += 50) {
      const batch = Array.from({ length: 50 }, (_, i) => archive.put(Buffer.from(`${at + i}`)));
      for (const { sha256 } of await Promise.all(batch)) addresses.push(sha256);
    }
    addresses.sort();
    const listed = async (after?: string) => {
      const found: string[] = [];
      const options = after === undefined ? {} : { after };
      for await (const { sha256 } of archive.list(options)) found.push(sha256);
      return found;
    };
    expect(await listed()).toEqual(addresses);
    expect(await listed(addresses[999])).toEqual(addresses.slice(1000));
  });

  it("does not take a bucket that is not there for a missing object", async () => {
    const archive = new S3Archive(client, { bucket: `${bucket}-misspelt` });
    await expect(archive.get(sha256Of(file))).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(archive.put(file)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(archive.remove(sha256Of(file))).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("refuses, on the server, a body that does not match its checksum", async () => {
    // The protection the archive relies on, checked on the server rather than assumed.
    const error = await client
      .putObject({
        Bucket: bucket,
        Key: `${randomUUID()}/bad`,
        Body: new TextEncoder().encode("received"),
        ChecksumSHA256: "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
      })
      .then(
        () => undefined,
        (thrown: { name?: string; $metadata?: { httpStatusCode?: number } }) => thrown,
      );
    expect(error?.$metadata?.httpStatusCode).toBe(400);
  });
});
