// The conformance suite against a real S3-compatible server, through the AWS SDK v3 client that
// production uses: request signing, `If-None-Match: *`, `x-amz-checksum-sha256` and the error codes
// as a server sends them, which the in-process fake only imitates. Skipped unless
// LIBREDI_TEST_S3_ENDPOINT is set: `scripts/test-archive-s3.sh` starts a server and sets it.
import { randomUUID } from "node:crypto";
import { S3 } from "@aws-sdk/client-s3";
import { beforeAll, describe, expect, it } from "vitest";
import { archiveConformance } from "./conformance.ts";
import { S3Archive } from "./s3.ts";

const endpoint = process.env["LIBREDI_TEST_S3_ENDPOINT"];
const bucket = process.env["LIBREDI_TEST_S3_BUCKET"] ?? "libredi";

describe.skipIf(endpoint === undefined)("the S3 archive on a real server", () => {
  const client = new S3({
    endpoint: endpoint ?? "http://127.0.0.1:1",
    region: "us-east-1",
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env["LIBREDI_TEST_S3_ACCESS_KEY"] ?? "libredi",
      secretAccessKey: process.env["LIBREDI_TEST_S3_SECRET_KEY"] ?? "libredi-secret",
    },
  });

  beforeAll(async () => {
    await client.createBucket({ Bucket: bucket }).catch((error: { name?: string }) => {
      if (error.name !== "BucketAlreadyOwnedByYou") throw error;
    });
  });

  // Each archive under a prefix of its own, so the tests do not see each other's objects.
  archiveConformance("S3 (server)", {
    create: async () => new S3Archive(client, { bucket, prefix: `${randomUUID()}/` }),
    damage: async (archive, sha256, bytes) => {
      // A plain write, without the condition the archive sends: as an operator or a fault would.
      await client.putObject({
        Bucket: bucket,
        Key: (archive as S3Archive).keyOf(sha256),
        Body: bytes,
      });
    },
  });

  it("refuses, on the server, a body that does not match its checksum", async () => {
    // The protection the archive relies on, checked on the server rather than assumed.
    const error = await client
      .putObject({
        Bucket: bucket,
        Key: `${randomUUID()}/bad`,
        Body: new TextEncoder().encode("received"),
        ChecksumSHA256: "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
      })
      .then(
        () => undefined,
        (thrown: { name?: string; $metadata?: { httpStatusCode?: number } }) => thrown,
      );
    expect(error?.$metadata?.httpStatusCode).toBe(400);
  });
});
