import { chmod, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { archiveConformance } from "./conformance.ts";
import { FilesystemArchive } from "./filesystem.ts";
import { MemoryArchive } from "./memory.ts";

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
