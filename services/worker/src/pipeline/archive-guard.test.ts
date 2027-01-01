import { describe, expect, it } from "vitest";
import { ArchiveFileGone, guardArchive } from "./archive-guard.ts";
import { MemoryArchive } from "./memory.ts";
import type { Archive } from "./ports.ts";

/*
 * The files of a job, stored again before its transaction commits when retention removed them
 * between the job's write and its row (packages/db 0021).
 */

const bytes = (text: string) => new TextEncoder().encode(text);

describe("the archive guard of a job", () => {
  it("stores again a file the job stored or read, when it went before the job ended", async () => {
    const archive = new MemoryArchive();
    const read = await archive.put(
      bytes("UNB+UNOA:3+9520000000011:14+9520000000035:14+301015:0830+1'"),
    );
    const guard = guardArchive(archive);
    let stored = "";
    await guard.run(async () => {
      stored = await guard.archive.put(bytes("order;line;quantity\n1000;1;12\n"));
      await guard.archive.get(read);
      // Retention removes both, after the job's write and before its commit.
      archive.objects.delete(stored);
      archive.objects.delete(read);
    });
    expect(archive.objects.has(stored)).toBe(true);
    expect(archive.objects.has(read)).toBe(true);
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

  it("keeps the bytes of the first files only, and fails the job when one of the others is gone", async () => {
    const archive = new MemoryArchive();
    const files = ["first", "other", "third"].map((name) => bytes(`${name}: twenty-odd bytes`));
    const size = (files[0] as Uint8Array).byteLength;
    const guard = guardArchive(archive, size * 2);
    const hashes: string[] = [];
    const job = (gone: number) => async () => {
      hashes.length = 0;
      for (const file of files) hashes.push(await guard.archive.put(file));
      archive.objects.delete(hashes[gone] as string);
    };
    await guard.run(job(1));
    expect(archive.objects.has(hashes[1] as string)).toBe(true);
    await expect(guard.run(job(2))).rejects.toBeInstanceOf(ArchiveFileGone);
    // The next attempt stores it again.
    await guard.run(async () => {
      for (const file of files) await guard.archive.put(file);
    });
    expect(hashes.every((sha256) => archive.objects.has(sha256))).toBe(true);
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
    // The second job ended: only its file was its own to look after.
    archive.objects.delete(first);
    archive.objects.delete(second);
    release();
    await one;
    expect(archive.objects.has(first)).toBe(true);
    expect(archive.objects.has(second)).toBe(false);
  });
});
