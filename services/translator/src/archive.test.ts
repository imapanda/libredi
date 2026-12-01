import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  ArchiveCorruptedError,
  ArchiveTooLargeError,
  ArchiveUnavailableError,
  createFileArchive,
  sha256Of,
} from "./archive.ts";

const root = mkdtempSync(join(tmpdir(), "libredi-archive-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const bytes = (text: string) => new TextEncoder().encode(text);
// SHA-256 of "abc", from FIPS 180-2: the name is the hash, nothing else.
const ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
// The directory of a file is the first two digits of its name.
const SHARD = join("objects", ABC.slice(0, 2), ABC.slice(2, 4));

describe("createFileArchive", () => {
  const archive = createFileArchive(join(root, "a"));

  it("names a file by the SHA-256 of its bytes and gives it back", async () => {
    expect(sha256Of(bytes("abc"))).toBe(ABC);
    expect(await archive.put(bytes("abc"))).toEqual({ sha256: ABC, size: 3 });
    expect(await archive.get(ABC, 100)).toEqual(bytes("abc"));
    expect(readFileSync(join(root, "a", SHARD, ABC), "utf8")).toBe("abc");
  });

  it("takes the same bytes again without a change, and leaves nothing behind", async () => {
    const before = readdirSync(join(root, "a", SHARD));
    expect(await archive.put(bytes("abc"))).toEqual({ sha256: ABC, size: 3 });
    expect(readdirSync(join(root, "a", SHARD))).toEqual(before);
  });

  it("says there is no file when there is none", async () => {
    expect(await archive.get("0".repeat(64), 100)).toBeUndefined();
  });

  it("refuses to give back a file that is larger than the limit", async () => {
    await expect(archive.get(ABC, 2)).rejects.toBeInstanceOf(ArchiveTooLargeError);
    expect(await archive.get(ABC, 3)).toEqual(bytes("abc"));
  });

  it("checks the bytes against the name when it reads", async () => {
    const name = sha256Of(bytes("damaged"));
    mkdirSync(join(root, "a", "objects", name.slice(0, 2), name.slice(2, 4)), { recursive: true });
    writeFileSync(
      join(root, "a", "objects", name.slice(0, 2), name.slice(2, 4), name),
      "not what it was",
    );
    await expect(archive.get(name, 100)).rejects.toBeInstanceOf(ArchiveCorruptedError);
  });

  it("reports an archive that fails as unavailable, whether it reads or writes", async () => {
    // A file where the archive expects its directory.
    const broken = createFileArchive(join(root, "a", SHARD, ABC));
    await expect(broken.get(ABC, 100)).rejects.toBeInstanceOf(ArchiveUnavailableError);
    await expect(broken.put(bytes("x"))).rejects.toBeInstanceOf(ArchiveUnavailableError);
  });

  it("repairs a file that was cut short when the same bytes come again", async () => {
    const whole = bytes("a file that will be cut short");
    const { sha256 } = await archive.put(whole);
    const path = join(root, "a", "objects", sha256.slice(0, 2), sha256.slice(2, 4), sha256);
    writeFileSync(path, "a file");
    await expect(archive.get(sha256, 100)).rejects.toBeInstanceOf(ArchiveCorruptedError);
    await archive.put(whole);
    expect(await archive.get(sha256, 100)).toEqual(whole);
  });

  it("lets several writers of the same bytes agree", async () => {
    const same = bytes("written by several replicas at once");
    const results = await Promise.all(Array.from({ length: 8 }, () => archive.put(same)));
    expect(new Set(results.map((reference) => reference.sha256)).size).toBe(1);
    expect(await archive.get(results[0]?.sha256 ?? "", 1000)).toEqual(same);
    const directory = join(
      root,
      "a",
      "objects",
      (results[0]?.sha256 ?? "").slice(0, 2),
      (results[0]?.sha256 ?? "").slice(2, 4),
    );
    expect(readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
