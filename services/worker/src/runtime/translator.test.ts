import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Mapping } from "@libredi/mapping";
import { PermanentError, UnavailableError } from "@libredi/queue";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MappingFailed, MappingInputUnreadable } from "../pipeline/ports.ts";
import { HttpTranslator, TranslatorUnavailable } from "./translator.ts";

// What the worker does with each answer of the translator (#439): a refusal that a retry cannot
// change is given up at once; an outage is waited for (the pipeline's side is in failures.test.ts).

let server: Server;
let base = "";
/** The status the next request gets. */
let status = 200;
/** The problem type and the reference of the output it gives, when a test says. */
let type: string | undefined;
let sha256 = "b".repeat(64);
beforeEach(() => {
  type = undefined;
  sha256 = "b".repeat(64);
});

beforeAll(async () => {
  server = createServer((_request, response) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        status === 200
          ? { output: { sha256 } }
          : { type, code: "TIMEOUT", field: "number", detail: `answered ${status}` },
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

  it.each([400, 413])("gives the job up on a %i, which a retry would get again", async (code) => {
    status = code;
    await expect(run()).rejects.toBeInstanceOf(PermanentError);
  });

  it("says that it cannot read the document on a 404", async () => {
    status = 404;
    await expect(run()).rejects.toBeInstanceOf(MappingInputUnreadable);
  });

  it.each([408, 429, 502, 503, 504])(
    "waits for the service on a %i, without spending an attempt",
    async (code) => {
      status = code;
      await expect(run()).rejects.toBeInstanceOf(TranslatorUnavailable);
    },
  );

  it("retries a 500, which the document may cause, and counts it", async () => {
    status = 500;
    const error = await run().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnavailableError);
    expect(error).not.toBeInstanceOf(PermanentError);
    expect(error).not.toBeInstanceOf(MappingFailed);
  });

  it("counts a mapping worker that the document brought down, a 503 of its own type", async () => {
    status = 503;
    type = "urn:libredi:problem:worker-failed";
    const error = await run().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnavailableError);
  });

  it("does not take a 200 without the reference of an output for an answer", async () => {
    status = 200;
    sha256 = "not a reference";
    const error = await run().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnavailableError);
  });

  it("waits for a service that nothing answers for", async () => {
    const nobody = new HttpTranslator("http://127.0.0.1:1", 5000);
    await expect(nobody.runMapping({} as Mapping, "a".repeat(64))).rejects.toMatchObject({
      name: "TranslatorUnavailable",
      code: "TRANSLATOR_UNAVAILABLE",
    });
  });

  it("stops when its job must stop, with the job's reason", async () => {
    status = 200;
    const reason = new Error("the lease was lost");
    await expect(
      new HttpTranslator(base, 5000).runMapping(
        {} as Mapping,
        "a".repeat(64),
        AbortSignal.abort(reason),
      ),
    ).rejects.toBe(reason);
  });
});

// What the client sends (#465 measurements): the mapping without change, written once.

const bodies: unknown[] = [];
let recorder: Server;
let url: string;

beforeAll(async () => {
  recorder = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => {
      text += chunk;
    });
    request.on("end", () => {
      const body = JSON.parse(text) as { input: { sha256: string } };
      bodies.push(body);
      const failing = body.input.sha256 === "f".repeat(64);
      response.writeHead(failing ? 422 : 200, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          failing
            ? { code: "FIELD_FAILED", field: "lines", detail: "The expression failed." }
            : { output: { sha256: "0".repeat(64), size: 2 } },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => recorder.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(recorder.address() as AddressInfo).port}`;
});
beforeEach(() => {
  bodies.length = 0;
});
afterAll(
  () =>
    new Promise<void>((resolve) => {
      recorder.closeAllConnections();
      recorder.close(() => resolve());
    }),
);

describe("the translator over HTTP", () => {
  const document = {
    formatVersion: 1,
    name: "orders",
    version: 2,
    fields: { documentNumber: { expression: 'BGM.e2 & "\\"quoted\\""' } },
  };
  const mapping = document as unknown as Mapping;

  it("sends the mapping and the reference of the input, the mapping written once for all documents", async () => {
    // The same document, counting how often it is written as JSON.
    let written = 0;
    const counted = { ...document } as unknown as Mapping;
    Object.defineProperty(counted, "toJSON", {
      value: () => {
        written += 1;
        return document;
      },
    });
    const translator = new HttpTranslator(url);
    expect(await translator.runMapping(counted, "a".repeat(64))).toBe("0".repeat(64));
    expect(await translator.runMapping(counted, "b".repeat(64))).toBe("0".repeat(64));
    expect(bodies).toEqual([
      { mapping: document, input: { sha256: "a".repeat(64) } },
      { mapping: document, input: { sha256: "b".repeat(64) } },
    ]);
    expect(written).toBe(1);
  });

  it("says that a mapping failed on a document, which no retry would change", async () => {
    const translator = new HttpTranslator(url);
    const failure = await translator.runMapping(mapping, "f".repeat(64)).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(MappingFailed);
    expect(failure).toMatchObject({ code: "FIELD_FAILED", field: "lines" });
  });
});
