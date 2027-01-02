import { chmod, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveError, FilesystemArchive, storageFault } from "@libredi/archive";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { folderArchive } from "./archive.ts";

/* The archive of the jobs on a real folder, while the folder goes away (docs/failure-modes.md). */

const bytes = new TextEncoder().encode("UNB+UNOC:3+A:14+B:14+261201:0100+REF1'");
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "libredi-folder-archive-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("the archive folder of the worker", () => {
  it("is unavailable, and has lost no file, while its volume is not mounted", async () => {
    const folder = join(root, "archive");
    const archive = await folderArchive(folder);
    const sha256 = await archive.put(bytes);
    const away = join(root, "volume");
    await rename(folder, away);
    const unavailable = { name: "ArchiveUnavailable", code: "ARCHIVE_EMPTY" };
    await expect(archive.get(sha256)).rejects.toMatchObject(unavailable);
    // The empty folder a service finds, or makes, where the volume should be.
    await folderArchive(folder);
    await expect(archive.get(sha256)).rejects.toMatchObject(unavailable);
    await rm(folder, { recursive: true });
    await rename(away, folder);
    await expect(archive.get(sha256)).resolves.toEqual(bytes);
  });

  it("is as unavailable when the archive itself says that its folder is gone", async () => {
    const archive = await folderArchive(root);
    const gone = new ArchiveError("UNAVAILABLE" as "NOT_FOUND", "the archive could not read");
    const cause = Object.assign(new Error("no such file"), { code: "ENOENT", syscall: "open" });
    const get = vi
      .spyOn(FilesystemArchive.prototype, "get")
      .mockRejectedValue(Object.assign(gone, { cause }));
    try {
      await expect(archive.get("a".repeat(64))).rejects.toMatchObject({
        name: "ArchiveUnavailable",
        code: "ARCHIVE_EMPTY",
      });
    } finally {
      get.mockRestore();
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    "tells one file that cannot be read from a disk that gives none",
    async () => {
      const archive = await folderArchive(root);
      const files = await FilesystemArchive.open(root);
      const one = await archive.put(bytes);
      const other = await archive.put(new TextEncoder().encode("UNZ+0+REF1'"));
      // Restored with another owner, or on a bad sector: the others can be read.
      await chmod(files.pathOf(one), 0o000);
      await expect(archive.get(one)).rejects.toMatchObject({
        name: "ArchiveError",
        code: "CORRUPTED",
        message: expect.stringContaining("EACCES"),
      });
      await expect(archive.get(other)).resolves.toBeDefined();
      // None can: that is the disk, or the user the service runs as.
      await chmod(files.pathOf(other), 0o000);
      const error = await archive.get(one).catch((caught: unknown) => caught);
      expect(storageFault(error)).toBe("EACCES");
    },
  );

  it("says that a file is missing when it holds others", async () => {
    const archive = await folderArchive(root);
    await archive.put(bytes);
    const error = await archive.get("a".repeat(64)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ArchiveError);
    expect(error).toMatchObject({ code: "NOT_FOUND" });
  });
});
