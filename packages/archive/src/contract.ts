import { randomBytes } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Archive, ArchiveError, sha256Of } from "./archive.ts";

/*
 * What every driver of the archive must do: the one suite that the filesystem and the S3 drivers
 * both pass (#94). `corrupt` replaces the bytes stored at an address behind the driver's back, as a
 * failing disk or a careless operator would.
 */

export interface ArchiveUnderTest {
  readonly archive: Archive;
  /** The storage refuses a second write of an address (a filesystem, AWS S3; not S3Mock). */
  readonly exclusiveWrites: boolean;
  corrupt(sha256: string, bytes: Uint8Array): Promise<void>;
}

const text = (value: string) => new TextEncoder().encode(value);
const code = async (run: () => Promise<unknown>) => {
  try {
    await run();
    return null;
  } catch (error) {
    return error instanceof ArchiveError ? error.code : String(error);
  }
};

export function archiveContract(name: string, make: () => ArchiveUnderTest): void {
  describe(`${name}: the archive contract`, () => {
    it("stores bytes under their SHA-256 and gives them back", async () => {
      const { archive } = make();
      const bytes = text(`UNA:+.? 'UNB+UNOA:3+A+B+301015:0830+${randomBytes(4).toString("hex")}'`);
      const stored = await archive.put(bytes);
      expect(stored).toEqual({ sha256: sha256Of(bytes), size: bytes.length, created: true });
      expect(await archive.has(stored.sha256)).toBe(true);
      expect(await archive.get(stored.sha256)).toEqual(bytes);
    });

    it("writes once: the same bytes again change nothing", async () => {
      const { archive } = make();
      const bytes = text(`once ${randomBytes(4).toString("hex")}`);
      expect((await archive.put(bytes)).created).toBe(true);
      expect((await archive.put(bytes)).created).toBe(false);
      expect(await archive.get(sha256Of(bytes))).toEqual(bytes);
    });

    it("stores the same bytes once when they are written at the same moment", async () => {
      const { archive, exclusiveWrites } = make();
      const bytes = randomBytes(64 * 1024);
      const results = await Promise.all(Array.from({ length: 8 }, () => archive.put(bytes)));
      // Every writer succeeds; where the storage refuses a second write, only one created the file.
      expect(results.every((r) => r.sha256 === sha256Of(bytes))).toBe(true);
      if (exclusiveWrites) expect(results.filter((r) => r.created).length).toBe(1);
      expect(await archive.get(sha256Of(bytes))).toEqual(new Uint8Array(bytes));
    });

    it("stores an empty file and a large one", async () => {
      const { archive } = make();
      const empty = new Uint8Array();
      await archive.put(empty);
      expect(await archive.get(sha256Of(empty))).toEqual(empty);
      const large = randomBytes(6 * 1024 * 1024);
      await archive.put(large);
      expect((await archive.get(sha256Of(large))).length).toBe(large.length);
    });

    it("says when a file is not there, and refuses an address that is not one", async () => {
      const { archive } = make();
      const missing = sha256Of(text(`missing ${randomBytes(4).toString("hex")}`));
      expect(await archive.has(missing)).toBe(false);
      expect(await code(() => archive.get(missing))).toBe("NOT_FOUND");
      for (const address of ["", "../etc/passwd", "A".repeat(64), `${missing}/x`]) {
        expect(await code(() => archive.get(address))).toBe("INVALID_ADDRESS");
        expect(await code(() => archive.has(address))).toBe("INVALID_ADDRESS");
      }
    });

    it("never gives back bytes that no longer match their address", async () => {
      const subject = make();
      const bytes = text(`soon damaged ${randomBytes(4).toString("hex")}`);
      const { sha256 } = await subject.archive.put(bytes);
      await subject.corrupt(sha256, text("something else"));
      expect(await code(() => subject.archive.get(sha256))).toBe("CORRUPT");
    });

    it("gives back any bytes as they were stored", { timeout: 30_000 }, async () => {
      const { archive } = make();
      await fc.assert(
        fc.asyncProperty(fc.uint8Array({ maxLength: 2048 }), async (bytes) => {
          const { sha256 } = await archive.put(bytes);
          expect(await archive.get(sha256)).toEqual(bytes);
        }),
        { numRuns: 30 },
      );
    });
  });
}
