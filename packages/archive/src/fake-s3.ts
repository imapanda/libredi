import { createHash } from "node:crypto";
import type { S3Client } from "./s3.ts";

/** An error as the AWS SDK throws it: a name and the HTTP status in `$metadata`. */
export function s3Error(name: string, httpStatusCode: number): Error {
  return Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });
}

type Input<Call extends keyof S3Client> = Parameters<S3Client[Call]>[0];

/**
 * An S3 bucket in memory that answers as AWS does for the calls of `S3Archive`: 404 `NoSuchKey`
 * and `NotFound`, 412 for `If-None-Match: *` on a key that exists, 400 `BadDigest` for a body that
 * does not match its `ChecksumSHA256`, pages of listings, uploads in parts that are an object only
 * once complete. Bodies come back as a stream of chunks. For tests: no network, no account.
 */
export class FakeS3 implements S3Client {
  readonly objects = new Map<string, Uint8Array>();
  readonly #storedAt = new Map<string, Date>();
  /** The uploads in parts that are neither complete nor aborted. */
  readonly uploads = new Map<string, Map<number, { bytes: Uint8Array; tag: string }>>();
  /** Bytes per chunk of a body read back, to exercise streaming. */
  chunkSize = 1000;
  /** Keys per page of a listing: 1,000 on AWS, fewer here so that a small one has several. */
  pageSize = 3;
  /** Every call, for assertions. */
  readonly calls: string[] = [];
  /** Called before each call takes effect: what it throws, or waits for, is the answer. For faults. */
  before: (call: string, signal?: AbortSignal) => void | Promise<void> = () => {};
  /** Called once a call took effect: what it throws is an answer that was lost on the way. */
  after: (call: string) => void = () => {};
  #made = 0;
  /** The bytes of a body after which the connection of a read is cut, without an error. */
  cutAfter = Number.POSITIVE_INFINITY;

  async #call(call: string, options?: { abortSignal?: AbortSignal }): Promise<void> {
    this.calls.push(call);
    await this.before(call, options?.abortSignal);
  }

  /** The answer of the last call made, unless it is lost. */
  #answer<T>(call: string, answer: T): T {
    this.after(call);
    return answer;
  }

  #checked(input: { Body: Uint8Array; ContentLength: number; ChecksumSHA256: string }): Uint8Array {
    const digest = createHash("sha256").update(input.Body).digest("base64");
    if (digest !== input.ChecksumSHA256) throw s3Error("BadDigest", 400);
    if (input.ContentLength !== input.Body.length) throw s3Error("IncompleteBody", 400);
    return input.Body.slice();
  }

  #set(key: string, bytes: Uint8Array): void {
    this.objects.set(key, bytes);
    this.#storedAt.set(key, new Date());
  }

  async putObject(input: Input<"putObject">, options?: { abortSignal?: AbortSignal }) {
    await this.#call(`putObject ${input.Key}${input.IfNoneMatch ? " if-none-match" : ""}`, options);
    const bytes = this.#checked(input);
    if (input.IfNoneMatch === "*" && this.objects.has(input.Key)) {
      throw s3Error("PreconditionFailed", 412);
    }
    this.#set(input.Key, bytes);
    return this.#answer("putObject", {});
  }

  async getObject(input: Input<"getObject">, options?: { abortSignal?: AbortSignal }) {
    await this.#call(`getObject ${input.Key}${input.Range ? ` ${input.Range}` : ""}`, options);
    const found = this.objects.get(input.Key);
    if (!found) throw s3Error("NoSuchKey", 404);
    const ETag = `"${createHash("md5").update(found).digest("hex")}"`;
    if (input.IfMatch !== undefined && input.IfMatch !== ETag) {
      throw s3Error("PreconditionFailed", 412);
    }
    const from = Number(/^bytes=(\d+)-$/.exec(input.Range ?? "")?.[1] ?? 0);
    if (from > 0 && from >= found.length) throw s3Error("InvalidRange", 416);
    const bytes = found.subarray(from);
    const size = this.chunkSize;
    const end = Math.min(bytes.length, this.cutAfter);
    async function* body(): AsyncIterable<Uint8Array> {
      for (let offset = 0; offset < end; offset += size) {
        yield bytes.slice(offset, Math.min(offset + size, end));
      }
    }
    return {
      Body: body() as unknown,
      ContentLength: bytes.length,
      ETag,
      ...(input.Range ? { ContentRange: `bytes ${from}-${found.length - 1}/${found.length}` } : {}),
    };
  }

  async deleteObject(input: Input<"deleteObject">, options?: { abortSignal?: AbortSignal }) {
    await this.#call(`deleteObject ${input.Key}`, options);
    this.objects.delete(input.Key);
    return this.#answer("deleteObject", {});
  }

  async headObject(input: Input<"headObject">, options?: { abortSignal?: AbortSignal }) {
    await this.#call(`headObject ${input.Key}`, options);
    const bytes = this.objects.get(input.Key);
    if (!bytes) throw s3Error("NotFound", 404);
    const LastModified = this.#storedAt.get(input.Key) ?? new Date(0);
    return { ContentLength: bytes.length, LastModified };
  }

  async listObjectsV2(input: Input<"listObjectsV2">, options?: { abortSignal?: AbortSignal }) {
    const after = input.ContinuationToken ?? input.StartAfter ?? "";
    await this.#call(`listObjectsV2 ${input.Prefix} after ${after}`, options);
    const keys = [...this.objects.keys()]
      .filter((key) => key.startsWith(input.Prefix) && key > after)
      .sort();
    const page = keys.slice(0, this.pageSize);
    return {
      Contents: page.map((Key) => ({
        Key,
        Size: this.objects.get(Key)?.length ?? 0,
        LastModified: this.#storedAt.get(Key) ?? new Date(0),
      })),
      IsTruncated: keys.length > page.length,
      ...(keys.length > page.length ? { NextContinuationToken: page.at(-1) as string } : {}),
    };
  }

  async createMultipartUpload(
    input: Input<"createMultipartUpload">,
    options?: { abortSignal?: AbortSignal },
  ) {
    await this.#call(`createMultipartUpload ${input.Key}`, options);
    const UploadId = `upload-${++this.#made}`;
    this.uploads.set(UploadId, new Map());
    return this.#answer("createMultipartUpload", { UploadId });
  }

  async uploadPart(input: Input<"uploadPart">, options?: { abortSignal?: AbortSignal }) {
    await this.#call(`uploadPart ${input.PartNumber}`, options);
    const upload = this.uploads.get(input.UploadId);
    if (!upload) throw s3Error("NoSuchUpload", 404);
    const ETag = `"tag-${input.PartNumber}-${input.Body.length}"`;
    upload.set(input.PartNumber, { bytes: this.#checked(input), tag: ETag });
    return this.#answer("uploadPart", { ETag });
  }

  async completeMultipartUpload(
    input: Input<"completeMultipartUpload">,
    options?: { abortSignal?: AbortSignal },
  ) {
    await this.#call(`completeMultipartUpload ${input.Key}`, options);
    const upload = this.uploads.get(input.UploadId);
    if (!upload) throw s3Error("NoSuchUpload", 404);
    const parts = input.MultipartUpload.Parts.map(({ PartNumber, ETag }) => {
      const part = upload.get(PartNumber);
      if (part?.tag !== ETag) throw s3Error("InvalidPart", 400);
      return part.bytes;
    });
    this.#set(input.Key, new Uint8Array(Buffer.concat(parts)));
    this.uploads.delete(input.UploadId);
    return this.#answer("completeMultipartUpload", {});
  }

  async abortMultipartUpload(
    input: Input<"abortMultipartUpload">,
    options?: { abortSignal?: AbortSignal },
  ) {
    await this.#call(`abortMultipartUpload ${input.Key}`, options);
    this.uploads.delete(input.UploadId);
    return {};
  }

  async copyObject(input: Input<"copyObject">, options?: { abortSignal?: AbortSignal }) {
    await this.#call(
      `copyObject ${input.Key}${input.IfNoneMatch ? " if-none-match" : ""}`,
      options,
    );
    if (input.IfNoneMatch === "*" && this.objects.has(input.Key)) {
      throw s3Error("PreconditionFailed", 412);
    }
    const from = decodeURIComponent(input.CopySource.replace(/\+/g, " "));
    const source = this.objects.get(from.slice(from.indexOf("/") + 1));
    if (!source) throw s3Error("NoSuchKey", 404);
    this.#set(input.Key, source);
    return this.#answer("copyObject", {});
  }
}
