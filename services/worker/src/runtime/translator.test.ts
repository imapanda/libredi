import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Mapping } from "@libredi/mapping";
import { PermanentError } from "@libredi/queue";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MappingFailed } from "../pipeline/ports.ts";
import { HttpTranslator } from "./translator.ts";

// What the worker does with each answer of the translator (#439): a refusal that a retry cannot
// change is given up at once; an outage is retried.

let server: Server;
let base = "";
/** The status the next request gets. */
let status = 200;

beforeAll(async () => {
  server = createServer((_request, response) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        status === 200
          ? { output: { sha256: "b".repeat(64) } }
          : { code: "TIMEOUT", field: "number", detail: `answered ${status}` },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const run = () => new HttpTranslator(base, 5000).runMapping({} as Mapping, "a".repeat(64));

describe("the translator client", () => {
  it("gives the reference of the output", async () => {
    status = 200;
    await expect(run()).resolves.toBe("b".repeat(64));
  });

  it("fails the message on a 422: the mapping fails on this document", async () => {
    status = 422;
    await expect(run()).rejects.toBeInstanceOf(MappingFailed);
  });

  it.each([400, 404, 413])(
    "gives the job up on a %i, which a retry would get again",
    async (code) => {
      status = code;
      await expect(run()).rejects.toBeInstanceOf(PermanentError);
    },
  );

  it.each([408, 429, 500, 503])("retries on a %i: the service may answer later", async (code) => {
    status = code;
    const error = await run().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PermanentError);
    expect(error).not.toBeInstanceOf(MappingFailed);
  });
});
