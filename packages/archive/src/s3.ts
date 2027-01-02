import { createHash } from "node:crypto";
import {
  ArchiveError,
  answering,
  type Content,
  checkAddress,
  chunksOf,
  concat,
  corrupted,
  mismatch,
  notFound,
  type PutOptions,
  type PutResult,
  type RemovableArchive,
  type Sha256,
  unavailable,
} from "./archive.ts";

/**
 * The calls the S3 backend makes, as the `S3` client of `@aws-sdk/client-s3` (version 3) names
 * them: pass `new S3({ region, endpoint, ... })` as it is. Any S3-compatible store that supports
 * conditional writes (`If-None-Match: *`) and SHA-256 checksums works. The package does not depend
 * on the AWS SDK; `s3-server.test.ts` checks that the SDK's client is accepted as it is.
 */
export interface S3Client {
  putObject(input: {
    Bucket: string;
    Key: string;
    Body: Uint8Array;
    ContentLength: number;
    /** `*`: fail with 412 Precondition Failed when the key exists. */
    IfNoneMatch?: string;
    /** The SHA-256 of the body in base64: the store refuses a body that does not match it. */
    ChecksumSHA256: string;
  }): Promise<unknown>;
  getObject(input: {
    Bucket: string;
    Key: string;
  }): Promise<{ Body?: unknown; ContentLength?: number | undefined }>;
  headObject(input: {
    Bucket: string;
    Key: string;
  }): Promise<{ ContentLength?: number | undefined }>;
  /** Only for retention (`remove`). */
  deleteObject(input: { Bucket: string; Key: string }): Promise<unknown>;
}

export interface S3ArchiveOptions {
  bucket: string;
  /** Put before every key, such as `production/`. Default none. */
  prefix?: string;
}

/** The HTTP status of an error of the AWS SDK, or of a store that answers like it. */
function status(error: unknown): number | undefined {
  const metadata = (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata;
  return metadata?.httpStatusCode;
}

/** The key has no object. A bucket that does not exist is a 404 too, and says nothing of the key. */
const isMissing = (error: unknown) => {
  const name = (error as { name?: string } | undefined)?.name;
  if (name === "NoSuchBucket") return false;
  return status(error) === 404 || name === "NoSuchKey" || name === "NotFound";
};

/** A conditional write is refused with 412 when the key exists. */
const isTaken = (error: unknown) => status(error) === 412;
/** And with 409 while another write of the key is in progress: nobody knows yet how it ends. */
const isContended = (error: unknown) => status(error) === 409;
/** Tries of a write that other writes of the same key get in the way of, and the wait between them. */
const CONTENDED_TRIES = 5;
const CONTENDED_WAIT_MS = 100;

/** The chunks of the body of a `getObject` answer: a Node.js stream, a web stream, or bytes. */
async function* bodyOf(body: unknown): AsyncIterable<Uint8Array> {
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

/**
 * The archive in an S3 bucket: one object per key `<prefix>objects/<2 hex>/<2 hex>/<64 hex>`.
 *
 * - A write sends the SHA-256 of the body, so the store refuses bytes damaged on the way, and
 *   `If-None-Match: *`, so it never replaces an object: two writers of the same bytes store them
 *   once, and S3 makes an object visible whole or not at all.
 * - The whole content is held in memory to be hashed before it is sent: one object is at most
 *   what a single PUT takes (5 GiB on AWS) and what the process can hold. Large files would need
 *   a multipart upload, which this backend does not do yet.
 * - Every read is checked against the address, as on the filesystem.
 */
export class S3Archive implements RemovableArchive {
  readonly #client: S3Client;
  readonly #bucket: string;
  readonly #prefix: string;

  constructor(client: S3Client, options: S3ArchiveOptions) {
    this.#client = client;
    this.#bucket = options.bucket;
    this.#prefix = options.prefix ?? "";
  }

  /** The key of an object. */
  keyOf(sha256: Sha256): string {
    checkAddress(sha256);
    return `${this.#prefix}objects/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
  }

  async put(content: Content, options: PutOptions = {}): Promise<PutResult> {
    if (options.expectedSha256 !== undefined) checkAddress(options.expectedSha256);
    const chunks: Uint8Array[] = [];
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of chunksOf(content)) {
      hash.update(chunk);
      chunks.push(chunk);
      size += chunk.length;
    }
    const digest = hash.digest();
    const sha256 = digest.toString("hex");
    if (options.expectedSha256 !== undefined && options.expectedSha256 !== sha256) {
      throw mismatch(options.expectedSha256, sha256);
    }
    const body = concat(chunks, size);
    const request = {
      Bucket: this.#bucket,
      Key: this.keyOf(sha256),
      Body: body,
      ContentLength: size,
      ChecksumSHA256: digest.toString("base64"),
    };
    const created = await answering("store the object", sha256, () => this.#store(sha256, request));
    return { sha256, size, created };
  }

  /** Sends an object; false when it was there. */
  async #store(sha256: Sha256, request: Parameters<S3Client["putObject"]>[0]): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.#client.putObject({ ...request, IfNoneMatch: "*" });
        return true;
      } catch (error) {
        if (!(isTaken(error) || (isContended(error) && attempt < CONTENDED_TRIES))) throw error;
        if (isTaken(error)) {
          const stored = await this.#check(sha256);
          if (stored === "whole") return false;
          // The good bytes just hashed replace the damaged ones: the only write over an object.
          if (stored === "damaged") {
            await this.#client.putObject(request);
            return false;
          }
          // Removed since the store refused the write.
          if (attempt >= CONTENDED_TRIES) throw error;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, CONTENDED_WAIT_MS * attempt));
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
    const key = this.keyOf(sha256);
    const answer = await answering("read the object", sha256, async () => {
      try {
        return await this.#client.getObject({ Bucket: this.#bucket, Key: key });
      } catch (error) {
        throw isMissing(error) ? notFound(sha256) : error;
      }
    });
    const hash = createHash("sha256");
    let size = 0;
    // The last chunk waits until the address is checked, as on the filesystem.
    let pending: Uint8Array | undefined;
    const body = bodyOf(answer.Body)[Symbol.asyncIterator]();
    try {
      for (;;) {
        const { done, value: chunk } = await answering("read the object", sha256, () =>
          body.next(),
        );
        if (done) break;
        hash.update(chunk);
        size += chunk.length;
        if (pending) yield pending;
        pending = chunk;
      }
    } finally {
      // Frees the connection of a reader that stops early; its failure hides nothing.
      await body.return?.()?.catch(() => undefined);
    }
    const actual = hash.digest("hex");
    if (actual !== sha256) {
      // An answer cut before its end says nothing of the object, which a new call may read whole.
      const stored = answer.ContentLength ?? (await this.stat(sha256))?.size ?? 0;
      if (size < stored) {
        const cause = `the answer stopped after ${size} of ${stored} bytes`;
        throw unavailable("read the object", cause, sha256);
      }
      throw corrupted(sha256, actual);
    }
    if (pending) yield pending;
  }

  async stat(sha256: Sha256): Promise<{ size: number } | undefined> {
    const key = this.keyOf(sha256);
    return answering("look for the object", sha256, async () => {
      try {
        const { ContentLength } = await this.#client.headObject({ Bucket: this.#bucket, Key: key });
        if (ContentLength === undefined) throw new Error("the store does not say its size");
        return { size: ContentLength };
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      }
    });
  }

  async has(sha256: Sha256): Promise<boolean> {
    return (await this.stat(sha256)) !== undefined;
  }

  /**
   * S3 answers a delete of a missing key with success: the existence is asked first. The delete is
   * sent all the same, as the existence of a key says nothing of a bucket that is not there.
   */
  async remove(sha256: Sha256): Promise<boolean> {
    const key = this.keyOf(sha256);
    const there = await this.has(sha256);
    await answering("remove the object", sha256, () =>
      this.#client.deleteObject({ Bucket: this.#bucket, Key: key }),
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
