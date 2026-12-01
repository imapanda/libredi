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

  async putObject(input: Parameters<S3Client["putObject"]>[0]): Promise<unknown> {
    this.calls.push(`putObject ${input.Key}${input.IfNoneMatch ? " if-none-match" : ""}`);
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

  async getObject(input: { Bucket: string; Key: string }): Promise<{ Body?: unknown }> {
    this.calls.push(`getObject ${input.Key}`);
    const found = this.objects.get(input.Key);
    if (!found) throw s3Error("NoSuchKey", 404);
    const bytes: Uint8Array = found;
    const size = this.chunkSize;
    async function* body(): AsyncIterable<Uint8Array> {
      for (let offset = 0; offset < bytes.length; offset += size) {
        yield bytes.slice(offset, offset + size);
      }
    }
    return { Body: body() };
  }

  async deleteObject(input: { Bucket: string; Key: string }): Promise<unknown> {
    this.calls.push(`deleteObject ${input.Key}`);
    this.objects.delete(input.Key);
    return {};
  }

  async headObject(input: { Bucket: string; Key: string }): Promise<{ ContentLength?: number }> {
    this.calls.push(`headObject ${input.Key}`);
    const bytes = this.objects.get(input.Key);
    if (!bytes) throw s3Error("NotFound", 404);
    return { ContentLength: bytes.length };
  }
}
