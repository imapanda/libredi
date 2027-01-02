import { createHash, randomBytes } from "node:crypto";
import {
  ArchiveError,
  answering,
  type Content,
  checkAddress,
  checkClaim,
  chunksOf,
  concat,
  corrupted,
  damaged,
  isAddress,
  isClaim,
  type ListableArchive,
  type ListedObject,
  type ListOptions,
  mismatch,
  notFound,
  type PutOptions,
  type PutResult,
  type RemovableArchive,
  type Sha256,
  unavailable,
} from "./archive.ts";

/** What each call takes beside its input: the SDK's client passes it to its HTTP handler. */
export interface S3CallOptions {
  abortSignal?: AbortSignal;
}

interface Target {
  Bucket: string;
  Key: string;
}

/** What is sent as one body, with the SHA-256 that the store checks it against, in base64. */
interface Body {
  Body: Uint8Array;
  ContentLength: number;
  ChecksumSHA256: string;
}

/**
 * The calls the S3 backend makes, as the `S3` client of `@aws-sdk/client-s3` (version 3) names
 * them: pass `new S3({ region, endpoint, maxAttempts: 1, ... })` as it is (the archive tries again
 * by itself). Any S3-compatible store that supports conditional writes (`If-None-Match: *`) and
 * SHA-256 checksums works. The package does not depend on the AWS SDK; `s3-server.test.ts` checks
 * that the SDK's client is accepted as it is.
 */
export interface S3Client {
  /** `IfNoneMatch: "*"`: fail with 412 Precondition Failed when the key exists. */
  putObject(
    input: Target & Body & { IfNoneMatch?: string },
    options?: S3CallOptions,
  ): Promise<unknown>;
  getObject(
    input: Target & { Range?: string; IfMatch?: string },
    options?: S3CallOptions,
  ): Promise<{
    Body?: unknown;
    ContentLength?: number | undefined;
    ContentRange?: string | undefined;
    ETag?: string | undefined;
  }>;
  headObject(
    input: Target,
    options?: S3CallOptions,
  ): Promise<{ ContentLength?: number | undefined; LastModified?: Date | undefined }>;
  /** For retention (`remove`), and for the temporary key of a large write. */
  deleteObject(input: Target, options?: S3CallOptions): Promise<unknown>;
  listObjectsV2(
    input: { Bucket: string; Prefix: string; StartAfter?: string; ContinuationToken?: string },
    options?: S3CallOptions,
  ): Promise<{
    Contents?:
      | { Key?: string | undefined; Size?: number | undefined; LastModified?: Date | undefined }[]
      | undefined;
    IsTruncated?: boolean | undefined;
    NextContinuationToken?: string | undefined;
  }>;
  // A large object goes up in parts, then is copied to its address.
  createMultipartUpload(
    input: Target & { ChecksumAlgorithm: "SHA256" },
    options?: S3CallOptions,
  ): Promise<{ UploadId?: string | undefined }>;
  uploadPart(
    input: Target & Body & { UploadId: string; PartNumber: number },
    options?: S3CallOptions,
  ): Promise<{ ETag?: string | undefined }>;
  completeMultipartUpload(
    input: Target & {
      UploadId: string;
      MultipartUpload: { Parts: SentPart[] };
    },
    options?: S3CallOptions,
  ): Promise<unknown>;
  abortMultipartUpload(
    input: Target & { UploadId: string },
    options?: S3CallOptions,
  ): Promise<unknown>;
  /** `CopySource` is `<bucket>/<key>`, as in a URL. */
  copyObject(
    input: Target & { CopySource: string; IfNoneMatch?: string },
    options?: S3CallOptions,
  ): Promise<unknown>;
}

export interface S3ArchiveOptions {
  bucket: string;
  /** Put before every key, such as `production/`. Default none. */
  prefix?: string;
  /** Tries of each call before the archive says UNAVAILABLE. Default 4. */
  attempts?: number;
  /**
   * The wait before the second try, doubled for each one after it up to 5 s, and drawn at random
   * below that so that many clients do not come back together. Default 200 ms.
   */
  backoffMs?: number;
  /**
   * How long a call may take without an answer, and a download without a byte. An upload, and a copy
   * of a large object, have as much again for each 5 MiB. Default 20 s.
   */
  timeoutMs?: number;
  /**
   * The size of the parts of a large object, and the most the archive holds of a stream: a content
   * of one part at most goes up in one call. S3 takes parts of 5 MiB or more, 10,000 of them.
   * Default 8 MiB.
   */
  partSize?: number;
  /** The largest object it stores: TOO_LARGE past it. Default, and most a copy takes: 5 GiB. */
  maxSize?: number;
}

const MiB = 1024 * 1024;
const LARGEST = 5 * 1024 * MiB;
const MOST_PARTS = 10_000;
const LONGEST_WAIT = 5_000;

/** The HTTP status of an error of the AWS SDK, or of a store that answers like it. */
function status(error: unknown): number | undefined {
  const metadata = (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata;
  return metadata?.httpStatusCode;
}

const nameOf = (error: unknown): string | undefined =>
  (error as { name?: string } | undefined)?.name;

/** The key has no object. A bucket that does not exist is a 404 too, and says nothing of the key. */
const isMissing = (error: unknown) => {
  const name = nameOf(error);
  if (name === "NoSuchBucket") return false;
  return status(error) === 404 || name === "NoSuchKey" || name === "NotFound";
};

/** A conditional write is refused with 412 when the key exists. */
const isTaken = (error: unknown) => status(error) === 412;

/**
 * Errors that may pass whatever their status: bodies that arrived cut or changed, and the failures
 * that a store finds after it began to answer a long call with 200.
 */
const PASSING = new Set([
  "BadDigest",
  "IncompleteBody",
  "InternalError",
  "RequestTimeout",
  "ServiceUnavailable",
  "SlowDown",
  "XAmzContentChecksumMismatch",
  "XAmzContentSHA256Mismatch",
]);

/**
 * Whether the same call may work in a moment: no answer, a busy or failing store, a bad transfer, or
 * another write of the same key in progress (409), of which nobody knows yet how it ends.
 */
function mayPass(error: unknown): boolean {
  const code = status(error);
  return (
    code === undefined ||
    code === 408 ||
    code === 409 ||
    code === 429 ||
    code >= 500 ||
    PASSING.has(nameOf(error) ?? "")
  );
}

/** The chunks of the body of a `getObject` answer: a Node.js stream, a web stream, or bytes. */
async function* bodyOf(body: unknown): AsyncGenerator<Uint8Array> {
  if (body instanceof Uint8Array) {
    yield body;
  } else if (body !== null && typeof body === "object" && Symbol.asyncIterator in body) {
    for await (const chunk of body as AsyncIterable<Uint8Array>) yield chunk;
  } else if (body !== null && typeof body === "object" && "getReader" in body) {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    let ended = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        ended = done;
        if (done) break;
        yield value;
      }
    } finally {
      // A reader that stops before the end frees the connection.
      if (!ended) await reader.cancel().catch(() => undefined);
    }
  } else if (body !== undefined) {
    throw new TypeError("the S3 client gave a body that is not a stream of bytes");
  }
}

/** Ends a body that is not read to its end, so that its connection is free. */
function release(body: unknown): void {
  if (body !== null && typeof body === "object" && "destroy" in body) {
    (body as { destroy: () => void }).destroy();
  }
}

/** A part that the store has taken. */
interface SentPart {
  ETag: string;
  PartNumber: number;
  ChecksumSHA256: string;
}

const tooLarge = (most: number) =>
  new ArchiveError("TOO_LARGE", `The content is over the ${most} bytes the archive takes`);

/** One body of a request, with the checksum that the store verifies. */
function bodyFor(bytes: Uint8Array): Body {
  const ChecksumSHA256 = createHash("sha256").update(bytes).digest("base64");
  return { Body: bytes, ContentLength: bytes.length, ChecksumSHA256 };
}

/** A content cut in parts of `size` bytes, the last one shorter; one part at a time in memory. */
async function* partsOf(content: Content, size: number): AsyncGenerator<Uint8Array> {
  let held: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of chunksOf(content)) {
    for (let at = 0; at < chunk.length; ) {
      const taken = chunk.subarray(at, at + size - length);
      held.push(taken);
      length += taken.length;
      at += taken.length;
      if (length === size) {
        yield concat(held, length);
        held = [];
        length = 0;
      }
    }
  }
  if (length > 0) yield concat(held, length);
}

/**
 * The archive in an S3 bucket: one object per key `<prefix>objects/<2 hex>/<2 hex>/<64 hex>`.
 *
 * - A write sends the SHA-256 of each body, so the store refuses bytes damaged on the way, and
 *   `If-None-Match: *`, so it never replaces an object: two writers of the same bytes store them
 *   once, and S3 makes an object visible whole or not at all.
 * - A content larger than a part goes up in parts, one at a time in memory, to a temporary key
 *   under `<prefix>tmp/`, which the store then copies to the address. What a stopped write leaves
 *   there, and its unfinished upload, are for the lifecycle rules of the bucket (README.md).
 * - Every call has a time limit and is tried again with growing waits; a download that is cut goes on
 *   from where it stopped.
 * - Every read is checked against the address, as on the filesystem.
 */
export class S3Archive implements RemovableArchive, ListableArchive {
  readonly #client: S3Client;
  readonly #bucket: string;
  readonly #prefix: string;
  readonly #attempts: number;
  readonly #backoffMs: number;
  readonly #timeoutMs: number;
  readonly #partSize: number;
  readonly #maxSize: number;

  constructor(client: S3Client, options: S3ArchiveOptions) {
    this.#client = client;
    this.#bucket = options.bucket;
    this.#prefix = options.prefix ?? "";
    this.#attempts = options.attempts ?? 4;
    this.#backoffMs = options.backoffMs ?? 200;
    this.#timeoutMs = options.timeoutMs ?? 20_000;
    this.#partSize = options.partSize ?? 8 * MiB;
    this.#maxSize = Math.min(options.maxSize ?? LARGEST, LARGEST, this.#partSize * MOST_PARTS);
    if (!(Number.isInteger(this.#partSize) && this.#partSize > 0)) {
      throw new RangeError("partSize is a number of bytes: 5 MiB or more for a real store");
    }
    if (!(this.#attempts >= 1 && this.#timeoutMs > 0 && this.#maxSize > 0)) {
      throw new RangeError("attempts, timeoutMs and maxSize are more than 0");
    }
    if (this.#prefix !== "" && !/^[^/].*\/$/.test(this.#prefix)) {
      throw new RangeError("the prefix of an archive ends with / and does not start with one");
    }
  }

  /** The key of an object. */
  keyOf(sha256: Sha256): string {
    checkAddress(sha256);
    return `${this.#prefix}objects/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
  }

  #target(sha256: Sha256): Target {
    return { Bucket: this.#bucket, Key: this.keyOf(sha256) };
  }

  /**
   * Makes a call within its time, and again while its failure may pass. `bytes` is what the store
   * has to take or to copy before it answers.
   */
  async #call<T>(
    call: (options: S3CallOptions) => Promise<T>,
    { bytes = 0, attempts = this.#attempts }: { bytes?: number; attempts?: number } = {},
  ): Promise<T> {
    const time = Math.ceil(this.#timeoutMs * (1 + bytes / (5 * MiB)));
    for (let attempt = 1; ; attempt++) {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(new Error(`no answer after ${time} ms`)), time);
      try {
        return await call({ abortSignal: abort.signal });
      } catch (error) {
        const cause = abort.signal.aborted ? abort.signal.reason : error;
        if (attempt >= attempts || !mayPass(cause)) throw cause;
      } finally {
        clearTimeout(timer);
      }
      await this.#wait(attempt);
    }
  }

  /** Removes what a write leaves behind, once: what stays is left to the bucket's lifecycle. */
  async #discard(call: (options: S3CallOptions) => Promise<unknown>): Promise<void> {
    await this.#call(call, { attempts: 1 }).catch(() => undefined);
  }

  #wait(attempt: number): Promise<void> {
    const longest = Math.min(LONGEST_WAIT, this.#backoffMs * 2 ** (attempt - 1));
    return new Promise((resolve) => setTimeout(resolve, Math.random() * longest));
  }

  async put(content: Content, options: PutOptions = {}): Promise<PutResult> {
    const expected = options.expectedSha256;
    if (expected !== undefined) checkAddress(expected);
    const parts = partsOf(content, this.#partSize);
    try {
      // Two parts at most are held: the one that goes up, and the next, which says if it is the last.
      const held: Uint8Array[] = [];
      for (let part = await parts.next(); !part.done; part = await parts.next()) {
        held.push(part.value);
        if (held.length === 2) return await this.#putInParts(held, parts, expected);
      }
      const bytes = held[0] ?? new Uint8Array(0);
      if (bytes.length > this.#maxSize) throw tooLarge(this.#maxSize);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (expected !== undefined && expected !== sha256) throw mismatch(expected, sha256);
      const request = { ...this.#target(sha256), ...bodyFor(bytes) };
      const created = await answering("store the object", sha256, () =>
        this.#store(sha256, (condition) =>
          this.#call((call) => this.#client.putObject({ ...request, ...condition }, call), {
            bytes: bytes.length,
          }),
        ),
      );
      return { sha256, size: bytes.length, created };
    } finally {
      await parts.return(undefined); // closes the source when the write stops before its end
    }
  }

  /**
   * Writes an object that the archive does not have; false when it was there. `write` fails with 412
   * when the key is taken, if it is given the condition.
   */
  async #store(
    sha256: Sha256,
    write: (condition: { IfNoneMatch?: string }) => Promise<unknown>,
  ): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        await write({ IfNoneMatch: "*" });
        return true;
      } catch (error) {
        if (!isTaken(error)) throw error;
        const stored = await this.#check(sha256);
        if (stored === "whole") return false;
        // The good bytes just hashed replace the damaged ones: the only write over an object.
        if (stored === "damaged") {
          await write({});
          return false;
        }
        // Removed since the store refused the write.
        if (attempt >= this.#attempts) throw error;
      }
    }
  }

  /**
   * Stores a large object part by part. Its address is known once its last byte is, and a key cannot
   * change: it goes to a temporary key, and the store copies it to its address, whole or not at all.
   */
  async #putInParts(
    held: Uint8Array[],
    rest: AsyncIterable<Uint8Array>,
    expected: Sha256 | undefined,
  ): Promise<PutResult> {
    const storing = <T>(step: () => Promise<T>) =>
      answering("store the object", expected ?? null, step);
    const temporary = {
      Bucket: this.#bucket,
      Key: `${this.#prefix}tmp/${randomBytes(16).toString("hex")}.part`,
    };
    async function* parts() {
      for (let part = held.shift(); part; part = held.shift()) yield part;
      yield* rest;
    }
    const { UploadId } = await storing(() =>
      this.#call((options) =>
        this.#client.createMultipartUpload({ ...temporary, ChecksumAlgorithm: "SHA256" }, options),
      ),
    );
    if (UploadId === undefined) throw unavailable("store the object", "no upload was opened");
    const upload = { ...temporary, UploadId };
    const hash = createHash("sha256");
    let size = 0;
    let sha256: Sha256;
    try {
      const sent: SentPart[] = [];
      for await (const part of parts()) {
        size += part.length;
        if (size > this.#maxSize) throw tooLarge(this.#maxSize);
        hash.update(part);
        const body = bodyFor(part);
        const PartNumber = sent.length + 1;
        const { ETag } = await storing(() =>
          this.#call(
            (options) => this.#client.uploadPart({ ...upload, ...body, PartNumber }, options),
            { bytes: part.length },
          ),
        );
        if (ETag === undefined) throw unavailable("store the object", "a part has no tag");
        sent.push({ ETag, PartNumber, ChecksumSHA256: body.ChecksumSHA256 });
      }
      sha256 = hash.digest("hex");
      if (expected !== undefined && expected !== sha256) throw mismatch(expected, sha256);
      await storing(() => this.#complete(upload, sent, size));
    } catch (error) {
      await this.#discard((options) => this.#client.abortMultipartUpload(upload, options));
      throw error;
    }
    try {
      const source = [temporary.Bucket, ...temporary.Key.split("/")];
      const CopySource = source.map(encodeURIComponent).join("/");
      const created = await answering("store the object", sha256, async () => {
        const stored = await this.#store(sha256, (condition) =>
          this.#call(
            (options) =>
              this.#client.copyObject(
                { ...this.#target(sha256), CopySource, ...condition },
                options,
              ),
            { bytes: size },
          ),
        );
        // Each part was checked by the store; that they were all put together is checked here.
        const copy = await this.stat(sha256);
        if (copy?.size !== size) {
          throw new Error(`the store holds ${copy?.size ?? 0} of the ${size} bytes sent`);
        }
        return stored;
      });
      return { sha256, size, created };
    } finally {
      await this.#discard((options) => this.#client.deleteObject(temporary, options));
    }
  }

  /** Puts the parts of an upload together. */
  async #complete(
    upload: Target & { UploadId: string },
    Parts: SentPart[],
    bytes: number,
  ): Promise<void> {
    try {
      await this.#call(
        (options) =>
          this.#client.completeMultipartUpload({ ...upload, MultipartUpload: { Parts } }, options),
        { bytes },
      );
    } catch (error) {
      // The answer to an earlier try was lost: the upload is complete, and no longer there.
      if (nameOf(error) !== "NoSuchUpload") throw error;
      const { Bucket, Key } = upload;
      const { ContentLength } = await this.#call((options) =>
        this.#client.headObject({ Bucket, Key }, options),
      );
      if (ContentLength !== bytes) throw error;
    }
  }

  async get(sha256: Sha256): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of this.read(sha256)) {
      chunks.push(chunk);
      size += chunk.length;
    }
    return concat(chunks, size);
  }

  async *read(sha256: Sha256): AsyncIterable<Uint8Array> {
    const hash = createHash("sha256");
    // The last chunk waits until the address is checked, as on the filesystem.
    let pending: Uint8Array | undefined;
    for await (const chunk of this.#download(sha256)) {
      hash.update(chunk);
      if (pending) yield pending;
      pending = chunk;
    }
    const actual = hash.digest("hex");
    if (actual !== sha256) throw corrupted(sha256, actual);
    if (pending) yield pending;
  }

  /**
   * The bytes the store holds for an object, all of them: a download that is cut, or that stalls,
   * goes on from where it stopped. An answer that stops early says nothing of the object.
   */
  async *#download(sha256: Sha256): AsyncGenerator<Uint8Array> {
    const reading = <T>(step: () => Promise<T>) => answering("read the object", sha256, step);
    let received = 0;
    let total: number | undefined;
    let tag: string | undefined;
    for (let attempt = 1; ; attempt++) {
      const before = received;
      // Aborted once this answer is done with, whatever the reason: a body that stalls holds its
      // connection, and does not end by itself.
      const done = new AbortController();
      let body: unknown;
      let chunks: AsyncGenerator<Uint8Array> | undefined;
      let failure: unknown;
      try {
        const answer = await reading(() =>
          this.#get(sha256, received, tag, done.signal).catch((error: unknown) => {
            throw isMissing(error) ? notFound(sha256) : error;
          }),
        );
        body = answer.Body;
        tag ??= answer.ETag;
        total ??= answer.ContentLength ?? (await this.stat(sha256))?.size;
        if (total === undefined) {
          throw unavailable("read the object", "the store does not say its size", sha256);
        }
        // A store that does not know ranges gives the object from its start: skip what was read.
        let skip = received;
        if (answer.ContentRange !== undefined) {
          skip = 0;
          if (!answer.ContentRange.startsWith(`bytes ${received}-`)) {
            throw unavailable("read the object", "the store gave another range", sha256);
          }
        }
        chunks = bodyOf(body);
        for (;;) {
          const next = await this.#within(chunks.next()).catch((error: unknown) => {
            failure = error;
          });
          if (!next || next.done) break;
          const chunk = next.value.subarray(skip);
          skip -= next.value.length - chunk.length;
          if (chunk.length === 0) continue;
          received += chunk.length;
          if (received > total) throw damaged(sha256, `it is longer than its ${total} bytes`);
          yield chunk;
        }
      } finally {
        done.abort();
        release(body);
        void chunks?.return(undefined).catch(() => undefined);
      }
      if (received >= total) return; // the hash says the rest
      if (received - before >= this.#partSize) attempt = 0;
      if (attempt >= this.#attempts) {
        const cause = failure ?? `the answer stopped after ${received} of ${total} bytes`;
        throw unavailable("read the object", cause, sha256);
      }
      await this.#wait(attempt);
    }
  }

  /** Asks for an object from a byte on, as it was when its first bytes were given. */
  #get(sha256: Sha256, from: number, tag: string | undefined, done: AbortSignal) {
    const rest = from === 0 ? {} : { Range: `bytes=${from}-` };
    const same = from === 0 || tag === undefined ? {} : { IfMatch: tag };
    return this.#call(({ abortSignal }) =>
      this.#client.getObject(
        { ...this.#target(sha256), ...rest, ...same },
        { abortSignal: abortSignal ? AbortSignal.any([abortSignal, done]) : done },
      ),
    );
  }

  /** What `step` gives, or an error once it has given nothing for the time of a call. */
  async #within<T>(step: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      const time = this.#timeoutMs;
      timer = setTimeout(() => reject(new Error(`no byte for ${time} ms`)), time);
    });
    try {
      return await Promise.race([step, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async stat(sha256: Sha256): Promise<{ size: number } | undefined> {
    return answering("look for the object", sha256, async () => {
      try {
        const { ContentLength } = await this.#call((options) =>
          this.#client.headObject(this.#target(sha256), options),
        );
        if (ContentLength === undefined) throw new Error("the store does not say its size");
        return { size: ContentLength };
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      }
    });
  }

  async claim(database: string): Promise<string[]> {
    const target = {
      Bucket: this.#bucket,
      Key: `${this.#prefix}databases/${checkClaim(database)}`,
    };
    const request = { ...target, ...bodyFor(new TextEncoder().encode(database)) };
    return answering("leave the id of the database", null, async () => {
      try {
        await this.#call((options) =>
          this.#client.putObject({ ...request, IfNoneMatch: "*" }, options),
        );
      } catch (error) {
        if (!isTaken(error)) throw error;
      }
      return this.claims();
    });
  }

  async claims(): Promise<string[]> {
    const Prefix = `${this.#prefix}databases/`;
    return answering("read whose it is", null, async () => {
      // One page, of a thousand: two are too many already.
      const { Contents } = await this.#call((options) =>
        this.#client.listObjectsV2({ Bucket: this.#bucket, Prefix }, options),
      );
      const names = (Contents ?? []).map(({ Key }) => Key?.slice(Prefix.length) ?? "");
      return names.filter(isClaim).sort();
    });
  }

  async storedAt(sha256: Sha256): Promise<Date | undefined> {
    return answering("look for the object", sha256, async () => {
      try {
        const { LastModified } = await this.#call((options) =>
          this.#client.headObject(this.#target(sha256), options),
        );
        if (LastModified === undefined) throw new Error("the store does not say its date");
        return LastModified;
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      }
    });
  }

  async has(sha256: Sha256): Promise<boolean> {
    return (await this.stat(sha256)) !== undefined;
  }

  async *list(options: ListOptions = {}): AsyncIterable<ListedObject> {
    const Prefix = `${this.#prefix}objects/`;
    const StartAfter = options.after === undefined ? {} : { StartAfter: this.keyOf(options.after) };
    let token: { ContinuationToken: string } | undefined;
    do {
      const page = await answering("list the objects", null, () =>
        this.#call((callOptions) =>
          this.#client.listObjectsV2(
            { Bucket: this.#bucket, Prefix, ...(token ?? StartAfter) },
            callOptions,
          ),
        ),
      );
      // A listing that ends before the last object would read as objects that are missing.
      const next = page.NextContinuationToken;
      if (page.IsTruncated && next === undefined) {
        throw unavailable("list the objects", "the store does not say how to go on");
      }
      for (const { Key, Size, LastModified } of page.Contents ?? []) {
        if (Key === undefined) throw unavailable("list the objects", "the store gives no key");
        const sha256 = Key.slice(-64);
        if (!isAddress(sha256) || Key !== this.keyOf(sha256)) {
          options.stray?.(Key.slice(this.#prefix.length));
        } else if (Size === undefined || LastModified === undefined) {
          throw unavailable("list the objects", "the store gives no size or date", sha256);
        } else {
          yield { sha256, size: Size, storedAt: LastModified };
        }
      }
      token = next === undefined ? undefined : { ContinuationToken: next };
    } while (token !== undefined);
  }

  /**
   * S3 answers a delete of a missing key with success: the existence is asked first. The delete is
   * sent all the same, as the existence of a key says nothing of a bucket that is not there.
   */
  async remove(sha256: Sha256): Promise<boolean> {
    const there = await this.has(sha256);
    await answering("remove the object", sha256, () =>
      this.#call((options) => this.#client.deleteObject(this.#target(sha256), options)),
    );
    return there;
  }

  /** What the store holds at an address; an error of the store says nothing of it. */
  async #check(sha256: Sha256): Promise<"whole" | "damaged" | "missing"> {
    try {
      for await (const _ of this.read(sha256)) {
        // Only the check at the end matters.
      }
      return "whole";
    } catch (error) {
      if (error instanceof ArchiveError && error.code === "CORRUPTED") return "damaged";
      if (error instanceof ArchiveError && error.code === "NOT_FOUND") return "missing";
      throw error;
    }
  }
}
