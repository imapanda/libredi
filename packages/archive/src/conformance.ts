// The contract every archive backend must meet, as a Vitest suite. A new backend (S3) calls
// `archiveConformance` from its own tests with a factory and a way to damage an object.
import { createHash } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Archive,
  ArchiveError,
  type ListableArchive,
  type ListedObject,
  type ListOptions,
  type RemovableArchive,
  type Sha256,
} from "./archive.ts";

export { FakeS3 } from "./fake-s3.ts";

export interface ConformanceSubject {
  /** A new, empty archive. */
  create(): Promise<Archive>;
  /** Replaces the stored bytes of an object behind the archive's back, as a disk fault would. */
  damage(archive: Archive, sha256: Sha256, bytes: Uint8Array): Promise<void>;
  /** Called after each test with the archive it created. */
  dispose?(archive: Archive): Promise<void>;
}

const hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const encoder = new TextEncoder();

async function* chunked(bytes: Uint8Array, sizes: readonly number[]): AsyncIterable<Uint8Array> {
  let offset = 0;
  for (const size of sizes) {
    if (offset >= bytes.length) break;
    yield bytes.subarray(offset, offset + size);
    offset += size;
  }
  if (offset < bytes.length) yield bytes.subarray(offset);
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ArchiveError) return error.code;
    throw error;
  }
  return "no error";
}

/** Runs the conformance suite against a backend. */
export function archiveConformance(name: string, subject: ConformanceSubject): void {
  const withArchive = async (test: (archive: Archive) => Promise<void>) => {
    const archive = await subject.create();
    try {
      await test(archive);
    } finally {
      await subject.dispose?.(archive);
    }
  };

  describe(`${name} archive`, () => {
    it("stores any bytes under their SHA-256 and gives them back, however they were cut", async () => {
      await withArchive(async (archive) => {
        await fc.assert(
          fc.asyncProperty(
            fc.uint8Array({ maxLength: 4096 }),
            fc.array(fc.integer({ min: 1, max: 700 }), { maxLength: 8 }),
            async (bytes, sizes) => {
              const stored = await archive.put(chunked(bytes, sizes));
              expect(stored.sha256).toBe(hex(bytes));
              expect(stored.size).toBe(bytes.length);
              expect(await archive.get(stored.sha256)).toEqual(bytes);
              expect(await collect(archive.read(stored.sha256))).toEqual(Buffer.from(bytes));
              expect(await archive.stat(stored.sha256)).toEqual({ size: bytes.length });
              const again = await archive.put(bytes);
              expect(again).toEqual({ sha256: stored.sha256, size: bytes.length, created: false });
            },
          ),
          { numRuns: 60 },
        );
      });
    });

    it("stores bytes once, even when many writers store them at the same time", async () => {
      await withArchive(async (archive) => {
        const bytes = encoder.encode("UNA:+.? 'UNB+UNOA:3+SENDER+RECIPIENT'".repeat(200));
        const results = await Promise.all(Array.from({ length: 12 }, () => archive.put(bytes)));
        expect(results.filter((result) => result.created)).toHaveLength(1);
        expect(new Set(results.map((result) => result.sha256)).size).toBe(1);
        expect(await archive.get(hex(bytes))).toEqual(bytes);
      });
    });

    it("leaves nothing behind when a write fails half-way, wherever it fails", async () => {
      await withArchive(async (archive) => {
        await fc.assert(
          fc.asyncProperty(
            fc.uint8Array({ minLength: 1, maxLength: 2048 }),
            fc.nat(),
            async (bytes, cut) => {
              const at = cut % bytes.length;
              async function* failing(): AsyncIterable<Uint8Array> {
                yield bytes.subarray(0, at);
                throw new Error("connection lost");
              }
              await expect(archive.put(failing())).rejects.toThrow("connection lost");
              expect(await archive.has(hex(bytes.subarray(0, at)))).toBe(false);
              expect(await archive.has(hex(bytes))).toBe(false);
            },
          ),
          { numRuns: 40 },
        );
      });
    });

    it("refuses bytes that do not hash to the expected address, and stores nothing", async () => {
      await withArchive(async (archive) => {
        const bytes = encoder.encode("what was received");
        const expected = hex(encoder.encode("what was announced"));
        expect(await code(archive.put(bytes, { expectedSha256: expected }))).toBe("HASH_MISMATCH");
        expect(await archive.has(hex(bytes))).toBe(false);
        const stored = await archive.put(bytes, { expectedSha256: hex(bytes) });
        expect(stored.created).toBe(true);
      });
    });

    it("detects a damaged object on read, and a new write of the right bytes repairs it", async () => {
      await withArchive(async (archive) => {
        const bytes = encoder.encode("INVOICE 0042: 1,234.50 EUR");
        const { sha256 } = await archive.put(bytes);
        await subject.damage(archive, sha256, encoder.encode("INVOICE 0042: 9,234.50 EUR"));
        expect(await code(archive.get(sha256))).toBe("CORRUPTED");
        expect(await code(collect(archive.read(sha256)))).toBe("CORRUPTED");
        await expect(archive.get(sha256)).rejects.toThrow(`Object ${sha256} is damaged`);
        expect((await archive.put(bytes)).created).toBe(false);
        expect(await archive.get(sha256)).toEqual(bytes);
      });
    });

    it("removes an object when retention asks, and only that one", async () => {
      await withArchive(async (archive) => {
        if (!("remove" in archive)) return;
        const removable = archive as RemovableArchive;
        const kept = await archive.put(encoder.encode("kept"));
        const gone = await archive.put(encoder.encode("gone"));
        expect(await removable.remove(gone.sha256)).toBe(true);
        expect(await removable.remove(gone.sha256)).toBe(false);
        expect(await code(archive.get(gone.sha256))).toBe("NOT_FOUND");
        expect(await archive.get(kept.sha256)).toEqual(encoder.encode("kept"));
        expect((await archive.put(encoder.encode("gone"))).created).toBe(true);
      });
    });

    it("lists every object by address, from any point, whatever their number", async () => {
      await withArchive(async (archive) => {
        expect("list" in archive, "the archive lists its objects").toBe(true);
        const listable = archive as ListableArchive;
        const all = async (options?: ListOptions) => {
          const found: ListedObject[] = [];
          for await (const object of listable.list(options)) found.push(object);
          return found;
        };
        expect(await all()).toEqual([]);
        const before = Date.now();
        const stored = new Map<Sha256, number>();
        for (let i = 0; i < 20; i++) {
          const { sha256, size } = await archive.put(encoder.encode("x".repeat(i)));
          stored.set(sha256, size);
        }
        const addresses = [...stored.keys()].sort();
        const listed = await all();
        expect(listed.map((object) => object.sha256)).toEqual(addresses);
        expect(await listable.storedAt("0".repeat(64))).toBeUndefined();
        for (const { sha256, size, storedAt } of listed) {
          expect(size).toBe(stored.get(sha256));
          expect(await listable.storedAt(sha256)).toEqual(storedAt);
          // The clock of a store is not this one, and its dates may have no fraction of a second.
          expect(Math.abs(storedAt.getTime() - before)).toBeLessThan(120_000);
        }
        // To go on after any address, whether an object has it or not.
        for (const after of ["0".repeat(64), ...addresses, "8".repeat(64), "f".repeat(64)]) {
          const rest = (await all({ after })).map((object) => object.sha256);
          expect(rest, `after ${after}`).toEqual(addresses.filter((sha256) => sha256 > after));
        }
        expect(await code(all({ after: "not an address" }))).toBe("INVALID_ADDRESS");
      });
    });

    it("says which databases claimed it, each once, whatever they know of each other", async () => {
      await withArchive(async (archive) => {
        const mine = archive as ListableArchive;
        const ids = ["a", "b", "c"].map((letter) => `00000000-0000-4000-8000-${letter.repeat(12)}`);
        const [a, b, c] = ids as [string, string, string];
        expect(await mine.claims()).toEqual([]);
        expect(await mine.claim(b)).toEqual([b]);
        expect(await mine.claim(b)).toEqual([b]);
        // Together: the last to ask sees them all.
        const seen = await Promise.all([a, c].map((id) => mine.claim(id)));
        for (const claims of seen) expect(claims.length).toBeGreaterThanOrEqual(2);
        expect(await mine.claims()).toEqual(ids);
        await expect(mine.claim("../objects")).rejects.toThrow(RangeError);
        // And it is none of its objects.
        for await (const _ of mine.list({ stray: () => expect.unreachable() }))
          expect.unreachable();
      });
    });

    it("says clearly when an object is missing or an address is not one", async () => {
      await withArchive(async (archive) => {
        const missing = hex(encoder.encode("never stored"));
        expect(await code(archive.get(missing))).toBe("NOT_FOUND");
        expect(await code(collect(archive.read(missing)))).toBe("NOT_FOUND");
        expect(await archive.stat(missing)).toBeUndefined();
        expect(await archive.has(missing)).toBe(false);
        for (const bad of ["../../etc/passwd", missing.toUpperCase(), missing.slice(1), ""]) {
          expect(await code(archive.get(bad))).toBe("INVALID_ADDRESS");
          expect(await code(archive.has(bad))).toBe("INVALID_ADDRESS");
        }
        expect(await code(archive.put(new Uint8Array(1), { expectedSha256: "nope" }))).toBe(
          "INVALID_ADDRESS",
        );
      });
    });
  });
}
