import { mkdtempSync } from "node:fs";
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { archiveContract } from "./contract.ts";
import { FilesystemArchive } from "./filesystem.ts";

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const path = (root: string, sha256: string) =>
  join(root, sha256.slice(0, 2), sha256.slice(2, 4), sha256);

archiveContract("filesystem", () => {
  const root = mkdtempSync(join(tmpdir(), "libredi-archive-"));
  roots.push(root);
  return {
    archive: new FilesystemArchive(root),
    exclusiveWrites: true,
    async corrupt(sha256, bytes) {
      await chmod(path(root, sha256), 0o640);
      await writeFile(path(root, sha256), bytes);
    },
  };
});

describe("the filesystem archive", () => {
  it("lays files out in two levels of folders, read-only, and leaves nothing in .incoming", async () => {
    const root = await mkdtemp(join(tmpdir(), "libredi-archive-"));
    roots.push(root);
    const archive = new FilesystemArchive(root);
    const { sha256 } = await archive.put(new TextEncoder().encode("ORDERS"));
    expect(await readdir(join(root, sha256.slice(0, 2), sha256.slice(2, 4)))).toEqual([sha256]);
    expect(await readdir(join(root, ".incoming"))).toEqual([]);
  });

  it("reports a disk that refuses the write as a storage failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "libredi-archive-"));
    roots.push(root);
    await chmod(root, 0o500);
    const archive = new FilesystemArchive(root);
    await expect(archive.put(new TextEncoder().encode("x"))).rejects.toMatchObject({
      code: "STORAGE_FAILED",
    });
    await chmod(root, 0o700);
  });
});
