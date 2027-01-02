// The archive against contracts/archive/vectors.json, which the Go connectors are checked against
// too (services/connectors/internal/archive): the two write and read the same files.
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import vectors from "../../../contracts/archive/vectors.json" with { type: "json" };
import type { Archive } from "./archive.ts";
import { FakeS3 } from "./fake-s3.ts";
import { FilesystemArchive } from "./filesystem.ts";
import { S3Archive } from "./s3.ts";

interface Content {
  size: number;
  utf8?: string;
  base64?: string;
  repeat?: string;
}

/** The bytes of a vector: text, base64, or a pattern repeated and cut. */
function bytesOf(content: Content): Buffer {
  const pattern = Buffer.from(content.repeat ?? "", "base64");
  const bytes =
    content.utf8 !== undefined
      ? Buffer.from(content.utf8)
      : content.base64 !== undefined
        ? Buffer.from(content.base64, "base64")
        : Buffer.alloc(content.size, pattern);
  expect(bytes.length).toBe(content.size);
  return bytes;
}

const objects: readonly (Content & { name: string; sha256: string; path: string })[] =
  vectors.objects;
const damaged: readonly (Content & { name: string; of: string })[] = vectors.damaged;

async function collect(archive: Archive, sha256: string) {
  const chunks: Uint8Array[] = [];
  const error = await (async () => {
    for await (const chunk of archive.read(sha256)) chunks.push(chunk);
  })().catch((thrown: unknown) => thrown);
  return { bytes: Buffer.concat(chunks), error };
}

describe("the vectors of contracts/archive, in a folder", () => {
  let root: string;
  let archive: FilesystemArchive;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "libredi-archive-"));
    archive = await FilesystemArchive.open(root);
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  /** Puts a file where an archive has an object, without the archive. */
  const lay = async (path: string, bytes: Uint8Array) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), bytes);
    await chmod(join(root, path), 0o440);
  };

  it("are stored where the contract says, and nothing else is", async () => {
    for (const object of objects) {
      const bytes = bytesOf(object);
      const stored = await archive.put(bytes);
      expect(stored, object.name).toEqual({
        sha256: object.sha256,
        size: object.size,
        created: true,
      });
      expect((await readFile(join(root, object.path))).equals(bytes), object.name).toBe(true);
      expect((await stat(join(root, object.path))).mode & 0o7777, object.name).toBe(0o440);
    }
    const files = (await readdir(root, { recursive: true, withFileTypes: true }))
      .filter((entry) => !entry.isDirectory())
      .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
    expect(files.sort()).toEqual(objects.map((object) => object.path).sort());
  });

  it("are read when another service stored them", async () => {
    for (const object of objects) {
      await lay(object.path, bytesOf(object));
      expect(await archive.stat(object.sha256), object.name).toEqual({ size: object.size });
      const { bytes, error } = await collect(archive, object.sha256);
      expect(error, object.name).toBeUndefined();
      expect(bytes.equals(bytesOf(object)), object.name).toBe(true);
    }
  });

  it.each(damaged)("refuses, then repairs: $name", async (vector) => {
    const object = objects.find(({ sha256 }) => sha256 === vector.of);
    if (!object) throw new Error(`no object ${vector.of} in the vectors`);
    await lay(object.path, bytesOf(vector));
    await expect(archive.get(object.sha256)).rejects.toMatchObject({ code: "CORRUPTED" });
    const { bytes, error } = await collect(archive, object.sha256);
    expect(error).toMatchObject({ code: "CORRUPTED", address: object.sha256 });
    expect(bytes.length === 0 || bytes.length < vector.size).toBe(true);
    expect((await archive.put(bytesOf(object))).created).toBe(false);
    expect((await readFile(join(root, object.path))).equals(bytesOf(object))).toBe(true);
  });

  it("refuses an address that is not one, before it makes a path of it", async () => {
    for (const address of vectors.invalidAddresses) {
      const expected = { code: "INVALID_ADDRESS" };
      await expect(archive.get(address), address).rejects.toMatchObject(expected);
      await expect(archive.stat(address), address).rejects.toMatchObject(expected);
      await expect(archive.remove(address), address).rejects.toMatchObject(expected);
      await expect(
        archive.put(new Uint8Array(1), { expectedSha256: address }),
        address,
      ).rejects.toMatchObject(expected);
      expect(() => archive.pathOf(address), address).toThrow("is not an archive address");
    }
    expect((await readdir(root, { recursive: true })).sort()).toEqual(["objects", "tmp"]);
  });
});

describe("the vectors of contracts/archive, in a bucket", () => {
  it("are stored and read at the same paths, and refused when damaged", async () => {
    const bucket = new FakeS3();
    const archive = new S3Archive(bucket, { bucket: "archive", prefix: "production/" });
    for (const object of objects) {
      await archive.put(bytesOf(object));
      const stored = bucket.objects.get(`production/${object.path}`);
      expect(stored && bytesOf(object).equals(stored), object.name).toBe(true);
      const { bytes, error } = await collect(archive, object.sha256);
      expect(error, object.name).toBeUndefined();
      expect(bytes.equals(bytesOf(object)), object.name).toBe(true);
    }
    expect(bucket.objects.size).toBe(objects.length);
    for (const vector of damaged) {
      bucket.objects.set(archive.keyOf(vector.of), bytesOf(vector));
      const { bytes, error } = await collect(archive, vector.of);
      expect(error, vector.name).toMatchObject({ code: "CORRUPTED" });
      expect(bytes.length === 0 || bytes.length < vector.size, vector.name).toBe(true);
    }
  });
});
