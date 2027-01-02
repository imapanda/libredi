import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Mapping } from "@libredi/mapping";
import { PermanentError, UnavailableError } from "@libredi/queue";
import { Registry, runWithContext } from "@libredi/service-kit";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MappingFailed, MappingInputUnreadable } from "../pipeline/ports.ts";
import { HttpTranslator, TranslatorUnavailable } from "./translator.ts";

// What the worker does with each answer of the translator (#439): a refusal that a retry cannot
// change is given up at once; an outage is waited for (the pipeline's side is in failures.test.ts).

let server: Server;
let base = "";
/** The status the next request gets. */
let status = 200;
/** The headers of the last request. */
let headers: IncomingHttpHeaders = {};
/** The problem type and the reference of the output it gives, when a test says. */
let type: string | undefined;
let sha256 = "b".repeat(64);
const problem = (name: string) => `urn:libredi:problem:${name}`;
beforeEach(() => {
  type = undefined;
  sha256 = "b".repeat(64);
});

beforeAll(async () => {
  server = createServer((request, response) => {
    headers = request.headers;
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

  it("sends the trace and the message of the job, which the lines of the translator carry", async () => {
    status = 200;
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const messageId = "0190f4a0-0000-7000-8000-000000000001";
    await runWithContext({ traceId, spanId: "00f067aa09a902b7", sampled: true, messageId }, run);
    expect(headers).toMatchObject({
      traceparent: `00-${traceId}-00f067aa09a902b7-01`,
      baggage: `libredi.message_id=${messageId}`,
      "content-type": "application/json",
    });
  });

  it("fails the message on a 422: the mapping fails on this document", async () => {
    status = 422;
    await expect(run()).rejects.toBeInstanceOf(MappingFailed);
  });

  it.each([
    [400, "invalid-request"],
    [413, "payload-too-large"],
  ])("gives the job up on a %i %s, which a retry would get again", async (code, name) => {
    status = code;
    type = problem(name);
    await expect(run()).rejects.toBeInstanceOf(PermanentError);
  });

  it.each([400, 401, 404, 405])(
    "waits on a %i that is not the translator's: something else answers at its address",
    async (code) => {
      status = code;
      await expect(run()).rejects.toBeInstanceOf(TranslatorUnavailable);
    },
  );

  it.each([
    [404, "archive-object-not-found"],
    [500, "archive-corrupted"],
  ])("says that it cannot read the document on a %i %s", async (code, name) => {
    status = code;
    type = problem(name);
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
    type = problem("worker-failed");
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
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const nobody = new HttpTranslator(`http://127.0.0.1:${port}`, 5000);
    await expect(nobody.runMapping({} as Mapping, "a".repeat(64))).rejects.toBeInstanceOf(
      TranslatorUnavailable,
    );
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

describe("the circuit of the translator", () => {
  it("is not opened by jobs that stop while the translator works on their documents", async () => {
    // Accepts the call and takes its time; its health check answers.
    let calls = 0;
    const slow = createServer((request, response) => {
      if (request.method === "GET") response.end();
      else calls += 1;
    });
    await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
    const states: string[] = [];
    const translator = new HttpTranslator(
      `http://127.0.0.1:${(slow.address() as AddressInfo).port}`,
      5_000,
      { onChange: (state) => states.push(state), registry: new Registry() },
    );
    try {
      for (let job = 1; job <= 8; job++) {
        const lease = new AbortController();
        const reason = new Error("the lease was lost");
        const call = translator.runMapping({} as Mapping, "a".repeat(64), lease.signal);
        const ended = expect(call).rejects.toBe(reason);
        while (calls < job) await new Promise((resolve) => setTimeout(resolve, 2));
        lease.abort(reason);
        await ended;
      }
      expect(states).toEqual([]);
    } finally {
      slow.closeAllConnections();
      await new Promise<void>((resolve) => slow.close(() => resolve()));
    }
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
        // The document is not the cause: its message waits for the upgrade, and no attempt is spent.
        expect(error).toBeInstanceOf(TranslatorUnavailable);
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
