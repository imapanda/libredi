import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveError } from "@libredi/archive";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

  it("says that a file is missing when it holds others", async () => {
    const archive = await folderArchive(root);
    await archive.put(bytes);
    const error = await archive.get("a".repeat(64)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ArchiveError);
    expect(error).toMatchObject({ code: "NOT_FOUND" });
  });
});
