import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Archive, ArchiveError, sha256Of } from "@libredi/archive";
import { afterAll, describe, expect, it } from "vitest";
import {
  ArchiveUnavailableError,
  directoryArchive,
  InputTooLargeError,
  readInput,
  storeOutput,
} from "./archive.ts";
import { archiveWith, memoryArchive } from "./testing.ts";

const root = mkdtempSync(join(tmpdir(), "libredi-translator-archive-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const bytes = (text: string) => new TextEncoder().encode(text);
// SHA-256 of the empty file. Its path is written out below, as the other services compute it.
const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

describe("directoryArchive", () => {
  it("is the shared archive: the layout of @libredi/archive, opened at the first call", async () => {
    const dir = join(root, "shared");
    const archive = directoryArchive(dir);
    // Nothing is created until the archive is used: a replica starts without its volume.
    expect(existsSync(dir)).toBe(false);

    expect(await archive.put(new Uint8Array())).toMatchObject({ sha256: EMPTY, size: 0 });
    // The path of a known object, written out and not computed: the connectors and the other
    // services look for it there.
    const path = join(dir, "objects", "e3", "b0", EMPTY);
    expect(statSync(path).mode & 0o777).toBe(0o440);
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
    expect(await archive.get(EMPTY)).toEqual(new Uint8Array());
    expect(await archive.has(EMPTY)).toBe(true);
    expect(await archive.stat(EMPTY)).toEqual({ size: 0 });
  });

  it("reads a file that another service wrote, in the same directory", async () => {
    const dir = join(root, "two-writers");
    const written = await directoryArchive(dir).put(bytes("written by the api"));
    const chunks: Uint8Array[] = [];
    for await (const chunk of directoryArchive(dir).read(written.sha256)) chunks.push(chunk);
    expect(new TextDecoder().decode(chunks[0])).toBe("written by the api");
  });

  it("opens again after a failure to open, when the volume is there at last", async () => {
    // A file where the archive needs its directory: the volume is not there.
    const blocker = join(root, "blocker");
    writeFileSync(blocker, "not a directory");
    const archive = directoryArchive(join(blocker, "archive"));
    const unavailable = { code: "UNAVAILABLE", cause: { code: "ENOTDIR" } };
    await expect(archive.put(bytes("x"))).rejects.toMatchObject(unavailable);
    await expect(archive.get(EMPTY)).rejects.toMatchObject(unavailable);

    rmSync(blocker);
    mkdirSync(blocker);
    expect((await archive.put(bytes("x"))).sha256).toBe(sha256Of(bytes("x")));
  });
});

describe("readInput", () => {
  it("gives the bytes of a file, whatever the number of chunks", async () => {
    const archive = memoryArchive();
    const { sha256 } = await archive.put(bytes("12345"));
    expect(await readInput(archive, sha256, 100)).toEqual(bytes("12345"));
    const chunked = archiveWith({
      async *read() {
        yield bytes("123");
        yield bytes("45");
      },
    });
    expect(await readInput(chunked, sha256, 5)).toEqual(bytes("12345"));
  });

  it("refuses a file above the limit without reading it all", async () => {
    let chunksRead = 0;
    const endless = archiveWith({
      async *read() {
        for (;;) {
          chunksRead += 1;
          yield new Uint8Array(1024);
        }
      },
    });
    await expect(readInput(endless, EMPTY, 4096)).rejects.toBeInstanceOf(InputTooLargeError);
    // 4 chunks fit, the fifth is refused: the stream is not drained.
    expect(chunksRead).toBe(5);
    await expect(readInput(endless, EMPTY, 4096)).rejects.toMatchObject({ limit: 4096 });
  });

  it("lets the errors of the archive through, and says unavailable for anything else", async () => {
    const archive = memoryArchive();
    await expect(readInput(archive, "0".repeat(64), 100)).rejects.toMatchObject({
      name: "ArchiveError",
      code: "NOT_FOUND",
    });
    await expect(readInput(archive, "not an address", 100)).rejects.toBeInstanceOf(ArchiveError);

    const failing = archiveWith({
      // biome-ignore lint/correctness/useYield: it fails before it gives a byte
      async *read() {
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      },
    });
    const error = await readInput(failing, EMPTY, 100).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ArchiveUnavailableError);
    expect((error as Error).cause).toMatchObject({ code: "EIO" });
  });

  it("says unavailable when the archive itself says so", async () => {
    const gone = archiveWith({
      // biome-ignore lint/correctness/useYield: it fails before it gives a byte
      async *read() {
        throw new ArchiveError("UNAVAILABLE", "the volume is not there");
      },
      put: () => Promise.reject(new ArchiveError("UNAVAILABLE", "the disk is full")),
    });
    await expect(readInput(gone, EMPTY, 100)).rejects.toBeInstanceOf(ArchiveUnavailableError);
    await expect(storeOutput(gone, bytes("{}"))).rejects.toBeInstanceOf(ArchiveUnavailableError);
  });

  it("says CORRUPTED for a file that was damaged on the disk", async () => {
    const dir = join(root, "damaged");
    const archive = directoryArchive(dir);
    const { sha256 } = await archive.put(bytes("a file that will be damaged"));
    const path = join(dir, "objects", sha256.slice(0, 2), sha256.slice(2, 4), sha256);
    rmSync(path);
    writeFileSync(path, "something else");
    await expect(readInput(archive, sha256, 1000)).rejects.toMatchObject({ code: "CORRUPTED" });
  });
});

describe("storeOutput", () => {
  it("gives the reference of the file, and the same one for the same bytes", async () => {
    const archive: Archive = memoryArchive();
    const first = await storeOutput(archive, bytes("{}"));
    // What the service answers with: the address and the size, not what the archive tells itself.
    expect(first).toEqual({ sha256: sha256Of(bytes("{}")), size: 2 });
    expect(await storeOutput(archive, bytes("{}"))).toEqual(first);
  });

  it("says unavailable when the archive cannot write", async () => {
    const full = archiveWith({
      put: () => Promise.reject(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" })),
    });
    await expect(storeOutput(full, bytes("{}"))).rejects.toBeInstanceOf(ArchiveUnavailableError);
  });
});
