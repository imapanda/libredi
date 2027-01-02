// What is left of the archive when its process, its system or its disk stops at any step of a write.
// The disk is a model (crash-disk.ts) that forgets what was not flushed, so that every step is
// tried, and every fate of what was in flight, the same way each time.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ArchiveError, type Sha256 } from "./archive.ts";
import { CrashDisk, type Fate, fates, Stopped } from "./crash-disk.ts";
import { FilesystemArchive } from "./filesystem.ts";

const mounted = vi.hoisted(() => ({ disk: undefined as unknown as CrashDisk }));
vi.mock("node:fs/promises", () => ({
  mkdir: (path: string, options: { recursive: boolean }) => mounted.disk.mkdir(path, options),
  open: (path: string, flags: string | number) => mounted.disk.open(path, flags),
  link: (from: string, to: string) => mounted.disk.link(from, to),
  rename: (from: string, to: string) => mounted.disk.rename(from, to),
  unlink: (path: string) => mounted.disk.unlink(path),
  stat: (path: string) => mounted.disk.stat(path),
  lstat: (path: string) => mounted.disk.lstat(path),
  utimes: (path: string, accessed: Date, modified: Date) =>
    mounted.disk.utimes(path, accessed, modified),
  readdir: (path: string) => mounted.disk.readdir(path),
}));

const ROOT = "/archive";
const hex = (bytes: Uint8Array): Sha256 => createHash("sha256").update(bytes).digest("hex");
const ORDER = Buffer.from("UNB+UNOA:3+SENDER+RECIPIENT'UNZ+0+1'".repeat(4));
const OTHER = Buffer.from("another file");
/** A content whose object goes to the folder of ORDER's. */
const NEIGHBOUR = (() => {
  for (let i = 0; ; i++) {
    const bytes = Buffer.from(`neighbour ${i}`);
    if (hex(bytes).slice(0, 4) === hex(ORDER).slice(0, 4)) return bytes;
  }
})();
const NOTHING_KEPT: Fate = () => false;
const ALL_KEPT: Fate = () => true;
/** Every fate worth trying: the worst, the best, and thirty in between. */
const FATES: readonly (readonly [string, () => Fate])[] = [
  ["nothing unflushed is kept", () => NOTHING_KEPT],
  ["everything is kept", () => ALL_KEPT],
  ...Array.from({ length: 30 }, (_, seed) => [`fate ${seed}`, () => fates(seed)] as const),
];

/** The objects of a disk, by path: each must be whole, whatever happened. */
function partialObjects(disk: CrashDisk): string[] {
  return [...disk.files(`${ROOT}/objects`)]
    .filter(([path, bytes]) => !path.endsWith(`/${hex(bytes)}`))
    .map(([path, bytes]) => `${path} holds ${bytes.length} bytes of something else`);
}

const mount = (disk: CrashDisk): CrashDisk => {
  mounted.disk = disk;
  return disk;
};

/** A disk with the folder of an archive that no service has opened yet, as an installation leaves it. */
async function installed(): Promise<CrashDisk> {
  const disk = new CrashDisk();
  await disk.mkdir(ROOT, { recursive: true });
  return disk.afterPowerCut(ALL_KEPT);
}

/** An archive that was there before, closed in good order, with its folders on the disk. */
async function existing(...contents: Uint8Array[]): Promise<CrashDisk> {
  const disk = mount(await installed());
  const archive = await FilesystemArchive.open(ROOT);
  for (const content of contents) await archive.put(content);
  return disk.afterPowerCut(ALL_KEPT);
}

interface Scenario {
  name: string;
  disk(): Promise<CrashDisk>;
  /** Does its work, and notes what it was told was stored as soon as it is told. */
  run(stored: Uint8Array[]): Promise<unknown>;
}

const put = async (archive: FilesystemArchive, bytes: Uint8Array, stored: Uint8Array[]) => {
  await archive.put(bytes);
  stored.push(bytes);
};

const scenarios: Scenario[] = [
  {
    name: "the first object of a new archive",
    disk: installed,
    run: async (stored) => put(await FilesystemArchive.open(ROOT), ORDER, stored),
  },
  {
    name: "an object in a new folder of an archive",
    disk: () => existing(OTHER),
    run: async (stored) => put(await FilesystemArchive.open(ROOT), ORDER, stored),
  },
  {
    name: "bytes that are already there",
    disk: () => existing(ORDER),
    run: async (stored) => put(await FilesystemArchive.open(ROOT), ORDER, stored),
  },
  {
    name: "a stream of bytes that are already there",
    disk: () => existing(ORDER),
    run: async (stored) => {
      const archive = await FilesystemArchive.open(ROOT);
      async function* chunks() {
        yield ORDER;
      }
      await archive.put(chunks());
      stored.push(ORDER);
    },
  },
  {
    name: "the second object of a folder, by the same process",
    disk: installed,
    run: async (stored) => {
      const archive = await FilesystemArchive.open(ROOT);
      await put(archive, NEIGHBOUR, stored);
      await put(archive, ORDER, stored);
    },
  },
  {
    name: "two writers of the same bytes at once",
    disk: installed,
    run: async (stored) => {
      const [one, two] = [await FilesystemArchive.open(ROOT), await FilesystemArchive.open(ROOT)];
      await Promise.all([put(one, ORDER, stored), put(two, ORDER, stored)]);
    },
  },
  {
    name: "a stream of chunks, each written in several times",
    disk: async () => {
      const disk = await installed();
      disk.largestWrite = 7;
      return disk;
    },
    run: async (stored) => {
      const archive = await FilesystemArchive.open(ROOT);
      async function* chunks() {
        for (let at = 0; at < 60; at += 20) yield ORDER.subarray(at, at + 20);
      }
      await archive.put(chunks());
      stored.push(ORDER.subarray(0, 60));
    },
  },
];

/** Runs a scenario whose process stops at a step; false when it ended before that step. */
async function stoppedAt(scenario: Scenario, disk: CrashDisk, step: number, stored: Uint8Array[]) {
  mount(disk).stopAt = step;
  const outcome = await scenario.run(stored).then(
    () => undefined,
    (error: unknown) => error,
  );
  const reached = disk.steps.length >= step;
  if (outcome !== undefined && !reached) throw outcome;
  return reached;
}

beforeEach(async () => {
  mount(await installed());
});

describe.each(scenarios)("$name", (scenario) => {
  it("is whole or absent after a power cut at any step, and there once it was acknowledged", async () => {
    let steps = 0;
    for (let step = 1; ; step++) {
      const disk = await scenario.disk();
      const stored: Uint8Array[] = [];
      const reached = await stoppedAt(scenario, disk, step, stored);
      for (const [name, fate] of FATES) {
        const after = mount(disk.afterPowerCut(fate()));
        const when = `power cut at step ${step} (${disk.steps.at(-1)}), ${name}`;
        expect(partialObjects(after), when).toEqual([]);
        const archive = await FilesystemArchive.open(ROOT);
        for (const bytes of stored) {
          expect(await archive.has(hex(bytes)), `${when}: acknowledged, then lost`).toBe(true);
        }
        // And the archive goes on: the bytes are sent again, and read.
        await archive.put(ORDER);
        expect(Buffer.from(await archive.get(hex(ORDER))), when).toEqual(ORDER);
      }
      if (!reached) break;
      steps = step;
    }
    expect(steps).toBeGreaterThan(5);
  });

  it("is safe with the next writer when the first one is killed at any step", async () => {
    for (let step = 1; ; step++) {
      const disk = await scenario.disk();
      const reached = await stoppedAt(scenario, disk, step, []);
      const when = `killed at step ${step} (${disk.steps.at(-1)})`;
      // Only the process stopped: what it did is there for the next one, flushed or not.
      disk.restart();
      expect(partialObjects(disk), when).toEqual([]);
      await (await FilesystemArchive.open(ROOT)).put(ORDER);
      const after = mount(disk.afterPowerCut(NOTHING_KEPT));
      const archive = await FilesystemArchive.open(ROOT);
      expect(await archive.has(hex(ORDER)), `${when}: acknowledged, then lost`).toBe(true);
      expect(partialObjects(after), when).toEqual([]);
      if (!reached) break;
    }
  });

  it.each(["EIO", "ENOSPC"])("says so when the disk fails at any step (%s)", async (code) => {
    let failures = 0;
    for (let step = 1; ; step++) {
      const disk = mount(await scenario.disk());
      disk.fault = { step, code };
      const stored: Uint8Array[] = [];
      const error = await scenario.run(stored).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      const when = `${code} at step ${step} (${disk.steps[step - 1]})`;
      const reached = disk.steps.length >= step;
      if (error !== undefined) {
        failures++;
        expect(error, when).toBeInstanceOf(ArchiveError);
        expect(error, when).toMatchObject({ code: "UNAVAILABLE", cause: { code } });
      }
      expect(partialObjects(disk), when).toEqual([]);
      // What was acknowledged in spite of the failure is as safe as the rest.
      mount(disk.afterPowerCut(NOTHING_KEPT));
      const archive = await FilesystemArchive.open(ROOT);
      for (const bytes of stored) {
        expect(await archive.has(hex(bytes)), `${when}: acknowledged, then lost`).toBe(true);
      }
      if (!reached) break;
    }
    expect(failures).toBeGreaterThan(5);
  });
});

describe("the filesystem archive on a disk that fails", () => {
  it("stores nothing when the file system says it took bytes that it did not", async () => {
    const disk = await existing(OTHER);
    mount(disk);
    const archive = await FilesystemArchive.open(ROOT);
    disk.restart();
    await archive.put(Buffer.from("find the write"));
    const write = disk.steps.findIndex((step) => step.startsWith("write")) + 1;
    expect(write).toBeGreaterThan(0);

    disk.restart();
    disk.fault = { step: write, lies: true };
    await expect(archive.put(ORDER)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(partialObjects(disk)).toEqual([]);
    expect(await archive.has(hex(ORDER))).toBe(false);
    expect([...disk.files(`${ROOT}/tmp`)]).toEqual([]);
  });

  it("stores nothing when the bytes change in memory while they are written", async () => {
    // A caller that reuses its buffer too early: what was hashed is not what was written.
    const archive = await FilesystemArchive.open(ROOT);
    const buffer = Buffer.from(ORDER);
    mounted.disk.onStep = (step) => {
      if (step.startsWith("write")) buffer.fill(0);
    };
    await expect(archive.put(buffer)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect([...mounted.disk.files(ROOT)]).toEqual([]);
  });

  it("stores in an archive that was emptied by hand as in a new one", async () => {
    const archive = await FilesystemArchive.open(ROOT);
    await archive.put(ORDER);
    const disk = mount(await installed()); // the same place, without the folders it had flushed
    await FilesystemArchive.open(ROOT);
    await archive.put(ORDER);
    mount(disk.afterPowerCut(NOTHING_KEPT));
    expect(await (await FilesystemArchive.open(ROOT)).has(hex(ORDER))).toBe(true);
  });

  it("says that an object is damaged even when its file cannot be closed", async () => {
    const disk = mount(await existing(ORDER));
    const path = `${ROOT}/objects/${hex(ORDER).slice(0, 2)}/${hex(ORDER).slice(2, 4)}/${hex(ORDER)}`;
    disk.damage(path, OTHER);
    const archive = await FilesystemArchive.open(ROOT);
    disk.restart();
    await archive.get(hex(ORDER)).catch(() => undefined);
    const close = disk.steps.findIndex((step) => step.startsWith("close")) + 1;
    disk.restart();
    disk.fault = { step: close, code: "EIO" };
    await expect(archive.get(hex(ORDER))).rejects.toMatchObject({ code: "CORRUPTED" });
  });

  it("gives the error of the source as it is, not as one of the archive", async () => {
    const archive = await FilesystemArchive.open(ROOT);
    async function* cut() {
      yield ORDER;
      throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    }
    const error = await archive.put(cut()).catch((thrown: unknown) => thrown);
    expect(error).not.toBeInstanceOf(ArchiveError);
    expect(error).toMatchObject({ code: "ECONNRESET" });
    expect([...mounted.disk.files(ROOT)]).toEqual([]);
  });

  it("replaces a damaged copy whole, or leaves it to be found, when the power goes", async () => {
    const path = `${ROOT}/objects/${hex(ORDER).slice(0, 2)}/${hex(ORDER).slice(2, 4)}/${hex(ORDER)}`;
    const damaged = Buffer.from("half of an ord");
    for (let step = 1; ; step++) {
      const disk = await existing(ORDER);
      disk.damage(path, damaged);
      mount(disk).stopAt = step;
      let stored = false;
      await FilesystemArchive.open(ROOT)
        .then((archive) => archive.put(ORDER))
        .then(
          () => {
            stored = true;
          },
          (error: unknown) => {
            if (!((error as ArchiveError).cause instanceof Stopped)) throw error;
          },
        );
      const reached = disk.steps.length >= step;
      for (const [name, fate] of FATES) {
        const after = mount(disk.afterPowerCut(fate()));
        const found = after.files(`${ROOT}/objects`).get(path);
        const allowed = stored ? [ORDER] : [ORDER, damaged];
        expect(
          allowed.some((bytes) => found?.equals(bytes)),
          `power cut at step ${step}, ${name}`,
        ).toBe(true);
      }
      if (!reached) break;
    }
  });

  it("reads bytes in memory that are already there, and writes nothing", async () => {
    // Every retry of a job stores its files again: each cost a file, two flushes and three names.
    const disk = mount(await existing(ORDER));
    const archive = await FilesystemArchive.open(ROOT);
    await archive.put(ORDER); // the folders above it are flushed once
    disk.restart();
    expect((await archive.put(ORDER)).created).toBe(false);
    const done = disk.steps.map((step) => step.split(" ")[0]);
    expect(done.filter((step) => /create|write|link|unlink|mkdir/.test(step ?? ""))).toEqual([]);
    expect(done.filter((step) => step === "flush")).toHaveLength(1);
  });

  it("keeps a chunk of a stream at a time, whatever its length", async () => {
    const archive = await FilesystemArchive.open(ROOT);
    let made = 0;
    let held = 0;
    async function* long() {
      for (let i = 0; i < 300; i++) {
        const written = [...mounted.disk.files(`${ROOT}/tmp`).values()][0]?.length ?? 0;
        held = Math.max(held, made - written);
        made += 100;
        yield Buffer.alloc(100, i);
      }
    }
    expect((await archive.put(long())).size).toBe(30_000);
    expect(held).toBe(0); // each chunk is on its way to the disk before the next is asked for
  });

  it("lists what a listing may meet: strays, files that go meanwhile, a volume that went", async () => {
    const disk = mounted.disk;
    const archive = await FilesystemArchive.open(ROOT);
    const contents = [ORDER, NEIGHBOUR, OTHER];
    for (const bytes of contents) await archive.put(bytes);
    for (const path of ["lost+found", "01", "00/x", `00/00/${"f".repeat(64)}`, "00/00/note.txt"]) {
      const at = `${ROOT}/objects/${path}`;
      await disk.mkdir(at.slice(0, at.lastIndexOf("/")), { recursive: true });
      await disk.link([...disk.files(`${ROOT}/objects`).keys()][0] as string, at);
    }
    const strays: string[] = [];
    const found: string[] = [];
    for await (const { sha256 } of archive.list({ stray: (path) => strays.push(path) })) {
      found.push(sha256);
      // Retention goes on while the archive is listed.
      if (found.length === 1) await archive.remove(hex(OTHER)).catch(() => false);
    }
    expect(strays.sort()).toEqual(
      [`00/00/${"f".repeat(64)}`, "00/00/note.txt", "00/x", "01", "lost+found"].map(
        (p) => `objects/${p}`,
      ),
    );
    const left = contents.map(hex).filter((sha256) => sha256 !== hex(OTHER));
    expect(found).toEqual(expect.arrayContaining(left));
    expect(found).toEqual([...found].sort());

    // A volume that goes before the listing, or in the middle of it: never the end of the list.
    for (let i = 0; i < 20; i++) await archive.put(Buffer.from(`file ${i}`));
    const listing = archive.list()[Symbol.asyncIterator]();
    await listing.next();
    mount(new CrashDisk());
    const rest = async () => {
      while (!(await listing.next()).done);
    };
    await expect(rest()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(archive.list()[Symbol.asyncIterator]().next()).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
  });

  it("goes on past the folders that the disk cannot give, for who asks to be told", async () => {
    const disk = mounted.disk;
    const archive = await FilesystemArchive.open(ROOT);
    for (let i = 0; i < 40; i++) await archive.put(Buffer.from(`file ${i}`));
    const all = [...disk.files(`${ROOT}/objects`).keys()].map((path) => path.slice(-64)).sort();
    // A folder of each level, and one that gives its names and no more, as without the right to
    // search it.
    const [upper, lower, names] = [all[3], all[11], all[27]] as [string, string, string];
    const at = (sha256: string) => `${sha256.slice(0, 2)}/${sha256.slice(2, 4)}`;
    const failing = (path: string) =>
      Object.assign(new Error(`EIO: i/o error, ${path}`), { code: "EIO" });
    const { readdir, lstat } = { readdir: disk.readdir.bind(disk), lstat: disk.lstat.bind(disk) };
    disk.readdir = async (path) => {
      if (path.endsWith(`objects/${upper.slice(0, 2)}`) || path.endsWith(`objects/${at(lower)}`)) {
        throw failing(path);
      }
      return readdir(path);
    };
    disk.lstat = async (path) => {
      if (path.endsWith(names)) throw failing(path);
      return lstat(path);
    };
    const told: [string, string][] = [];
    const found: string[] = [];
    const unlisted = (path: string, error: ArchiveError) => void told.push([path, error.code]);
    for await (const { sha256 } of archive.list({ unlisted })) found.push(sha256);
    expect(told).toEqual(
      [upper.slice(0, 2), at(lower), at(names)].map((path) => [`objects/${path}`, "UNAVAILABLE"]),
    );
    expect(found).toEqual(
      all.filter((a) => !a.startsWith(upper.slice(0, 2)) && at(a) !== at(lower) && a !== names),
    );

    // Who does not ask has the error, whichever the folder: a list with a hole is not the list.
    const after = async (sha256: string) => {
      const before = `${(Number.parseInt(sha256.slice(0, 4), 16) - 1).toString(16).padStart(4, "0")}${"f".repeat(60)}`;
      return archive.list({ after: before })[Symbol.asyncIterator]().next();
    };
    for (const sha256 of [upper, lower, names]) {
      await expect(after(sha256), at(sha256)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    // And the volume that goes is not a folder that fails.
    const listing = archive.list({ unlisted })[Symbol.asyncIterator]();
    await listing.next();
    mount(new CrashDisk());
    const rest = async () => {
      while (!(await listing.next()).done);
    };
    await expect(rest()).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("does not bring back an object that was removed", async () => {
    const disk = mount(await existing(ORDER, OTHER));
    const archive = await FilesystemArchive.open(ROOT);
    expect(await archive.remove(hex(ORDER))).toBe(true);
    mount(disk.afterPowerCut(NOTHING_KEPT));
    const after = await FilesystemArchive.open(ROOT);
    expect(await after.has(hex(ORDER))).toBe(false);
    expect(await after.has(hex(OTHER))).toBe(true);
  });

  it("works on a file system that cannot flush a folder", async () => {
    mounted.disk.flushesFolders = false;
    const archive = await FilesystemArchive.open(ROOT);
    const { sha256 } = await archive.put(ORDER);
    expect(Buffer.from(await archive.get(sha256))).toEqual(ORDER);
  });

  it("says that the archive does not answer, not that an object is missing, without its folder", async () => {
    const archive = await FilesystemArchive.open(ROOT);
    await archive.put(ORDER);
    mount(new CrashDisk()); // the volume went, and left an empty mount point
    for (const call of [
      () => archive.get(hex(ORDER)),
      () => archive.stat(hex(ORDER)),
      () => archive.has(hex(ORDER)),
      () => archive.remove(hex(ORDER)),
      () => archive.put(ORDER),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    // Nothing is stored in the mount point, where the volume would hide it when it comes back.
    expect(mounted.disk.steps.filter((step) => step.startsWith("mkdir"))).toEqual([]);
  });

  it("cleans what stopped writes left, goes on past a file it cannot remove, and says so", async () => {
    const disk = mounted.disk;
    const archive = await FilesystemArchive.open(ROOT);
    const leave = async (name: string) => {
      disk.restart();
      disk.stopAt = 3; // the file is made and written, and nothing more
      await expect(archive.put(Buffer.from(name))).rejects.toThrow();
      disk.restart();
    };
    for (const name of ["one", "two", "three"]) await leave(name);
    expect(disk.files(`${ROOT}/tmp`).size).toBe(3);
    expect(await archive.removeLeftovers(60_000)).toBe(0); // they may be in progress

    disk.restart();
    disk.fault = { step: 3, code: "EIO" }; // the list, the age of the first file, its removal
    await expect(archive.removeLeftovers(-1000)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(disk.files(`${ROOT}/tmp`).size).toBe(1);
    disk.restart();
    expect(await archive.removeLeftovers(-1000)).toBe(1);
  });
});
