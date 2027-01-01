// What the S3 archive does with large contents, and with a store that fails, stalls or cuts, on the
// in-process bucket: every call is counted, and every failure is put where it is wanted.
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { sha256Of } from "./archive.ts";
import { FakeS3, s3Error } from "./fake-s3.ts";
import { S3Archive, type S3ArchiveOptions } from "./s3.ts";

const PART = 1000;
const fast = { bucket: "archive", prefix: "production/", partSize: PART, backoffMs: 0 };
const bucket = (options: Partial<S3ArchiveOptions> = {}) => {
  const fake = new FakeS3();
  return { fake, archive: new S3Archive(fake, { ...fast, ...options }) };
};
const bytesOf = (size: number) => new Uint8Array(randomBytes(size));
async function* stream(bytes: Uint8Array, chunk = 300): AsyncIterable<Uint8Array> {
  for (let at = 0; at < bytes.length; at += chunk) yield bytes.subarray(at, at + chunk);
}
/** What is in the bucket beside the object of these bytes. */
const others = (fake: FakeS3, archive: S3Archive, bytes: Uint8Array) =>
  [...fake.objects.keys()].filter((key) => key !== archive.keyOf(sha256Of(bytes)));
const count = (fake: FakeS3, call: string) =>
  fake.calls.filter((made) => made.startsWith(`${call} `)).length;

describe("a large content in S3", () => {
  it.each([0, 1, PART - 1, PART, PART + 1, 2 * PART, 7 * PART + 13])(
    "stores %i bytes, as a stream and all at once, and leaves nothing else",
    async (size) => {
      for (const given of [stream, (bytes: Uint8Array) => bytes]) {
        const { fake, archive } = bucket();
        const bytes = bytesOf(size);
        const sha256 = sha256Of(bytes);
        expect(await archive.put(given(bytes))).toEqual({ sha256, size, created: true });
        expect(await archive.get(sha256)).toEqual(bytes);
        expect(await archive.put(given(bytes))).toEqual({ sha256, size, created: false });
        expect(others(fake, archive, bytes)).toEqual([]);
        expect(fake.uploads.size).toBe(0);
        // One part at most goes up in one call.
        expect(count(fake, "createMultipartUpload")).toBe(size > PART ? 2 : 0);
      }
    },
  );

  it("holds two parts of a stream at most, however long it is", async () => {
    const { fake, archive } = bucket();
    let largest = 0;
    let sent = 0;
    const uploadPart = fake.uploadPart.bind(fake);
    fake.uploadPart = async (input, options) => {
      largest = Math.max(largest, input.Body.length);
      sent += input.Body.length;
      return uploadPart(input, options);
    };
    let made = 0;
    let held = 0;
    async function* endless() {
      for (let i = 0; i < 2000; i++) {
        held = Math.max(held, made - sent);
        const chunk = new Uint8Array(100).fill(i);
        made += chunk.length;
        yield chunk;
      }
    }
    expect((await archive.put(endless())).size).toBe(200_000);
    expect(largest).toBe(PART);
    expect(held).toBeLessThanOrEqual(2 * PART);
  });

  it("shows nothing of a content that is not the one announced, or whose source fails", async () => {
    const { fake, archive } = bucket();
    const bytes = bytesOf(3 * PART);
    const announced = archive.put(stream(bytes), { expectedSha256: sha256Of(bytesOf(10)) });
    await expect(announced).rejects.toMatchObject({ code: "HASH_MISMATCH" });
    async function* cut() {
      yield* stream(bytes);
      throw new Error("the partner hung up");
    }
    await expect(archive.put(cut())).rejects.toThrow("the partner hung up");
    expect(fake.objects.size).toBe(0);
    expect(fake.uploads.size).toBe(0);
  });

  it("replaces a damaged object, and nothing else", async () => {
    const { fake, archive } = bucket();
    const bytes = bytesOf(3 * PART);
    const key = archive.keyOf(sha256Of(bytes));
    fake.objects.set(key, bytes.slice(1));
    expect((await archive.put(stream(bytes))).created).toBe(false);
    expect(await archive.get(sha256Of(bytes))).toEqual(bytes);
    const over = () => fake.calls.filter((call) => call === `copyObject ${key}`);
    expect(over()).toHaveLength(1);
    await archive.put(stream(bytes));
    expect(over()).toHaveLength(1);
  });

  it("is stored once by many writers at the same time", async () => {
    const { fake, archive } = bucket();
    const bytes = bytesOf(3 * PART);
    const stored = await Promise.all(Array.from({ length: 8 }, () => archive.put(stream(bytes))));
    expect(stored.filter((result) => result.created)).toHaveLength(1);
    expect(others(fake, archive, bytes)).toEqual([]);
    expect(await archive.get(sha256Of(bytes))).toEqual(bytes);
  });
});

describe("the settings of the S3 archive", () => {
  it("refuses what could not work", () => {
    for (const wrong of [
      { partSize: 0 },
      { partSize: 1.5 },
      { attempts: 0 },
      { timeoutMs: 0 },
      { maxSize: 0 },
      { prefix: "production" },
      { prefix: "/production/" },
    ]) {
      expect(() => bucket(wrong), JSON.stringify(wrong)).toThrow(RangeError);
    }
  });

  it("copies from a key that a URL cannot hold as it is", async () => {
    const { fake, archive } = bucket({ prefix: "a b+c/é%2F?versionId=1/" });
    const bytes = bytesOf(3 * PART);
    await archive.put(stream(bytes));
    expect(await archive.get(sha256Of(bytes))).toEqual(bytes);
    expect(others(fake, archive, bytes)).toEqual([]);
  });

  it("refuses a content over the largest object, before it sends the rest, and closes it", async () => {
    for (const size of [PART + 1, 50 * PART]) {
      const { fake, archive } = bucket({ maxSize: size === PART + 1 ? PART : 5 * PART });
      let given = 0;
      let closed = false;
      async function* source() {
        try {
          for (; given < size; given += 100) yield new Uint8Array(100);
        } finally {
          closed = true;
        }
      }
      await expect(archive.put(source())).rejects.toMatchObject({ code: "TOO_LARGE" });
      expect(given).toBeLessThanOrEqual(8 * PART);
      expect(closed).toBe(true);
      expect(fake.objects.size).toBe(0);
      expect(fake.uploads.size).toBe(0);
    }
  });
});

describe("a store that fails", () => {
  const sizes = { "in one call": PART, "in parts": 3 * PART };

  it.each(Object.entries(sizes))(
    "stores a content %s whichever call fails once",
    async (_, size) => {
      const bytes = bytesOf(size);
      for (let failing = 1; ; failing++) {
        const { fake, archive } = bucket();
        fake.before = () => {
          if (fake.calls.length === failing) throw s3Error("ServiceUnavailable", 503);
        };
        const reached = await archive.put(stream(bytes)).then(() => fake.calls.length >= failing);
        const when = `call ${failing} (${fake.calls[failing - 1]}) failed once`;
        fake.before = () => {};
        expect(await archive.get(sha256Of(bytes)), when).toEqual(bytes);
        if (!reached) break;
      }
    },
  );

  it.each(Object.entries(sizes))(
    "stores a content %s whichever answer is lost",
    async (_, size) => {
      // The call took effect, and the archive does not know: it makes it again.
      const bytes = bytesOf(size);
      for (let losing = 1; ; losing++) {
        const { fake, archive } = bucket();
        let answers = 0;
        const lost: string[] = [];
        fake.after = (call) => {
          if (++answers !== losing) return;
          lost.push(call);
          throw new Error("socket hang up");
        };
        const stored = await archive.put(stream(bytes));
        expect(stored.sha256, lost[0]).toBe(sha256Of(bytes));
        fake.after = () => {};
        expect(await archive.get(stored.sha256), lost[0]).toEqual(bytes);
        if (lost.length === 0) break;
      }
    },
  );

  it.each(Object.entries(sizes))(
    "says UNAVAILABLE for a content %s when it stops for good, and never shows a part of it",
    async (_, size) => {
      const bytes = bytesOf(size);
      for (let last = 0; ; last++) {
        const { fake, archive } = bucket();
        fake.before = () => {
          if (fake.calls.length > last) throw s3Error("ServiceUnavailable", 503);
        };
        const error = await archive.put(stream(bytes)).then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        const when = `no answer after call ${last}`;
        fake.before = () => {};
        const shown = fake.objects.get(archive.keyOf(sha256Of(bytes)));
        if (shown) expect(new Uint8Array(shown), when).toEqual(bytes);
        if (error === undefined) {
          expect(shown, when).toBeDefined();
          if (fake.calls.length <= last) break;
          continue;
        }
        expect(error, when).toMatchObject({ code: "UNAVAILABLE" });
        // The store is back: the same content goes in.
        await archive.put(stream(bytes));
        expect(await archive.get(sha256Of(bytes)), when).toEqual(bytes);
      }
    },
  );

  it("is asked four times, then not again, and not twice for what will not pass", async () => {
    const { fake, archive } = bucket();
    for (const [error, calls] of [
      [s3Error("InternalError", 500), 4],
      [s3Error("SlowDown", 503), 4],
      [s3Error("TooManyRequests", 429), 4],
      [s3Error("BadDigest", 400), 4],
      [new Error("connect ECONNREFUSED"), 4],
      [s3Error("AccessDenied", 403), 1],
      [s3Error("NoSuchBucket", 404), 1],
    ] as const) {
      fake.before = () => {
        throw error;
      };
      for (const call of [() => archive.put(bytesOf(10)), () => archive.get("0".repeat(64))]) {
        fake.calls.length = 0;
        await expect(call(), error.message).rejects.toMatchObject({
          code: "UNAVAILABLE",
          cause: error,
        });
        expect(fake.calls, error.message).toHaveLength(calls);
      }
    }
  });

  it("closes the source of a write that stops, whenever it stops", async () => {
    for (let failing = 1; failing <= 8; failing++) {
      const { fake, archive } = bucket({ attempts: 1 });
      fake.before = () => {
        if (fake.calls.length >= failing) throw s3Error("ServiceUnavailable", 503);
      };
      let open = 0;
      async function* source() {
        open++;
        try {
          yield* stream(bytesOf(4 * PART));
        } finally {
          open--;
        }
      }
      await expect(archive.put(source()), `call ${failing}`).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(open, `call ${failing}`).toBe(0);
    }
  });

  it("tries again a copy that the store gave up after it had begun to answer 200", async () => {
    const { fake, archive } = bucket();
    let refusals = 1;
    const copyObject = fake.copyObject.bind(fake);
    fake.copyObject = async (input, options) => {
      if (refusals-- > 0) throw s3Error("InternalError", 200);
      return copyObject(input, options);
    };
    const bytes = bytesOf(3 * PART);
    await archive.put(stream(bytes));
    expect(await archive.get(sha256Of(bytes))).toEqual(bytes);
  });

  it("does not keep a call that never answers", async () => {
    const { fake, archive } = bucket({ timeoutMs: 10, attempts: 2 });
    const aborted: string[] = [];
    fake.before = (call, signal) =>
      new Promise((_, reject) => {
        signal?.addEventListener("abort", () => {
          aborted.push(call);
          reject(new Error("aborted"));
        });
      });
    const sha256 = "0".repeat(64);
    for (const call of [
      () => archive.put(bytesOf(10)),
      () => archive.put(stream(bytesOf(3 * PART))),
      () => archive.get(sha256),
      () => archive.stat(sha256),
      () => archive.remove(sha256),
      async () => {
        for await (const _ of archive.list()) throw new Error("nothing to list");
      },
    ]) {
      fake.calls.length = 0;
      aborted.length = 0;
      const error = await call().catch((thrown: unknown) => thrown);
      expect(error).toMatchObject({ code: "UNAVAILABLE" });
      expect((error as Error).message).toContain("no answer after");
      expect(aborted).toEqual(fake.calls);
      expect(fake.calls).toHaveLength(2);
    }
  });
});

describe("a download from S3", () => {
  it("goes on from where it was cut, and reads no byte twice", async () => {
    const { fake, archive } = bucket();
    const bytes = bytesOf(10 * PART);
    const { sha256 } = await archive.put(bytes);
    fake.calls.length = 0;
    fake.cutAfter = 1.5 * PART;
    expect(await archive.get(sha256)).toEqual(bytes);
    const key = archive.keyOf(sha256);
    expect(fake.calls).toEqual([
      `getObject ${key}`,
      ...[1500, 3000, 4500, 6000, 7500, 9000].map((from) => `getObject ${key} bytes=${from}-`),
    ]);
  });

  it("goes on with a store that does not know ranges", async () => {
    const { fake, archive } = bucket();
    const bytes = bytesOf(3 * PART);
    const { sha256 } = await archive.put(bytes);
    const getObject = fake.getObject.bind(fake);
    let cut = true;
    fake.getObject = async ({ Bucket, Key }) => {
      fake.cutAfter = cut ? 1.5 * PART : Number.POSITIVE_INFINITY;
      cut = false;
      return getObject({ Bucket, Key });
    };
    expect(await archive.get(sha256)).toEqual(bytes);
  });

  it("that brings nothing more is given up, as the store's failure", async () => {
    const { fake, archive } = bucket();
    const { sha256 } = await archive.put(bytesOf(3 * PART));
    fake.cutAfter = 0;
    fake.calls.length = 0;
    await expect(archive.get(sha256)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(fake.calls).toHaveLength(4);
  });

  it("that stalls is cut, and goes on", async () => {
    const { fake, archive } = bucket({ timeoutMs: 10 });
    const bytes = bytesOf(3 * PART);
    const { sha256 } = await archive.put(bytes);
    const getObject = fake.getObject.bind(fake);
    let stalls = 1;
    fake.getObject = async (input, options) => {
      const answer = await getObject(input, options);
      if (stalls-- <= 0) return answer;
      async function* stalling() {
        let sent = 0;
        for await (const chunk of answer.Body as AsyncIterable<Uint8Array>) {
          if (sent++ === 1) await new Promise(() => {});
          yield chunk;
        }
      }
      return { ...answer, Body: stalling() };
    };
    expect(await archive.get(sha256)).toEqual(bytes);
    expect(fake.calls.at(-1)).toContain("bytes=1000-");
  });

  it("that stalls gives its connection back", async () => {
    const { fake, archive } = bucket({ timeoutMs: 10, attempts: 2 });
    const { sha256 } = await archive.put(bytesOf(3 * PART));
    const bodies: Readable[] = [];
    const signals: AbortSignal[] = [];
    fake.getObject = async (_, options) => {
      const Body = new Readable({ read() {} }); // open, and silent
      Body.on("error", () => undefined);
      bodies.push(Body);
      if (options?.abortSignal) signals.push(options.abortSignal);
      return { Body, ContentLength: 3 * PART, ETag: "tag" };
    };
    await expect(archive.get(sha256)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(bodies.map((body) => body.destroyed)).toEqual([true, true]);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it("is not made of two versions of the object, and is no larger than announced", async () => {
    const { fake, archive } = bucket();
    const bytes = bytesOf(3 * PART);
    const { sha256 } = await archive.put(bytes);
    fake.cutAfter = 1.5 * PART;
    const reading = archive.read(sha256)[Symbol.asyncIterator]();
    await reading.next();
    fake.objects.set(archive.keyOf(sha256), bytesOf(3 * PART)); // replaced between two answers
    const rest = async () => {
      while (!(await reading.next()).done);
    };
    await expect(rest()).rejects.toMatchObject({ code: "UNAVAILABLE" });

    async function* endless() {
      for (;;) yield new Uint8Array(PART);
    }
    fake.getObject = async () => ({ Body: endless(), ContentLength: 3 * PART, ETag: "tag" });
    await expect(archive.get(sha256)).rejects.toMatchObject({ code: "CORRUPTED" });
  });

  it("is refused when the whole that came in pieces is not the object", async () => {
    const { fake, archive } = bucket();
    const bytes = bytesOf(3 * PART);
    const { sha256 } = await archive.put(bytes);
    const damaged = bytes.slice();
    damaged[2500] = (damaged[2500] ?? 0) ^ 1;
    fake.objects.set(archive.keyOf(sha256), damaged);
    fake.cutAfter = 1.5 * PART;
    await expect(archive.get(sha256)).rejects.toMatchObject({ code: "CORRUPTED" });
  });
});

describe("a listing of S3", () => {
  it("asks for a page at a time, goes on after an address, and tells of what is no object", async () => {
    const { fake, archive } = bucket();
    for (let i = 0; i < 7; i++) await archive.put(new Uint8Array([i]));
    fake.objects.set("production/objects/README", new Uint8Array(1));
    fake.objects.set(`production/objects/00/00/${"f".repeat(64)}`, new Uint8Array(1));
    fake.objects.set(`test/objects/00/00/${"0".repeat(64)}`, new Uint8Array(1));
    fake.calls.length = 0;
    const strays: string[] = [];
    const found: string[] = [];
    for await (const { sha256 } of archive.list({ stray: (path) => strays.push(path) })) {
      found.push(sha256);
    }
    expect(found).toEqual(
      Array.from({ length: 7 }, (_, i) => sha256Of(new Uint8Array([i]))).sort(),
    );
    expect(strays.sort()).toEqual([`objects/00/00/${"f".repeat(64)}`, "objects/README"]);
    expect(fake.calls).toHaveLength(3); // nine keys, three a page
    // A page that says there are more, and not how to have them, is not the end.
    const listObjectsV2 = fake.listObjectsV2.bind(fake);
    fake.listObjectsV2 = async (input, options) => {
      const { Contents, IsTruncated } = await listObjectsV2(input, options);
      return { Contents, IsTruncated };
    };
    const all = async () => {
      for await (const _ of archive.list());
    };
    await expect(all()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    fake.listObjectsV2 = listObjectsV2;
    // A listing that is not read to its end asks for no more.
    fake.calls.length = 0;
    for await (const _ of archive.list()) break;
    expect(fake.calls).toHaveLength(1);
  });
});
