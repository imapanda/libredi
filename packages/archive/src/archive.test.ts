import { chmod, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
    await expect(new S3Archive(empty, { bucket: "b" }).get(sha256)).rejects.toThrow("is damaged");
  });

  it("passes on the errors of the store it does not know", async () => {
    const failing = {
      putObject: async () => {
        throw Object.assign(new Error("Access Denied"), { $metadata: { httpStatusCode: 403 } });
      },
      headObject: async () => ({}),
      getObject: async () => ({}),
      deleteObject: async () => ({}),
    };
    await expect(new S3Archive(failing, { bucket: "b" }).put(new Uint8Array([1]))).rejects.toThrow(
      "Access Denied",
    );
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
