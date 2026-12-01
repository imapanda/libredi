import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
// SHA-256 of the empty file. Its path is written out below, as the other services compute it.
const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
// The layout shared with `@libredi/archive` and the Go connectors, which the three must keep:
// `objects/<digits 1-2>/<digits 3-4>/<sha256>`, and `tmp/` for the writes in progress.
const OBJECT_OF_EMPTY = join("objects", "e3", "b0", EMPTY);
const objectPath = (archiveRoot: string, sha256: string) =>
  join(archiveRoot, "objects", sha256.slice(0, 2), sha256.slice(2, 4), sha256);

describe("createFileArchive", () => {
  const archive = createFileArchive(join(root, "a"));

  it("names a file by the SHA-256 of its bytes and gives it back", async () => {
    expect(sha256Of(bytes("abc"))).toBe(ABC);
    expect(await archive.put(bytes("abc"))).toEqual({ sha256: ABC, size: 3 });
    expect(await archive.get(ABC, 100)).toEqual(bytes("abc"));
  });

  it("keeps a file where the other services look for it, read-only, with no temporary left", async () => {
    // The path of a known object, written out and not computed: if it moves, the other services
    // no longer find what this one wrote.
    expect(await archive.put(new Uint8Array())).toEqual({ sha256: EMPTY, size: 0 });
    expect(readFileSync(join(root, "a", OBJECT_OF_EMPTY))).toEqual(Buffer.alloc(0));
    expect(statSync(join(root, "a", OBJECT_OF_EMPTY)).mode & 0o777).toBe(0o440);
    expect(readdirSync(join(root, "a", "tmp"))).toEqual([]);
    expect(readdirSync(join(root, "a")).sort()).toEqual(["objects", "tmp"]);
    expect(await archive.get(EMPTY, 100)).toEqual(new Uint8Array());
  });

  it("reads a file that the shared archive wrote", async () => {
    // A file placed as `@libredi/archive` and the connectors place it, not written by this driver.
    const shared = join(root, "shared");
    const name = sha256Of(bytes("written by another service"));
    mkdirSync(join(shared, "objects", name.slice(0, 2), name.slice(2, 4)), { recursive: true });
    writeFileSync(objectPath(shared, name), "written by another service", { mode: 0o440 });
    expect(await createFileArchive(shared).get(name, 100)).toEqual(
      bytes("written by another service"),
    );
  });

  it("takes the same bytes again without a change, and leaves nothing behind", async () => {
    const path = objectPath(join(root, "a"), ABC);
    const before = statSync(path);
    expect(await archive.put(bytes("abc"))).toEqual({ sha256: ABC, size: 3 });
    const after = statSync(path);
    // The same file, not a copy that replaced it.
    expect(after.ino).toBe(before.ino);
    expect(readdirSync(join(root, "a", "tmp"))).toEqual([]);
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
    writeFileSync(objectPath(join(root, "a"), name), "not what it was");
    await expect(archive.get(name, 100)).rejects.toBeInstanceOf(ArchiveCorruptedError);
  });

  it("reports an archive that fails as unavailable, whether it reads or writes", async () => {
    // A file where the archive expects its directory.
    const broken = createFileArchive(objectPath(join(root, "a"), ABC));
    await expect(broken.get(ABC, 100)).rejects.toBeInstanceOf(ArchiveUnavailableError);
    await expect(broken.put(bytes("x"))).rejects.toBeInstanceOf(ArchiveUnavailableError);
  });

  it("repairs a file that was cut short when the same bytes come again", async () => {
    const whole = bytes("a file that will be cut short");
    const { sha256 } = await archive.put(whole);
    const path = objectPath(join(root, "a"), sha256);
    chmodSync(path, 0o640);
    writeFileSync(path, "a file");
    await expect(archive.get(sha256, 100)).rejects.toBeInstanceOf(ArchiveCorruptedError);
    await archive.put(whole);
    expect(await archive.get(sha256, 100)).toEqual(whole);
    expect(statSync(path).mode & 0o777).toBe(0o440);
    expect(readdirSync(join(root, "a", "tmp"))).toEqual([]);
  });

  it("lets several writers of the same bytes agree", async () => {
    const same = bytes("written by several replicas at once");
    const results = await Promise.all(Array.from({ length: 8 }, () => archive.put(same)));
    expect(new Set(results.map((reference) => reference.sha256)).size).toBe(1);
    expect(await archive.get(results[0]?.sha256 ?? "", 1000)).toEqual(same);
    expect(readdirSync(join(root, "a", "tmp"))).toEqual([]);
    expect(existsSync(objectPath(join(root, "a"), results[0]?.sha256 ?? ""))).toBe(true);
  });
});
