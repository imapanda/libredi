import { readdirSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { type Archive, ArchiveError, sha256Of } from "@libredi/archive";
import { MappingError } from "@libredi/mapping";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { archiveWith, json, memoryArchive, post, type Replica, startReplica } from "./testing.ts";

/** How long a test waits for what should come at once: a runner may be very busy. */
const SOON = { timeout: 10_000 };

const examples = fileURLToPath(new URL("../../../contracts/mapping/examples/", import.meta.url));

const one = (expression: string) => ({ fields: { a: { expression } } });
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe("POST /v1/mappings/run", () => {
  const archive = memoryArchive();
  let replica: Replica;

  beforeAll(async () => {
    replica = await startReplica(archive);
  });
  afterAll(() => replica.stop());
  afterEach(() => vi.restoreAllMocks());

  /** Puts a document in the archive, and asks for a mapping to be run on it. */
  async function run(mapping: unknown, input: unknown, headers: Record<string, string> = {}) {
    const { sha256 } = await archive.put(encode(input));
    return post(replica, json({ mapping, input: { sha256 } }), headers);
  }

  it("runs the fixtures of the example mappings, which are whole mapping documents", async () => {
    const names = readdirSync(examples).filter((name) => name.endsWith(".mapping.yaml"));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const mapping = parse(readFileSync(`${examples}${name}`, "utf8")) as {
        fixtures: { name: string; input: unknown; expected: unknown }[];
      };
      for (const fixture of mapping.fixtures) {
        const response = await run(mapping, fixture.input);
        expect(response.status, `${name}: ${fixture.name}`).toBe(200);
        const { output } = (await response.json()) as { output: { sha256: string } };
        const stored = archive.files.get(output.sha256);
        expect(JSON.parse(new TextDecoder().decode(stored)), `${name}: ${fixture.name}`).toEqual(
          fixture.expected,
        );
      }
    }
  });

  it("answers with the reference of the output, which is named by its content", async () => {
    const response = await run(one("n * 2"), { n: 21 });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    const body = (await response.json()) as { output: { sha256: string; size: number } };
    const stored = archive.files.get(body.output.sha256);
    expect(stored).toBeDefined();
    expect(body).toEqual({ output: { sha256: sha256Of(stored as Uint8Array), size: 8 } });
    expect(new TextDecoder().decode(stored)).toBe('{"a":42}');
  });

  it("is idempotent: the same call gives the same reference and stores nothing more", async () => {
    const first = await (await run(one("n + 1"), { n: 1 })).json();
    const stored = archive.files.size;
    const second = await (await run(one("n + 1"), { n: 1 })).json();
    expect(second).toEqual(first);
    expect(archive.files.size).toBe(stored);
  });

  it("gives the same answer on every replica: it keeps nothing between calls", async () => {
    const other = await startReplica(archive);
    try {
      const { sha256 } = await archive.put(encode({ n: 6 }));
      const body = json({ mapping: one("n * 7"), input: { sha256 } });
      const answers = [];
      for (const target of [replica, other, replica, other]) {
        answers.push(await (await post(target, body)).json());
      }
      expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    } finally {
      await other.stop();
    }
  });

  it("answers 422 with the code and the field when the mapping fails, and writes nothing", async () => {
    const input = await archive.put(encode({}));
    const before = archive.files.size;
    const response = await post(
      replica,
      json({ mapping: one('$eval("1")'), input: { sha256: input.sha256 } }),
    );
    expect(response.status).toBe(422);
    expect(response.headers.get("content-type")).toMatch(/^application\/problem\+json/);
    expect(await response.json()).toMatchObject({
      type: "urn:libredi:problem:mapping-failed",
      status: 422,
      code: "UNAVAILABLE_FUNCTION",
      field: "a",
    });
    expect(archive.files.size).toBe(before);
  });

  describe("a mapping that gives a canonical document (#638)", () => {
    const text = readFileSync(`${examples}csv-to-order-response.mapping.yaml`, "utf8");
    const mapping = parse(text) as {
      fields: Record<string, unknown>;
      fixtures: { input: unknown; expected: Record<string, unknown> }[];
    };
    const [fixture] = mapping.fixtures as [(typeof mapping.fixtures)[number]];
    const without = (field: string) => {
      const { [field]: _, ...fields } = mapping.fields;
      return { ...mapping, fields };
    };

    it("is a 422 that names the place, the rule and the schema, and writes nothing", async () => {
      // The input is stored before the count: only the output is missing from the archive.
      const { sha256 } = await archive.put(encode(fixture.input));
      const stored = archive.files.size;
      const response = await post(
        replica,
        json({ mapping: without("documentNumber"), input: { sha256 } }),
      );
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({
        type: "urn:libredi:problem:mapping-failed",
        title: "The mapping failed",
        status: 422,
        detail:
          "it is missing, and a canonical orderResponse needs it (contracts/canonical/v1/order-response.schema.json, rule required)",
        code: "CANONICAL_INVALID",
        field: "documentNumber",
        position: null,
      });
      expect(archive.files.size).toBe(stored);
    });

    it("says in its answer what the output was checked against", async () => {
      const response = await run(mapping, fixture.input);
      expect(await response.json()).toEqual({
        output: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/), size: expect.any(Number) },
        canonical: { documentType: "orderResponse", schemaVersion: 1 },
      });
    });

    it("is not checked when it says it gives something else, or nothing at all", async () => {
      const { flow, ...bare } = without("documentNumber") as unknown as { flow: object };
      const unchecked = await run(bare, fixture.input);
      expect(unchecked.status).toBe(200);
      expect(await unchecked.json()).not.toHaveProperty("canonical");
      const outbound = { ...bare, flow: { ...flow, direction: "outbound" } };
      expect((await run(outbound, fixture.input)).status).toBe(200);
    });
  });

  it("tells where an invalid expression is wrong", async () => {
    const response = await run(one("1 +"), {});
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "INVALID_EXPRESSION", field: "a" });
  });

  it("stops a runaway expression at the time limit, and the replica goes on", async () => {
    const response = await run(one("($f := function($n){ $f($n) }; $f(1))"), {});
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "TIMEOUT" });
    expect((await run(one("1"), {})).status).toBe(200);
  });

  describe("the input", () => {
    it("is a 404 when the archive has no such file", async () => {
      const response = await post(
        replica,
        json({ mapping: one("1"), input: { sha256: "f".repeat(64) } }),
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        type: "urn:libredi:problem:archive-object-not-found",
        status: 404,
      });
    });

    it("is a 422 when it is not JSON", async () => {
      const { sha256 } = await archive.put(new TextEncoder().encode("UNH+1+ORDERS'"));
      const response = await post(replica, json({ mapping: one("1"), input: { sha256 } }));
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({
        type: "urn:libredi:problem:input-not-json",
      });
    });

    it("is a 422 when it is not UTF-8", async () => {
      const { sha256 } = await archive.put(new Uint8Array([0x7b, 0xff, 0x7d]));
      const response = await post(replica, json({ mapping: one("1"), input: { sha256 } }));
      expect(response.status).toBe(422);
    });

    it("is a 422 when it is larger than the replica reads", async () => {
      const small = await startReplica(archive, { maxInputBytes: 20 });
      try {
        const { sha256 } = await archive.put(
          encode({ text: "a document longer than twenty bytes" }),
        );
        const response = await post(small, json({ mapping: one("1"), input: { sha256 } }));
        expect(response.status).toBe(422);
        expect(await response.json()).toMatchObject({
          type: "urn:libredi:problem:input-too-large",
        });
      } finally {
        await small.stop();
      }
    });
  });

  describe("the request", () => {
    it("is a 400 when it is not JSON", async () => {
      const response = await post(replica, "{not json");
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ type: "urn:libredi:problem:invalid-request" });
    });

    it("is a 400 that says where it does not match the schema", async () => {
      const response = await post(
        replica,
        json({ mapping: { fields: { a: { expression: 5 } } }, input: { sha256: "ABC" } }),
      );
      expect(response.status).toBe(400);
      const { errors } = (await response.json()) as { errors: { path: string }[] };
      expect(errors.map((error) => error.path).sort()).toEqual([
        "input.sha256",
        "mapping.fields.a.expression",
      ]);
    });

    it("is a 400 when it nests without end, as text that is not read further", async () => {
      const deep = `${'{"fields":{"a":'.repeat(30_000)}{}${"}}".repeat(30_000)}`;
      const response = await post(
        replica,
        `{"mapping":${deep},"input":{"sha256":"${"0".repeat(64)}"}}`,
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        type: "urn:libredi:problem:invalid-request",
        detail: "The request nests more than 512 lists and objects.",
      });
    });

    it("is a 400 when its mapping has more fields than a worker takes, wherever they are", async () => {
      const field = { expression: "1" };
      const many = (count: number) =>
        Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, field]));
      const { sha256 } = await archive.put(encode({}));
      const ask = (fields: unknown) =>
        post(replica, json({ mapping: { fields }, input: { sha256 } }));
      const refused = await ask({ ...many(1000), group: { fields: many(1000) } });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        detail: "The mapping has more than 2000 fields.",
      });
    });

    it("may hold as many brackets as it likes in the text of an expression", async () => {
      const { sha256 } = await archive.put(encode({}));
      const text = `${"[{".repeat(300)}\\"`;
      const response = await post(
        replica,
        `{"mapping":{"fields":{"a":{"expression":"$length('${text}')"}}},"input":{"sha256":"${sha256}"}}`,
      );
      expect(response.status).toBe(200);
    });

    it("is a 400 when the mapping or the input is missing", async () => {
      expect((await post(replica, json({ input: { sha256: "0".repeat(64) } }))).status).toBe(400);
      expect((await post(replica, json({ mapping: one("1") }))).status).toBe(400);
      expect((await post(replica, "[]")).status).toBe(400);
      expect((await post(replica, "null")).status).toBe(400);
    });

    it("is a 415 when it is not application/json", async () => {
      const response = await post(replica, "{}", { "content-type": "text/plain" });
      expect(response.status).toBe(415);
      expect(await response.json()).toMatchObject({
        type: "urn:libredi:problem:unsupported-media-type",
      });
    });

    it("takes application/json with a charset", async () => {
      const { sha256 } = await archive.put(encode({}));
      const response = await post(replica, json({ mapping: one("1"), input: { sha256 } }), {
        "content-type": "application/json; charset=utf-8",
      });
      expect(response.status).toBe(200);
    });

    it("is a 413 when it is larger than 1 MiB, whether or not it says so in advance", async () => {
      const big = json({
        mapping: one("1"),
        input: { sha256: "0".repeat(64) },
        padding: "x".repeat(1024 * 1024),
      });
      const declared = await post(replica, big);
      expect(declared.status).toBe(413);
      expect(await declared.json()).toMatchObject({
        type: "urn:libredi:problem:payload-too-large",
      });
      // Sent in pieces, with no Content-Length: the limit is checked as the body arrives.
      const chunked = await fetch(`${replica.base}/v1/mappings/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(big));
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit);
      expect(chunked.status).toBe(413);
    });

    it("is a 413 as soon as the headers say the body is too large, without waiting for it", async () => {
      const status = await new Promise<number>((resolve, reject) => {
        const request = httpRequest(
          `${replica.base}/v1/mappings/run`,
          {
            method: "POST",
            headers: { "content-type": "application/json", "content-length": "5000000" },
          },
          (response) => {
            resolve(response.statusCode ?? 0);
            response.resume();
            request.destroy();
          },
        );
        request.on("error", reject);
        // Ten bytes of five million: the rest never comes.
        request.write("0123456789");
      });
      expect(status).toBe(413);
    }, 3000);

    it("is a 405 for any method but POST", async () => {
      for (const method of ["GET", "PUT", "DELETE"]) {
        const response = await fetch(`${replica.base}/v1/mappings/run`, { method });
        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow")).toBe("POST");
      }
    });

    it("is a 404 on a path that does not exist", async () => {
      expect((await fetch(`${replica.base}/v1/mappings`)).status).toBe(404);
    });
  });
});

describe("a replica that cannot do the work", () => {
  const body = (sha256: string) => json({ mapping: one("1"), input: { sha256 } });
  const quiet = () => vi.spyOn(console, "error").mockImplementation(() => undefined);
  afterEach(() => vi.restoreAllMocks());

  it("answers 503 and says to retry when it has no archive", async () => {
    const replica = await startReplica(undefined);
    try {
      const response = await post(replica, body("0".repeat(64)));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        type: "urn:libredi:problem:archive-not-configured",
      });
    } finally {
      await replica.stop();
    }
  });

  it("answers 503 with Retry-After while its archive does not answer", async () => {
    const errors = quiet();
    const gone = () =>
      Promise.reject(Object.assign(new Error("the volume is gone"), { code: "EIO" }));
    const failing = archiveWith({
      stat: async () => ({ size: 2 }),
      // biome-ignore lint/correctness/useYield: it fails before it gives a byte
      read: async function* () {
        throw Object.assign(new Error("the volume is gone"), { code: "EIO" });
      },
      put: gone,
    });
    const replica = await startReplica(failing);
    try {
      const response = await post(replica, body("0".repeat(64)), {
        traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      });
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("1");
      expect(await response.json()).toMatchObject({
        type: "urn:libredi:problem:archive-unavailable",
      });
      // A failure of the replica is logged with the trace of the call, and does not leak its cause.
      const logged = JSON.parse(String(errors.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(logged).toMatchObject({
        level: "error",
        service: "translator",
        status: 503,
        problem: "archive-unavailable",
        traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      });
    } finally {
      await replica.stop();
    }
  });

  describe("while a call to its archive hangs", () => {
    const working = memoryArchive();
    /** An archive whose volume stops answering once `hanging` is true. */
    const hangs = (operation: "stat" | "read" | "put") => {
      let hanging = true;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = () => {
          hanging = false;
          resolve();
        };
      });
      const wait = () => (hanging ? gate : Promise.resolve());
      const late: Pick<Archive, "stat" | "read" | "put"> = {
        stat: (sha256) => wait().then(() => working.stat(sha256)),
        async *read(sha256) {
          await wait();
          yield* working.read(sha256);
        },
        put: (content, options) => wait().then(() => working.put(content, options)),
      };
      const archive = archiveWith({ [operation]: late[operation] }, working);
      return { archive, release };
    };

    it.each(["stat", "read", "put"] as const)("(a %s) answers 503 in time", async (operation) => {
      quiet();
      const { archive, release } = hangs(operation);
      const replica = await startReplica(archive, { archiveTimeoutMs: 100, maxInFlight: 1 });
      try {
        const { sha256 } = await working.put(encode({}));
        const response = await post(replica, body(sha256));
        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).toBe("1");
        expect(await response.json()).toMatchObject({
          type: "urn:libredi:problem:archive-unavailable",
        });
        // The call that hangs still counts: calls that kept coming would pile up behind it.
        expect(await (await post(replica, body(sha256))).json()).toMatchObject({
          type: "urn:libredi:problem:overloaded",
        });
        release();
        await vi.waitFor(async () => {
          expect((await post(replica, body(sha256))).status).toBe(200);
        }, SOON);
      } finally {
        release();
        await replica.stop();
      }
    });

    it("reads no further once it has answered", async () => {
      quiet();
      let read = 0;
      const archive = archiveWith({
        stat: async () => ({ size: 1_000 }),
        // A volume that gives a little at a time, for ever.
        async *read() {
          for (;;) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            read += 1;
            yield new Uint8Array([0x20]);
          }
        },
      });
      const replica = await startReplica(archive, { archiveTimeoutMs: 100 });
      try {
        expect((await post(replica, body("0".repeat(64)))).status).toBe(503);
        const before = read;
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(read).toBeLessThanOrEqual(before + 1);
      } finally {
        await replica.stop();
      }
    });
  });

  it("answers 503 when it cannot write the output", async () => {
    quiet();
    const working = memoryArchive();
    const archive = archiveWith(
      { put: () => Promise.reject(Object.assign(new Error("disk full"), { code: "ENOSPC" })) },
      working,
    );
    const replica = await startReplica(archive);
    try {
      const { sha256 } = await working.put(encode({}));
      const response = await post(replica, body(sha256));
      expect(response.status).toBe(503);
    } finally {
      await replica.stop();
    }
  });

  it("answers 500 when a file of the archive is damaged", async () => {
    quiet();
    const archive = archiveWith({
      stat: async () => ({ size: 2 }),
      // The service reads a stream: the archive checks the address when the stream ends.
      // biome-ignore lint/correctness/useYield: it fails as a damaged object does, before the end
      read: async function* (sha256) {
        throw new ArchiveError("CORRUPTED", `Object ${sha256} is damaged`, sha256);
      },
    });
    const replica = await startReplica(archive);
    try {
      const response = await post(replica, body("0".repeat(64)));
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        type: "urn:libredi:problem:archive-corrupted",
      });
    } finally {
      await replica.stop();
    }
  });

  it("answers 500 for a failure it did not expect, without telling what it was", async () => {
    const errors = quiet();
    const archive = memoryArchive();
    const replica = await startReplica(archive);
    try {
      // Not the archive, whose failures are 503: something in the service itself.
      // An engine's error quotes the document: a price and a GLN (#400).
      vi.spyOn(replica.app.pool, "runJson").mockRejectedValue(
        new TypeError("price 12.50 of GLN 5412345000013 is not a number"),
      );
      const { sha256 } = await archive.put(encode({}));
      const response = await post(replica, body(sha256), { traceparent: "not a trace" });
      expect(response.status).toBe(500);
      const problem = (await response.json()) as Record<string, unknown>;
      expect(problem).toEqual({
        type: "urn:libredi:problem:internal-error",
        title: "Internal Server Error",
        status: 500,
      });
      expect(errors.mock.calls).toHaveLength(1);
      const logged = JSON.parse(String(errors.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(logged).toMatchObject({ level: "error", errorName: "TypeError" });
      expect(JSON.stringify(logged)).not.toMatch(/12\.50|5412345000013/);
      expect(logged).not.toHaveProperty("traceparent");
    } finally {
      await replica.stop();
    }
  });

  it("logs the text of such a failure at debug only", async () => {
    const errors = quiet();
    vi.stubEnv("LOG_LEVEL", "debug");
    const archive = memoryArchive();
    const replica = await startReplica(archive);
    try {
      vi.spyOn(replica.app.pool, "runJson").mockRejectedValue(new TypeError("price 12.50"));
      const { sha256 } = await archive.put(encode({}));
      expect((await post(replica, body(sha256))).status).toBe(500);
      const lines = errors.mock.calls.map(
        (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
      );
      expect(lines.map((line) => line["level"])).toEqual(["error", "debug"]);
      expect(lines[1]).toMatchObject({ msg: "request failed", error: "price 12.50" });
    } finally {
      vi.unstubAllEnvs();
      await replica.stop();
    }
  });

  it("answers 503 when too many documents wait for its workers", async () => {
    const archive = memoryArchive();
    const replica = await startReplica(archive);
    try {
      const busy = {
        code: "BUSY" as const,
        message: "3 documents are waiting.",
        field: null,
        position: null,
      };
      vi.spyOn(replica.app.pool, "runJson").mockRejectedValue(new MappingError(busy));
      const { sha256 } = await archive.put(encode({}));
      const response = await post(replica, body(sha256));
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("1");
      expect(await response.json()).toMatchObject({ type: "urn:libredi:problem:overloaded" });
    } finally {
      await replica.stop();
    }
  });

  it("answers 503 when its workers are gone, so that the caller tries another replica", async () => {
    quiet();
    const archive = memoryArchive();
    const replica = await startReplica(archive);
    try {
      const { sha256 } = await archive.put(encode({}));
      await replica.app.pool.close();
      const response = await post(replica, body(sha256));
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("1");
      expect(await response.json()).toMatchObject({
        type: "urn:libredi:problem:worker-failed",
        status: 503,
      });
    } finally {
      await replica.stop();
    }
  });

  it("stops its workers when it stops", async () => {
    const replica = await startReplica(memoryArchive());
    await replica.stop();
    await expect(replica.app.pool.run(one("1"), {})).rejects.toMatchObject({
      code: "WORKER_FAILED",
    });
  });

  it("refuses new calls with 503 beyond what it can hold, and recovers", async () => {
    const working = memoryArchive();
    let entered!: () => void;
    const hasEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The first call waits in the archive, so it is certainly in the replica when the second comes.
    const archive = archiveWith(
      {
        async *read(sha256) {
          entered();
          await gate;
          yield* working.read(sha256);
        },
      },
      working,
    );
    const replica = await startReplica(archive, { maxInFlight: 1 });
    try {
      const { sha256 } = await working.put(encode({}));
      const first = post(replica, body(sha256));
      await hasEntered;
      const refused = await post(replica, body(sha256));
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBe("1");
      expect(await refused.json()).toMatchObject({ type: "urn:libredi:problem:overloaded" });
      release();
      expect((await first).status).toBe(200);
      expect((await post(replica, body(sha256))).status).toBe(200);
    } finally {
      release();
      await replica.stop();
    }
  });
});

describe("the turn of a document", () => {
  const body = (mapping: unknown, sha256: string) => json({ mapping, input: { sha256 } });
  const endless = one("($f := function($n){ $f($n) }; $f(1))");
  const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

  /** An archive in which the reading of some files waits until the test lets it go. */
  function gated(holds: (size: number) => boolean) {
    const working = memoryArchive();
    const reads: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const archive = archiveWith(
      {
        async *read(sha256) {
          reads.push(sha256);
          if (holds((await working.stat(sha256))?.size ?? 0)) await gate;
          yield* working.read(sha256);
        },
      },
      working,
    );
    return { working, archive, reads, open };
  }

  it("comes soon, however many documents another flow has sent before", {
    timeout: 20_000,
  }, async () => {
    const archive = memoryArchive();
    const replica = await startReplica(archive, { poolSize: 1, timeoutMs: 50, maxInFlight: 100 });
    let flood: Promise<unknown>[] = [];
    try {
      const { sha256 } = await archive.put(encode({}));
      let before = 0;
      flood = Array.from({ length: 20 }, () =>
        post(replica, body(endless, sha256)).then(() => {
          before += 1;
        }),
      );
      await settled();
      const others = Array.from({ length: 8 }, () => post(replica, body(one("1"), sha256)));
      for (const response of await Promise.all(others)) expect(response.status).toBe(200);
      // Those that had a place already, and one or two more, since each has cost its flow what it took:
      // not the twenty, and not one between two of the others.
      expect(before).toBeLessThan(6);
    } finally {
      await replica.stop();
      await Promise.allSettled(flood);
    }
  });

  it("does not wait for large files: they never have all the places", async () => {
    const { working, archive, open } = gated((size) => size > 1000);
    const replica = await startReplica(archive, { poolSize: 2, maxInFlight: 100 });
    try {
      const large = await working.put(encode({ text: "x".repeat(600_000) }));
      const small = await working.put(encode({}));
      const files = Array.from({ length: 8 }, () => post(replica, body(one("1"), large.sha256)));
      await settled();
      for (let i = 0; i < 10; i++) {
        expect((await post(replica, body(one("1"), small.sha256))).status).toBe(200);
      }
      open();
      for (const response of await Promise.all(files)) expect(response.status).toBe(200);
    } finally {
      open();
      await replica.stop();
    }
  });

  it("is waited for without the file, and given up when the caller leaves", async () => {
    const { working, archive, reads, open } = gated(() => true);
    const replica = await startReplica(archive, { poolSize: 1, maxInFlight: 100 });
    try {
      const { sha256 } = await working.put(encode({}));
      const callers = Array.from({ length: 10 }, () => {
        const caller = new AbortController();
        const answer = fetch(`${replica.base}/v1/mappings/run`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: body(one("1"), sha256),
          signal: caller.signal,
        }).then(
          ({ status }) => status,
          () => "left",
        );
        return { caller, answer };
      });
      await vi.waitFor(() => expect(replica.app.places.waiting).toBe(8), SOON);
      // One worker, and two places: what maps, and what is read meanwhile.
      expect(reads).toHaveLength(2);
      for (const { caller } of callers) caller.abort();
      await vi.waitFor(() => expect(replica.app.places.waiting).toBe(0), SOON);
      open();
      await vi.waitFor(() => expect(replica.app.places.taken).toBe(0), SOON);
      expect(reads).toHaveLength(2);
      expect((await post(replica, body(one("1"), sha256))).status).toBe(200);
      for (const { answer } of callers) expect(await answer).toBe("left");
    } finally {
      open();
      await replica.stop();
    }
  });

  it("is not used when it comes as the caller leaves", async () => {
    const { working, archive, reads } = gated(() => false);
    const replica = await startReplica(archive);
    try {
      const { sha256 } = await working.put(encode({}));
      const leave = vi.fn();
      vi.spyOn(replica.app.places, "enter").mockImplementationOnce(async (_ask, left) => {
        await new Promise((resolve) => left.addEventListener("abort", resolve));
        return leave;
      });
      const caller = new AbortController();
      const answer = fetch(`${replica.base}/v1/mappings/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body(one("1"), sha256),
        signal: caller.signal,
      }).catch(() => "left");
      await vi.waitFor(() => expect(replica.app.places.enter).toHaveBeenCalled(), SOON);
      caller.abort();
      expect(await answer).toBe("left");
      await vi.waitFor(() => expect(leave).toHaveBeenCalledTimes(1), SOON);
      expect(reads).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await replica.stop();
    }
  });

  it("is a 503 when it does not come in time", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { working, archive, open } = gated(() => true);
    const replica = await startReplica(archive, { poolSize: 1, maxWaitMs: 100 });
    try {
      const { sha256 } = await working.put(encode({}));
      const first = [1, 2].map(() => post(replica, body(one("1"), sha256)));
      await vi.waitFor(() => expect(replica.app.places.taken).toBe(2), SOON);
      const response = await post(replica, body(one("1"), sha256));
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("1");
      expect(await response.json()).toMatchObject({
        type: "urn:libredi:problem:overloaded",
        detail: "This replica is busy, and the call has waited as long as it may.",
      });
      expect(JSON.parse(String(logged.mock.calls[0]?.[0]))).toMatchObject({
        level: "warn",
        problem: "overloaded",
      });
      // Two that did not wait, and the one that waited for nothing.
      expect(replica.registry.render()).toMatch(/^libredi_translator_wait_seconds_count 3$/m);
      expect(replica.registry.render()).toMatch(
        /^libredi_translator_wait_seconds_bucket\{le="0.05"\} 2$/m,
      );
      open();
      for (const answer of first) expect((await answer).status).toBe(200);
    } finally {
      open();
      vi.restoreAllMocks();
      await replica.stop();
    }
  });

  it("gives a document the time that its size asks for, until its caller gives up", async () => {
    const archive = memoryArchive();
    const replica = await startReplica(archive, { timeoutMs: 10_000, maxInputBytes: 8_000_000 });
    try {
      const run = vi.spyOn(replica.app.pool, "runJson");
      const small = await archive.put(encode({}));
      // Three times as much, but no more than what its call leaves it.
      const large = await archive.put(encode({ text: "x".repeat(3 * 1024 * 1024 - 11) }));
      const before = performance.now();
      for (const { sha256 } of [small, large]) {
        expect((await post(replica, body(one("1"), sha256))).status).toBe(200);
      }
      const given = run.mock.calls.map(([, , options]) => options);
      expect(given.map((options) => options?.timeoutMs)).toEqual([10_000, 24_000]);
      for (const options of given) {
        expect(options?.until).toBeGreaterThan(before + 20_000);
        expect(options?.until).toBeLessThan(performance.now() + 25_000);
      }
    } finally {
      vi.restoreAllMocks();
      await replica.stop();
    }
  });

  it("runs the mapping it came with, whatever a worker has kept of another with its name", async () => {
    const archive = memoryArchive();
    const replica = await startReplica(archive, { poolSize: 1 });
    try {
      const { sha256 } = await archive.put(encode({ n: 2 }));
      const version = (expression: string) => ({ name: "orders", version: 3, ...one(expression) });
      for (const [expression, result] of [
        ["n + 1", 3],
        ["n * 10", 20],
        ["n + 1", 3],
      ] as const) {
        const answer = await post(replica, body(version(expression), sha256));
        const { output } = (await answer.json()) as { output: { sha256: string } };
        const stored = new TextDecoder().decode(archive.files.get(output.sha256));
        expect(JSON.parse(stored)).toEqual({ a: result });
      }
    } finally {
      await replica.stop();
    }
  });
});
