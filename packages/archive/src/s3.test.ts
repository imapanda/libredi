import { AwsClient } from "aws4fetch";
import { describe, expect, it } from "vitest";
import { archiveContract } from "./contract.ts";
import { S3Archive } from "./s3.ts";

/*
 * The S3 driver against a server that speaks S3, when LIBREDI_TEST_S3_ENDPOINT names one with a
 * bucket `libredi` (scripts/test-archive.sh starts one); skipped otherwise.
 */

const endpoint = process.env["LIBREDI_TEST_S3_ENDPOINT"] ?? "";
const credentials = { accessKeyId: "test", secretAccessKey: "test", region: "us-east-1" };
let run = 0;

describe.skipIf(endpoint === "")("the S3 archive", () => {
  archiveContract("s3", () => {
    const prefix = `run-${Date.now()}-${run++}/`;
    const raw = new AwsClient({ ...credentials, service: "s3" });
    return {
      archive: new S3Archive({ endpoint, bucket: "libredi", prefix, ...credentials }),
      // S3Mock ignores If-None-Match; AWS honours it.
      exclusiveWrites: process.env["LIBREDI_TEST_S3_EXCLUSIVE"] === "true",
      async corrupt(sha256, bytes) {
        // An overwrite without the conditions of the driver, as an operator could.
        const response = await raw.fetch(`${endpoint}/libredi/${prefix}${sha256}`, {
          method: "PUT",
          body: bytes,
        });
        expect(response.ok).toBe(true);
      },
    };
  });

  it("says when the server refuses, as a storage failure", async () => {
    const archive = new S3Archive({ endpoint, bucket: "no-such-bucket", ...credentials });
    await expect(archive.put(new TextEncoder().encode("x"))).rejects.toMatchObject({
      code: "STORAGE_FAILED",
    });
  });
});

describe("the S3 archive, without a server", () => {
  it("trims the slashes after the endpoint, however many", async () => {
    const urls: string[] = [];
    const archive = new S3Archive({
      endpoint: `http://s3.test${"/".repeat(10_000)}`,
      bucket: "b",
      ...credentials,
      fetch: async (request) => {
        urls.push((request as Request).url);
        return new Response(null, { status: 404 });
      },
    });
    expect(await archive.has("a".repeat(64))).toBe(false);
    expect(urls).toEqual([`http://s3.test/b/${"a".repeat(64)}`]);
  });

  it("refuses a prefix that is not folder names", () => {
    expect(
      () => new S3Archive({ endpoint: "http://s3", bucket: "b", prefix: "../x/", ...credentials }),
    ).toThrow("must be folder names ending with /");
  });

  it("says when the server cannot be reached, as a storage failure", async () => {
    const archive = new S3Archive({
      endpoint: "http://s3.invalid",
      bucket: "b",
      ...credentials,
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(archive.has("a".repeat(64))).rejects.toMatchObject({ code: "STORAGE_FAILED" });
  });
});
