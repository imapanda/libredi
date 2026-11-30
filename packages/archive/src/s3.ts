import { AwsClient } from "aws4fetch";
import { type Archive, ArchiveError, checkAddress, sha256Of, verified } from "./archive.ts";

/*
 * The archive in an S3 bucket (AWS, or any server that speaks the S3 API), one object per file,
 * under `<prefix><sha256>`. Requests are signed (Signature Version 4) and sent with fetch.
 *
 * - A file is written with `If-None-Match: *`, so that the server refuses to replace an object
 *   (412): two writers of the same bytes end with one object. A server that ignores the header
 *   (S3Mock, older servers) lets the second write the same bytes again, which changes nothing
 *   but tells both writers that they created the file. AWS honours it (since 2024).
 * - The SHA-256 goes with the bytes (`x-amz-checksum-sha256`), so that the server refuses bytes
 *   damaged on the way; and the bytes read are checked again, as on a filesystem.
 * - Lock the bucket against deletion and overwrite where the server can (S3 Object Lock, a
 *   lifecycle rule for retention): the archive is meant never to change.
 */

export interface S3ArchiveOptions {
  /** The S3 endpoint: `https://s3.eu-west-3.amazonaws.com`, or a server of your own. */
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** Before every key, such as `libredi/production/`. Default none. */
  readonly prefix?: string;
  /** For tests: the fetch to use. */
  readonly fetch?: typeof fetch;
}

const PREFIX = /^([a-z0-9][a-z0-9._-]*\/)*$/;

export class S3Archive implements Archive {
  readonly #client: AwsClient;
  readonly #base: string;
  readonly #fetch: typeof fetch;

  constructor(options: S3ArchiveOptions) {
    const prefix = options.prefix ?? "";
    if (!PREFIX.test(prefix)) {
      throw new Error(`the prefix ${JSON.stringify(prefix)} must be folder names ending with /`);
    }
    this.#client = new AwsClient({
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      region: options.region,
      service: "s3",
    });
    // Without its trailing slashes; a loop, as a regular expression would be slow on many of them.
    let end = options.endpoint.length;
    while (end > 0 && options.endpoint[end - 1] === "/") end--;
    this.#base = `${options.endpoint.slice(0, end)}/${encodeURIComponent(options.bucket)}/${prefix}`;
    this.#fetch = options.fetch ?? fetch;
  }

  async #send(sha256: string, init: RequestInit): Promise<Response> {
    try {
      const request = await this.#client.sign(`${this.#base}${sha256}`, init);
      return await this.#fetch(request);
    } catch (error) {
      throw new ArchiveError(
        "STORAGE_FAILED",
        `cannot reach the archive for ${sha256}: ${error instanceof Error ? error.message : String(error)}`,
        sha256,
        { cause: error },
      );
    }
  }

  #refused(what: string, sha256: string, response: Response): ArchiveError {
    return new ArchiveError(
      "STORAGE_FAILED",
      `the archive refused to ${what} ${sha256}: HTTP ${response.status}`,
      sha256,
    );
  }

  async put(bytes: Uint8Array) {
    const sha256 = sha256Of(bytes);
    const stored = { sha256, size: bytes.length };
    if (await this.has(sha256)) return { ...stored, created: false };
    const response = await this.#send(sha256, {
      method: "PUT",
      body: bytes,
      headers: {
        "content-type": "application/octet-stream",
        "if-none-match": "*",
        "x-amz-checksum-sha256": Buffer.from(sha256, "hex").toString("base64"),
      },
    });
    await response.body?.cancel();
    // 412: another writer stored the same bytes first.
    if (response.status === 412) return { ...stored, created: false };
    if (!response.ok) throw this.#refused("store", sha256, response);
    return { ...stored, created: true };
  }

  async get(sha256: string) {
    checkAddress(sha256);
    const response = await this.#send(sha256, { method: "GET" });
    if (response.status === 404) {
      await response.body?.cancel();
      throw new ArchiveError("NOT_FOUND", `no file at ${sha256}`, sha256);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw this.#refused("read", sha256, response);
    }
    return verified(sha256, new Uint8Array(await response.arrayBuffer()));
  }

  async has(sha256: string) {
    checkAddress(sha256);
    const response = await this.#send(sha256, { method: "HEAD" });
    await response.body?.cancel();
    if (response.status === 404) return false;
    if (!response.ok) throw this.#refused("look for", sha256, response);
    return true;
  }
}
