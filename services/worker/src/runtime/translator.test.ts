import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Mapping } from "@libredi/mapping";
import { PermanentError } from "@libredi/queue";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
            : {
                output: { sha256: "0".repeat(64), size: 2 },
                // A translator that checks says so; "e" is one of an earlier release (#638).
                ...(body.input.sha256 === "e".repeat(64)
                  ? {}
                  : { canonical: { documentType: "invoice", schemaVersion: 1 } }),
              },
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

  describe("for a mapping that gives a canonical document (#638)", () => {
    const giving = (documentType: string, direction = "inbound") =>
      ({
        ...document,
        flow: { direction, canonical: { documentType, schemaVersion: 1 } },
      }) as unknown as Mapping;
    const answer = (mapping: Mapping, input: string) =>
      new HttpTranslator(url).runMapping(mapping, input.repeat(64));

    it("takes an answer that says it was checked", async () => {
      await expect(answer(giving("invoice"), "a")).resolves.toBe("0".repeat(64));
    });

    it("tries again, and never goes on, when the answer does not say so", async () => {
      for (const [mapping, input] of [
        [giving("invoice"), "e"],
        [giving("order"), "a"],
      ] as const) {
        const error = await answer(mapping, input).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(PermanentError);
        expect(error).not.toBeInstanceOf(MappingFailed);
        expect((error as Error).message).toContain("did not check the canonical document");
      }
    });

    it("asks nothing of a mapping that gives something else", async () => {
      await expect(answer(giving("invoice", "outbound"), "e")).resolves.toBe("0".repeat(64));
    });
  });

  it("says that a mapping failed on a document, which no retry would change", async () => {
    const translator = new HttpTranslator(url);
    const failure = await translator.runMapping(mapping, "f".repeat(64)).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(MappingFailed);
    expect(failure).toMatchObject({ code: "FIELD_FAILED", field: "lines" });
  });
});
