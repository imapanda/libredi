import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Mapping } from "@libredi/mapping";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MappingFailed } from "../pipeline/ports.ts";
import { HttpTranslator } from "./translator.ts";

/* The client of the translator: what it sends, and how it reads the answers. */

const bodies: unknown[] = [];
let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((request, response) => {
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
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => {
  bodies.length = 0;
});
afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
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
