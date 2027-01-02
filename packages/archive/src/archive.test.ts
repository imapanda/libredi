import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArchiveError, sha256Of } from "./archive.ts";
import { archiveConformance } from "./conformance.ts";
import { FakeS3 } from "./fake-s3.ts";
import { FilesystemArchive } from "./filesystem.ts";
import { MemoryArchive } from "./memory.ts";
import { S3Archive } from "./s3.ts";

archiveConformance("filesystem", {
  create: async () => FilesystemArchive.open(await mkdtemp(join(tmpdir(), "libredi-archive-"))),
  damage: async (archive, sha256, bytes) => {
    const path = (archive as FilesystemArchive).pathOf(sha256);
    await chmod(path, 0o640);
    await writeFile(path, bytes);
  },
  dispose: async (archive) =>
    rm((archive as FilesystemArchive).root, { recursive: true, force: true }),
});

archiveConformance("memory", {
  create: async () => new MemoryArchive(),
  damage: async (archive, sha256, bytes) => (archive as MemoryArchive).damage(sha256, bytes),
});

const buckets = new WeakMap<S3Archive, FakeS3>();
archiveConformance("S3 (in-process fake)", {
  create: async () => {
    const fake = new FakeS3();
    const archive = new S3Archive(fake, { bucket: "archive", prefix: "test/" });
    buckets.set(archive, fake);
    return archive;
  },
  damage: async (archive, sha256, bytes) => {
    const s3 = archive as S3Archive;
    buckets.get(s3)?.objects.set(s3.keyOf(sha256), bytes.slice());
  },
});

describe("the S3 archive", () => {
  it("writes with a checksum and If-None-Match, under its prefix", async () => {
    const fake = new FakeS3();
    const archive = new S3Archive(fake, { bucket: "archive", prefix: "production/" });
    const { sha256 } = await archive.put(new TextEncoder().encode("UNB+UNOA:3'"));
    expect(archive.keyOf(sha256)).toBe(
      `production/objects/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`,
    );
    expect(fake.calls).toEqual([`putObject ${archive.keyOf(sha256)} if-none-match`]);
    expect([...fake.objects.keys()]).toEqual([archive.keyOf(sha256)]);
  });

  it("reads the body however the client gives it: a web stream, bytes or nothing", async () => {
    const bytes = new TextEncoder().encode("UNZ+1+IC1'");
    const sha256 = (await new MemoryArchive().put(bytes)).sha256;
    const answers: unknown[] = [new Blob([bytes]).stream(), bytes];
    for (const Body of answers) {
      const client = {
        putObject: async () => ({}),
        deleteObject: async () => ({}),
        headObject: async () => ({ ContentLength: bytes.length }),
        getObject: async () => ({ Body }),
      };
      expect(await new S3Archive(client, { bucket: "b" }).get(sha256)).toEqual(bytes);
    }
    const empty = {
      putObject: async () => ({}),
      deleteObject: async () => ({}),
      headObject: async () => ({}),
      getObject: async () => ({}),
    };
    const none = new S3Archive(
      { ...empty, headObject: async () => ({ ContentLength: 0 }) },
      { bucket: "b" },
    );
    await expect(none.get(sha256)).rejects.toThrow("is damaged");
    // A store that says nothing of the size: an answer without an end may be one that was cut.
    await expect(new S3Archive(empty, { bucket: "b" }).get(sha256)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
  });

  const order = new TextEncoder().encode("UNB+UNOA:3+SENDER+RECIPIENT'UNZ+0+1'".repeat(100));
  const s3Error = (name: string, httpStatusCode: number) =>
    Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });

  it("says UNAVAILABLE, with the error of the store, when the store fails", async () => {
    const fake = new FakeS3();
    const archive = new S3Archive(fake, { bucket: "archive" });
    const { sha256 } = await archive.put(order);
    const denied = s3Error("Access Denied", 403);
    fake.before = () => {
      throw denied;
    };
    for (const call of [
      () => archive.put(order),
      () => archive.get(sha256),
      () => archive.stat(sha256),
      () => archive.has(sha256),
      () => archive.remove(sha256),
    ]) {
      const error = await call().catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ArchiveError);
      expect(error).toMatchObject({ code: "UNAVAILABLE", address: sha256, cause: denied });
      expect((error as Error).message).toContain("Access Denied");
    }
  });

  it("does not take a bucket that is not there for a missing object", async () => {
    // A name that is wrong in the configuration: every object would look lost, and retention would
    // note as removed files that are still in the right bucket.
    const fake = new FakeS3();
    fake.before = (call) => {
      // HEAD has no body: S3 says "NotFound" for the bucket as for the key.
      throw call.startsWith("headObject") ? s3Error("NotFound", 404) : s3Error("NoSuchBucket", 404);
    };
    const archive = new S3Archive(fake, { bucket: "misspelt" });
    const sha256 = sha256Of(order);
    await expect(archive.get(sha256)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(archive.put(order)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(archive.remove(sha256)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("tells an answer that was cut from a damaged object", async () => {
    const fake = new FakeS3();
    const archive = new S3Archive(fake, { bucket: "archive" });
    const { sha256 } = await archive.put(order);
    for (const cutAfter of [0, 1, 1000, order.length - 1]) {
      fake.cutAfter = cutAfter;
      await expect(archive.get(sha256), `cut after ${cutAfter}`).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
    }
    fake.cutAfter = Number.POSITIVE_INFINITY;
    expect(await archive.get(sha256)).toEqual(order);
    fake.objects.set(archive.keyOf(sha256), order.slice(0, 1000));
    await expect(archive.get(sha256)).rejects.toMatchObject({ code: "CORRUPTED" });
  });

  it("tells an answer that was cut when the store does not announce its length", async () => {
    const fake = new FakeS3();
    const archive = new S3Archive(fake, { bucket: "archive" });
    const { sha256 } = await archive.put(order);
    const getObject = fake.getObject.bind(fake);
    fake.getObject = async (input) => ({ Body: (await getObject(input)).Body });
    fake.cutAfter = 1000;
    await expect(archive.get(sha256)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    fake.cutAfter = Number.POSITIVE_INFINITY;
    expect(await archive.get(sha256)).toEqual(order);
    fake.objects.set(archive.keyOf(sha256), order.slice(0, 1000));
    await expect(archive.get(sha256)).rejects.toMatchObject({ code: "CORRUPTED" });
  });

  it("waits for a write of the same key in progress, and never writes over what it stores", async () => {
    // 409: another writer holds the key, and may still fail.
    const fake = new FakeS3();
    const archive = new S3Archive(fake, { bucket: "archive" });
    const sha256 = sha256Of(order);
    let refusals = 2;
    fake.before = (call) => {
      if (call.startsWith("putObject") && refusals-- > 0) {
        throw s3Error("ConditionalRequestConflict", 409);
      }
    };
    expect(await archive.put(order)).toMatchObject({ sha256, created: true });
    const key = archive.keyOf(sha256);
    expect(fake.calls).toEqual(Array(3).fill(`putObject ${key} if-none-match`));

    // 412, then the object goes (retention): a conditional write again, not one over whatever is there.
    fake.calls.length = 0;
    let gone = false;
    fake.before = (call) => {
      if (call.startsWith("getObject") && !gone) gone = fake.objects.delete(key);
    };
    expect(await archive.put(order)).toMatchObject({ sha256, created: true });
    expect(fake.calls.filter((call) => call === `putObject ${key}`)).toEqual([]);
    expect(await archive.get(sha256)).toEqual(order);

    // A key that stays contended: said, after a few tries.
    fake.before = () => {
      throw s3Error("ConditionalRequestConflict", 409);
    };
    fake.calls.length = 0;
    await expect(archive.put(order)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(fake.calls).toHaveLength(5);
  });

  it("does not write again over an object it could not check", async () => {
    const fake = new FakeS3();
    const archive = new S3Archive(fake, { bucket: "archive" });
    const { sha256 } = await archive.put(order);
    fake.before = (call) => {
      if (call.startsWith("getObject")) throw s3Error("SlowDown", 503);
    };
    fake.calls.length = 0;
    await expect(archive.put(order)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(fake.calls.filter((call) => call.startsWith("putObject"))).toEqual([
      `putObject ${archive.keyOf(sha256)} if-none-match`,
    ]);
  });

  it("gives bytes of its own, not a view of the client's buffers", async () => {
    // A Node.js stream gives Buffers, often cut from a pool.
    const fake = new FakeS3();
    const archive = new S3Archive(fake, { bucket: "archive" });
    const { sha256 } = await archive.put(order);
    const pooled = Buffer.from(order);
    const client = { ...fake, getObject: async () => ({ Body: pooled }) } as unknown as FakeS3;
    const bytes = await new S3Archive(client, { bucket: "archive" }).get(sha256);
    expect(Buffer.isBuffer(bytes)).toBe(false);
    pooled.fill(0);
    expect(bytes).toEqual(order);
  });

  it("does not make up the size of an object", async () => {
    const silent = { ...new FakeS3(), headObject: async () => ({}) } as unknown as FakeS3;
    await expect(
      new S3Archive(silent, { bucket: "archive" }).stat(sha256Of(order)),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("frees the connection when a reader stops before the end", async () => {
    const closed: string[] = [];
    const web = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(1000)),
      cancel: () => void closed.push("web stream"),
    });
    async function* node() {
      try {
        for (;;) yield new Uint8Array(1000);
      } finally {
        closed.push("Node.js stream");
      }
    }
    for (const Body of [web, node()]) {
      const client = { ...new FakeS3(), getObject: async () => ({ Body }) } as unknown as FakeS3;
      for await (const _ of new S3Archive(client, { bucket: "archive" }).read(sha256Of(order))) {
        break;
      }
    }
    expect(closed).toEqual(["web stream", "Node.js stream"]);
  });
});

describe("the filesystem archive", () => {
  it("lays objects out by address, read-only, and leaves no temporary file", async () => {
    const root = await mkdtemp(join(tmpdir(), "libredi-archive-"));
    try {
      const archive = await FilesystemArchive.open(root);
      const { sha256 } = await archive.put(new TextEncoder().encode("UNB+UNOA:3'"));
      const path = archive.pathOf(sha256);
      expect(path).toBe(join(root, "objects", sha256.slice(0, 2), sha256.slice(2, 4), sha256));
      await expect(writeFile(path, "changed")).rejects.toThrow(/EACCES|EPERM/);
      expect(await readdir(join(root, "tmp"))).toEqual([]);
      async function* failing(): AsyncIterable<Uint8Array> {
        yield new Uint8Array([1, 2, 3]);
        throw new Error("disk unplugged");
      }
      await expect(archive.put(failing())).rejects.toThrow("disk unplugged");
      expect(await readdir(join(root, "tmp"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads a small object into a buffer of its size, a large one by chunks of 1 MiB", async () => {
    const root = await mkdtemp(join(tmpdir(), "libredi-archive-"));
    try {
      const archive = await FilesystemArchive.open(root);
      const small = randomBytes(2000);
      const large = randomBytes(2.5 * 1024 * 1024);
      const { sha256: smallSha } = await archive.put(small);
      const { sha256: largeSha } = await archive.put(large);
      const chunksOf = async (sha256: string) => {
        const chunks: Uint8Array[] = [];
        for await (const chunk of archive.read(sha256)) chunks.push(chunk);
        return chunks;
      };
      // A chunk is a view: what it keeps in memory is the buffer under it.
      const smallChunks = await chunksOf(smallSha);
      expect(smallChunks.map((chunk) => [chunk.length, chunk.buffer.byteLength])).toEqual([
        [2000, 2001],
      ]);
      expect(await archive.get(smallSha)).toEqual(new Uint8Array(small));
      const largeChunks = await chunksOf(largeSha);
      expect(largeChunks.map((chunk) => chunk.length)).toEqual([1048576, 1048576, 524288]);
      expect(Buffer.concat(largeChunks)).toEqual(large);
      // Damaged, longer or shorter than it was: refused all the same.
      for (const bytes of [Buffer.concat([large, Buffer.from("x")]), large.subarray(1), small]) {
        const path = archive.pathOf(largeSha);
        await chmod(path, 0o640);
        await writeFile(path, bytes);
        await expect(chunksOf(largeSha)).rejects.toThrow(`Object ${largeSha} is damaged`);
        await expect(archive.get(largeSha)).rejects.toThrow(`Object ${largeSha} is damaged`);
      }
      // A write of the right bytes repairs it, after reading the damaged copy.
      expect((await archive.put(large)).created).toBe(false);
      expect(Buffer.from(await archive.get(largeSha))).toEqual(large);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("removes the temporary files of an interrupted process, and only old ones", async () => {
    const root = await mkdtemp(join(tmpdir(), "libredi-archive-"));
    try {
      const archive = await FilesystemArchive.open(root);
      const old = join(root, "tmp", "a.part");
      await writeFile(old, "half");
      const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await utimes(old, past, past);
      await writeFile(join(root, "tmp", "b.part"), "in progress");
      expect(await archive.removeLeftovers()).toBe(1);
      expect(await readdir(join(root, "tmp"))).toEqual(["b.part"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
