import { createHash } from "node:crypto";
import type { S3Client } from "./s3.ts";

/** An error as the AWS SDK throws it: a name and the HTTP status in `$metadata`. */
function s3Error(name: string, httpStatusCode: number): Error {
  return Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });
}

/**
 * An S3 bucket in memory that answers as AWS does for the calls of `S3Archive`: 404 `NoSuchKey`
 * and `NotFound`, 412 for `If-None-Match: *` on a key that exists, 400 `BadDigest` for a body that
 * does not match its `ChecksumSHA256`. Bodies come back as a stream of chunks. For tests: no
 * network, no account.
 */
export class FakeS3 implements S3Client {
  readonly objects = new Map<string, Uint8Array>();
  /** Bytes per chunk of a body read back, to exercise streaming. */
  chunkSize = 1000;
  /** Every call, for assertions. */
  readonly calls: string[] = [];
  /** Called before each call takes effect: what it throws is the answer. For faults. */
  before: (call: string) => void = () => {};
  /** The bytes of a body after which the connection of a read is cut, without an error. */
  cutAfter = Number.POSITIVE_INFINITY;

  #call(call: string): void {
    this.calls.push(call);
    this.before(call);
  }

  async putObject(input: Parameters<S3Client["putObject"]>[0]): Promise<unknown> {
    this.#call(`putObject ${input.Key}${input.IfNoneMatch ? " if-none-match" : ""}`);
    await Promise.resolve();
    const digest = createHash("sha256").update(input.Body).digest("base64");
    if (digest !== input.ChecksumSHA256) throw s3Error("BadDigest", 400);
    if (input.ContentLength !== input.Body.length) throw s3Error("IncompleteBody", 400);
    if (input.IfNoneMatch === "*" && this.objects.has(input.Key)) {
      throw s3Error("PreconditionFailed", 412);
    }
    this.objects.set(input.Key, input.Body.slice());
    return {};
  }

  async getObject(input: {
    Bucket: string;
    Key: string;
  }): Promise<{ Body?: unknown; ContentLength?: number }> {
    this.#call(`getObject ${input.Key}`);
    const found = this.objects.get(input.Key);
    if (!found) throw s3Error("NoSuchKey", 404);
    const bytes: Uint8Array = found;
    const size = this.chunkSize;
    const end = Math.min(bytes.length, this.cutAfter);
    async function* body(): AsyncIterable<Uint8Array> {
      for (let offset = 0; offset < end; offset += size) {
        yield bytes.slice(offset, Math.min(offset + size, end));
      }
    }
    return { Body: body(), ContentLength: bytes.length };
  }

  async deleteObject(input: { Bucket: string; Key: string }): Promise<unknown> {
    this.#call(`deleteObject ${input.Key}`);
    this.objects.delete(input.Key);
    return {};
  }

  async headObject(input: { Bucket: string; Key: string }): Promise<{ ContentLength?: number }> {
    this.#call(`headObject ${input.Key}`);
    const bytes = this.objects.get(input.Key);
    if (!bytes) throw s3Error("NotFound", 404);
    return { ContentLength: bytes.length };
  }
}
