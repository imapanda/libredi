import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { PGMQ_SQL_SHA256, PGMQ_SQL_URL } from "./testing.ts";

describe("the pgmq of the tests", () => {
  it("is the file and the checksum that infra/postgres installs", async () => {
    const dockerfile = await readFile(
      new URL("../../../infra/postgres/Dockerfile", import.meta.url),
      "utf8",
    );
    expect(dockerfile).toContain(`--checksum=sha256:${PGMQ_SQL_SHA256}`);
    expect(dockerfile).toContain(PGMQ_SQL_URL);
    // The checksum is the one of that URL, not of another line.
    const at = dockerfile.indexOf(PGMQ_SQL_SHA256);
    expect(dockerfile.indexOf(PGMQ_SQL_URL, at) - at).toBeLessThan(200);
  });
});
