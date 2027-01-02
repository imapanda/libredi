import { describe, expect, it } from "vitest";
import { ArchiveError, type ListOptions, type Sha256, sha256Of } from "./archive.ts";
import {
  addressesOfPart,
  type CheckCounts,
  type CheckOptions,
  checkArchive,
  type Finding,
  type Reference,
  type Standing,
} from "./check.ts";
import { MemoryArchive } from "./memory.ts";

const bytesOf = (text: string) => new TextEncoder().encode(text);

/** An archive and the references to it, which a test takes apart. */
async function world(count: number) {
  const archive = new MemoryArchive();
  const references = new Map<Sha256, Reference>();
  const planned = new Set<Sha256>();
  for (let i = 0; i < count; i++) {
    const { sha256, size } = await archive.put(bytesOf(`file ${i}`));
    references.set(sha256, { sha256, size });
  }
  const addresses = [...references.keys()].sort();
  const standing = async (sha256: Sha256): Promise<Standing> =>
    references.get(sha256) ?? (planned.has(sha256) ? "planned" : undefined);
  async function* listed(after = "") {
    for (const sha256 of [...references.keys()].sort()) {
      const reference = references.get(sha256);
      if (sha256 > after && reference) yield reference;
    }
  }
  const check = async (options: Partial<CheckOptions> = {}) => {
    const findings: Finding[] = [];
    const counts = await checkArchive(archive, {
      references: listed(options.after),
      standing,
      onFinding: (finding) => void findings.push(finding),
      recentMs: -1000, // everything here was stored a moment ago
      ...options,
    });
    return { counts, findings };
  };
  return { archive, references, planned, addresses, listed, standing, check };
}

const NONE: CheckCounts = {
  objects: 0,
  bytes: 0,
  references: 0,
  read: 0,
  missing: 0,
  damaged: 0,
  unreadable: 0,
  orphans: 0,
  orphanBytes: 0,
  recent: 0,
  planned: 0,
  strays: 0,
};

describe("the check of an archive", () => {
  it("finds nothing in a sound archive, and reads it only when asked", async () => {
    const { check, archive } = await world(30);
    const reads: string[] = [];
    const read = archive.read.bind(archive);
    archive.read = (sha256) => {
      reads.push(sha256);
      return read(sha256);
    };
    const quick = await check();
    expect(quick.findings).toEqual([]);
    expect(quick.counts).toMatchObject({ ...NONE, objects: 30, references: 30, bytes: 200 });
    expect(reads).toEqual([]);
    expect((await check({ read: true })).counts).toMatchObject({ read: 30, damaged: 0 });
    expect(reads).toHaveLength(30);
  });

  it("finds nothing in an empty one", async () => {
    expect((await (await world(0)).check()).counts).toEqual(NONE);
  });

  it("tells each thing that is wrong, at the start, in the middle and at the end", async () => {
    for (const at of [0, 7, 14]) {
      const { archive, references, planned, addresses, check } = await world(15);
      const address = addresses[at] as Sha256;
      const { size } = references.get(address) as Reference;

      await archive.remove(address);
      expect((await check()).findings).toEqual([{ kind: "missing", sha256: address, size }]);

      references.delete(address);
      const { sha256 } = await archive.put(bytesOf("nobody knows this one"));
      const { counts, findings } = await check();
      expect(findings).toEqual([
        { kind: "orphan", sha256, size: 21, storedAt: expect.any(Date) as Date },
      ]);
      expect(counts).toMatchObject({ orphans: 1, orphanBytes: 21, references: 14, missing: 0 });
      // Young, it may be a file whose row is on its way; planned, one that retention lets go.
      expect((await check({ recentMs: 60_000 })).counts).toMatchObject({ orphans: 0, recent: 1 });
      planned.add(sha256);
      expect((await check()).counts).toMatchObject({ orphans: 0, planned: 1 });
    }
  });

  it("finds a damaged object by its size, and by its bytes when it reads them", async () => {
    const { archive, addresses, check } = await world(9);
    const [cut, changed] = [addresses[2] as Sha256, addresses[5] as Sha256];
    archive.damage(cut, bytesOf("fi"));
    archive.damage(changed, bytesOf("File 9"));
    expect((await check()).findings).toEqual([
      { kind: "damaged", sha256: cut, detail: "2 bytes, recorded with 6" },
    ]);
    const { counts, findings } = await check({ read: true });
    expect(findings.map((finding) => "sha256" in finding && finding.sha256)).toEqual([
      cut,
      changed,
    ]);
    expect(counts).toMatchObject({ damaged: 2, read: 7 });
  });

  it("does not tell what changed while it was looking", async () => {
    // The listing and the references are not of one moment: each thing is asked again.
    const { archive, references, planned, addresses, standing, check } = await world(10);
    const [stored, letGo, recorded] = addresses as [Sha256, Sha256, Sha256];
    const bytes = await archive.get(stored);
    await archive.remove(stored);
    const removed = references.get(letGo) as Reference;
    await archive.remove(letGo);
    const reference = references.get(recorded) as Reference;
    references.delete(recorded);
    const asked: Sha256[] = [];
    const { counts, findings } = await check({
      standing: async (sha256) => {
        asked.push(sha256);
        if (sha256 === stored) await archive.put(bytes);
        if (sha256 === removed.sha256) {
          references.delete(letGo);
          planned.add(letGo);
        }
        if (sha256 === recorded) references.set(recorded, reference);
        return standing(sha256);
      },
    });
    expect(asked).toEqual([stored, letGo, recorded]);
    expect(findings).toEqual([]);
    expect(counts).toMatchObject({ missing: 0, orphans: 0, damaged: 0 });
  });

  it("checks every address once in parts, and goes on after any of them", async () => {
    const { archive, addresses, listed, check } = await world(200);
    for (const at of [3, 77, 198]) await archive.remove(addresses[at] as Sha256);
    for (const n of [1, 3, 7, 30]) {
      let references = 0;
      let objects = 0;
      const missing: string[] = [];
      for (let k = 1; k <= n; k++) {
        const range = addressesOfPart(k, n);
        const { counts, findings } = await check({ ...range, references: listed(range.after) });
        references += counts.references;
        objects += counts.objects;
        for (const finding of findings) if ("sha256" in finding) missing.push(finding.sha256);
      }
      expect(references, `${n} parts`).toBe(200);
      expect(objects, `${n} parts`).toBe(197); // and no part looks at the objects of another
      expect(missing, `${n} parts`).toEqual([3, 77, 198].map((at) => addresses[at]));
    }
    const after = addresses[77] as Sha256;
    expect((await check({ after })).findings).toHaveLength(1);
    expect(() => addressesOfPart(0, 3)).toThrow(RangeError);
    expect(() => addressesOfPart(4, 3)).toThrow(RangeError);
  });

  it("holds a page of each side, not the archive", async () => {
    // Both sides are made on demand: the check never gets ahead of what it has compared.
    const total = 20_000;
    const address = (i: number) => i.toString(16).padStart(64, "0");
    const given = { objects: 0, references: 0 };
    let furthest = 0;
    async function* objects({ after }: ListOptions = {}) {
      expect(after).toBeUndefined();
      for (let i = 0; i < total; i++) {
        given.objects++;
        furthest = Math.max(furthest, Math.abs(given.objects - given.references));
        yield { sha256: address(i), size: 1, storedAt: new Date(0) };
      }
    }
    async function* references() {
      for (let i = 0; i < total; i++) {
        given.references++;
        yield { sha256: address(i), size: 1 };
      }
    }
    const archive = Object.assign(new MemoryArchive(), { list: objects });
    let progress = 0;
    const counts = await checkArchive(archive, {
      references: references(),
      standing: async () => undefined,
      onFinding: () => expect.unreachable(),
      onProgress: () => progress++,
    });
    expect(counts).toMatchObject({ objects: total, references: total });
    expect(furthest).toBe(1);
    expect(progress).toBe(20);
  });

  it("goes on past an object that cannot be read, and stops when none can", async () => {
    const { archive, addresses, check } = await world(60);
    const read = archive.read.bind(archive);
    const failing = new Set(addresses.slice(10, 13));
    archive.read = (sha256) => {
      if (failing.has(sha256)) throw new ArchiveError("UNAVAILABLE", "EIO: i/o error", sha256);
      return read(sha256);
    };
    const { counts, findings } = await check({ read: true });
    expect(counts).toMatchObject({ unreadable: 3, read: 57, damaged: 0 });
    expect(findings[0]).toEqual({
      kind: "unreadable",
      sha256: addresses[10],
      detail: "EIO: i/o error",
    });
    for (const sha256 of addresses) failing.add(sha256);
    await expect(check({ read: true })).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("goes on past a folder that cannot be listed, whatever it holds, and stops when none can", async () => {
    const { archive, addresses, references, check } = await world(8000);
    const [list, stat] = [archive.list.bind(archive), archive.stat.bind(archive)];
    const failing = new Set(["7a"]);
    const error = (path: string) => new ArchiveError("UNAVAILABLE", `EIO: i/o error, ${path}`);
    archive.list = async function* (options: ListOptions = {}) {
      let told = "";
      for await (const object of list(options)) {
        const folder = object.sha256.slice(0, 2);
        if (!failing.has(folder)) yield object;
        else if (folder !== told) options.unlisted?.(`objects/${folder}`, error(folder));
        told = folder;
      }
    };
    archive.stat = async (sha256) => {
      if (failing.has(sha256.slice(0, 2))) throw error(sha256);
      return stat(sha256);
    };
    const inside = addresses.filter((sha256) => sha256.startsWith("7a"));
    expect(inside.length).toBeGreaterThan(20);
    references.delete(inside[0] as Sha256); // what nothing needs there is not known
    const { counts, findings } = await check();
    expect(findings[0]).toEqual({
      kind: "unlisted",
      path: "objects/7a",
      detail: "EIO: i/o error, 7a",
    });
    expect(findings.slice(1).map((finding) => "sha256" in finding && finding.sha256)).toEqual(
      inside.slice(1),
    );
    expect(counts).toMatchObject({
      references: 7999,
      objects: 8000 - inside.length,
      unreadable: inside.length,
      missing: 0,
    });
    // It is of the parts that have its addresses, and of no other.
    const until = `79${"f".repeat(62)}`;
    expect((await check({ after: until })).counts.unreadable).toBe(inside.length);
    const before = async function* () {
      for (const sha256 of addresses) if (sha256 <= until) yield { sha256, size: 9 };
    };
    expect((await check({ until, references: before() })).counts.unreadable).toBe(0);

    // A few more here and there are still folders; that many in a row are the disk.
    for (let i = 0x10; i < 0x50; i += 2) failing.add(i.toString(16));
    expect((await check()).counts.objects).toBeGreaterThan(5000);
    for (let i = 0x10; i < 0x50; i++) failing.add(i.toString(16));
    const told: Finding[] = [];
    await expect(check({ onFinding: (finding) => void told.push(finding) })).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(told.filter(({ kind }) => kind === "unlisted")).toHaveLength(20);
  });

  it("does not catch up after a slow stretch", async () => {
    // The database restarts for two seconds, as it were, before the files are read.
    const { check, listed } = await world(20); // 130 bytes
    async function* late() {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      yield* listed();
    }
    const start = performance.now();
    await check({ read: true, bytesPerSecond: 100, references: late() });
    // 1.3 s of reading at that pace, of which a second at most was saved up.
    expect(performance.now() - start).toBeGreaterThan(2250);
  });

  it("reads at the pace it is given, and stops when it is told", async () => {
    const { check } = await world(20); // 130 bytes
    const start = performance.now();
    await check({ read: true, bytesPerSecond: 1000 });
    expect(performance.now() - start).toBeGreaterThan(100);
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("stopped")), 20);
    await expect(check({ read: true, bytesPerSecond: 1, signal: stop.signal })).rejects.toThrow(
      "stopped",
    );
  });

  it("tells of something else in the place of an object, and goes on", async () => {
    // A folder or a link there is no object to the listing, and the archive says that it is damaged.
    const { archive, addresses, check } = await world(20);
    const place = addresses[4] as Sha256;
    const list = archive.list.bind(archive);
    archive.list = async function* (options) {
      for await (const object of list(options)) if (object.sha256 !== place) yield object;
    };
    const stat = archive.stat.bind(archive);
    archive.stat = async (sha256) => {
      if (sha256 === place) throw new ArchiveError("CORRUPTED", "it is a link", sha256);
      return stat(sha256);
    };
    const { counts, findings } = await check();
    expect(findings).toEqual([{ kind: "damaged", sha256: place, detail: "it is a link" }]);
    expect(counts).toMatchObject({ references: 20, objects: 19, missing: 0 });
  });

  it("refuses a range without an address, in which nothing wrong could be found", async () => {
    const { check } = await world(5);
    const middle = `7fff${"f".repeat(60)}`;
    await expect(check({ after: middle, until: middle })).rejects.toThrow(RangeError);
    await expect(check({ after: "8".repeat(64), until: middle })).rejects.toThrow(RangeError);
    await expect(check({ after: "f".repeat(64) })).rejects.toThrow(RangeError);
  });

  it("says where it had come when it stops, so that nothing is skipped after it", async () => {
    const { addresses, standing, check, references } = await world(50);
    const reached: string[] = [];
    references.delete(addresses[30] as Sha256); // asked about, once the database has gone
    const stopped = check({
      standing: async (sha256) => {
        if (sha256 === addresses[30]) throw new Error("the connection is closed");
        return standing(sha256);
      },
      onProgress: (sha256) => reached.push(sha256),
    });
    await expect(stopped).rejects.toThrow("the connection is closed");
    expect(reached).toEqual([addresses[29]]);
  });

  it("tells of files that are not objects", async () => {
    const { archive, check } = await world(3);
    const list = archive.list.bind(archive);
    archive.list = (options) => {
      options?.stray?.("objects/lost+found");
      return list(options);
    };
    const { counts, findings } = await check();
    expect(findings).toEqual([{ kind: "stray", path: "objects/lost+found" }]);
    expect(counts.strays).toBe(1);
  });

  it("is of this archive: an address is the hash of its bytes", () => {
    expect(addressesOfPart(1, 2).until).toBe(`7fff${"f".repeat(60)}`);
    expect(sha256Of(bytesOf("")) > `7fff${"f".repeat(60)}`).toBe(true);
  });
});
