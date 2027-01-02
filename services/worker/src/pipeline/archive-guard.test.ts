import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { ArchiveFilesGone, guardArchive } from "./archive-guard.ts";
import { MemoryArchive } from "./memory.ts";
import type { Archive } from "./ports.ts";

/*
 * The files of a job, looked for before its transaction commits: a job whose files retention
 * removed between its write and its row (packages/db 0021) is tried again.
 */

const bytes = (text: string) => new TextEncoder().encode(text);

describe("the archive guard of a job", () => {
  it("fails a job whose file went before it ended, so that it is tried again", async () => {
    const archive = new MemoryArchive();
    const read = await archive.put(
      bytes("UNB+UNOA:3+9520000000011:14+9520000000035:14+301015:0830+1'"),
    );
    const guard = guardArchive(archive);
    let attempt = 0;
    const job = async () => {
      const stored = await guard.archive.put(bytes("order;line;quantity\n1000;1;12\n"));
      await guard.archive.get(read);
      // Retention removes the file, after the job's write and before its commit, once.
      if (++attempt === 1) archive.objects.delete(stored);
      return stored;
    };
    await expect(guard.run(job)).rejects.toThrow(ArchiveFilesGone);
    await expect(guard.run(job)).resolves.toMatch(/^[0-9a-f]{64}$/);

    // A file that was only read, or only looked at.
    for (const touch of [guard.archive.get, guard.archive.size] as const) {
      const sha256 = await archive.put(bytes("read or looked at"));
      await expect(
        guard.run(async () => {
          await touch?.(sha256);
          archive.objects.delete(sha256);
        }),
      ).rejects.toThrow("1 of the 1 files of the job left the archive");
    }
  });

  it("holds none of the bytes of a job's files while the job goes on", async () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    // An archive that keeps none itself.
    const archive: Archive = {
      put: async (content) => String(content.length),
      get: async (sha256) => new Uint8Array(Number(sha256)),
      has: async () => true,
    };
    const guard = guardArchive(archive);
    const held: WeakRef<Uint8Array>[] = [];
    await guard.run(async () => {
      for (let i = 1; i <= 20; i++) {
        const content = new Uint8Array(1000 + i);
        held.push(new WeakRef(content));
        await guard.archive.put(content);
        held.push(new WeakRef(await guard.archive.get(String(2000 + i))));
      }
      // A WeakRef holds its target until the end of the turn that made or read it.
      await new Promise((resolve) => setTimeout(resolve));
      collect();
      const left = held.filter((reference) => reference.deref() !== undefined);
      // The last one may still be on the stack of this function.
      expect(left.length).toBeLessThanOrEqual(2);
    });
  });

  it("writes nothing more when the files are there, and follows no file outside a job", async () => {
    const archive = new MemoryArchive();
    let puts = 0;
    const counting: Archive = {
      put: (content) => {
        puts++;
        return archive.put(content);
      },
      get: (sha256) => archive.get(sha256),
      has: (sha256) => archive.has(sha256),
    };
    const guard = guardArchive(counting);
    await guard.run(() => guard.archive.put(bytes("a file of the job")));
    expect(puts).toBe(1);
    const outside = await guard.archive.put(bytes("a file of no job"));
    archive.objects.delete(outside);
    await guard.run(async () => undefined);
    expect(archive.objects.has(outside)).toBe(false);
  });

  it("keeps the files of jobs that run at once apart", async () => {
    const archive = new MemoryArchive();
    const guard = guardArchive(archive);
    let first = "";
    let second = "";
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const one = guard.run(async () => {
      first = await guard.archive.put(bytes("the first job's file"));
      await waiting;
    });
    await guard.run(async () => {
      second = await guard.archive.put(bytes("the second job's file"));
    });
    // The second job ended: its file is no longer the concern of any.
    archive.objects.delete(second);
    release();
    await one;
    expect(archive.objects.has(first)).toBe(true);
  });
});
