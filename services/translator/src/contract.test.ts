import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { parseRunMappingRequest } from "./request.ts";
import { archiveWith, json, memoryArchive, post, type Replica, startReplica } from "./testing.ts";

// The service tests its own answers against the contract it implements.
interface Operation {
  requestBody: { content: Record<string, { examples: Record<string, { value: unknown }> }> };
  responses: Record<
    string,
    { content?: Record<string, { schema: object }>; headers?: Record<string, unknown> }
  >;
}
interface Contract {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, object> };
}
const contractFile = fileURLToPath(
  new URL("../../../contracts/openapi/translator.yaml", import.meta.url),
);
const contract = parse(readFileSync(contractFile, "utf8")) as Contract;
const run = contract.paths["/v1/mappings/run"]?.["post"] as Operation;

// The schemas refer to each other as #/components/schemas/X: they are checked as definitions.
const schemas = JSON.parse(
  JSON.stringify(contract.components.schemas).replaceAll("#/components/schemas/", "#/$defs/"),
) as Record<string, object>;
const ajv = new Ajv2020({ strict: true });
const validator = (name: string) =>
  ajv.compile({ $defs: schemas, $ref: `#/$defs/${name}` } as object);

/** The answer is one the contract declares for its status, with the media type and schema given. */
async function expectConforms(response: Response): Promise<unknown> {
  const declared = run.responses[String(response.status)];
  expect(
    declared,
    `the contract has no ${response.status} for POST /v1/mappings/run`,
  ).toBeDefined();
  const [mediaType, entry] = Object.entries(declared?.content ?? {})[0] ?? [];
  for (const header of Object.keys(declared?.headers ?? {})) {
    expect(response.headers.has(header), `${response.status} must carry ${header}`).toBe(true);
  }
  expect(response.headers.get("content-type")).toMatch(
    new RegExp(`^${mediaType?.replace("+", "\\+")}`),
  );
  const body: unknown = await response.json();
  const schema = (entry?.schema ?? {}) as { $ref?: string };
  const validate = validator(schema.$ref?.split("/").pop() ?? "");
  expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
  return body;
}

const one = (expression: string) => ({ fields: { a: { expression } } });
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe("the translator honours contracts/openapi/translator.yaml", () => {
  const archive = memoryArchive();
  let replica: Replica;
  beforeAll(async () => {
    replica = await startReplica(archive);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await replica.stop();
  });

  it("GET /healthz returns a Health document", async () => {
    const response = await fetch(`${replica.base}/healthz`);
    const body: unknown = await response.json();
    const validate = validator("Health");
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    expect(body).toMatchObject({ service: "translator" });
  });

  it("GET /readyz returns a Readiness document, ready or not", { timeout: 15_000 }, async () => {
    const without = await startReplica(undefined);
    try {
      for (const [target, status] of [
        [replica, 200],
        [without, 503],
      ] as const) {
        // Until its first worker has started, which takes a while on a machine that is busy.
        const response = await vi.waitFor(
          async () => {
            const answer = await fetch(`${target.base}/readyz`);
            expect(answer.status).toBe(status);
            return answer;
          },
          { timeout: 10_000, interval: 100 },
        );
        const validate = validator("Readiness");
        expect(validate(await response.json()), JSON.stringify(validate.errors)).toBe(true);
      }
    } finally {
      await without.stop();
    }
  });

  it("answers every status that the contract declares for POST /v1/mappings/run, as declared", async () => {
    const { sha256 } = await archive.put(encode({ n: 1 }));
    const text = await archive.put(new TextEncoder().encode("not json"));
    const valid = { mapping: one("n"), input: { sha256 } };
    const failing = archiveWith(
      {
        // biome-ignore lint/correctness/useYield: it fails before it gives a byte
        read: async function* () {
          throw Object.assign(new Error("down"), { code: "EIO" });
        },
      },
      archive,
    );
    const unavailable = await startReplica(failing);
    try {
      const calls: Record<string, () => Promise<Response>> = {
        "200": () => post(replica, json(valid)),
        "400": () => post(replica, json({ mapping: one("n") })),
        "404": () => post(replica, json({ ...valid, input: { sha256: "0".repeat(64) } })),
        "405": () => fetch(`${replica.base}/v1/mappings/run`),
        "413": () => post(replica, json({ ...valid, padding: "x".repeat(1024 * 1024) })),
        "415": () => post(replica, "{}", { "content-type": "text/plain" }),
        "422": () => post(replica, json({ ...valid, input: { sha256: text.sha256 } })),
        "503": () => post(unavailable, json(valid)),
      };
      // A status added to the contract needs a call here, and the other way round.
      expect(Object.keys(calls).sort()).toEqual(
        Object.keys(run.responses)
          .filter((status) => status !== "default")
          .sort(),
      );
      for (const [status, call] of Object.entries(calls)) {
        const response = await call();
        expect(response.status, status).toBe(Number(status));
        const body = await expectConforms(response);
        if (status === "200") {
          expect(body).toEqual({ output: expect.objectContaining({ size: expect.any(Number) }) });
        }
      }
    } finally {
      await unavailable.stop();
    }
  });

  it("describes the mapping failure with the code, field and position of the contract", async () => {
    const { sha256 } = await archive.put(encode({}));
    const response = await post(replica, json({ mapping: one("1 +"), input: { sha256 } }));
    const body = (await expectConforms(response)) as { code: string; field: string };
    expect(body).toMatchObject({ status: 422, code: "INVALID_EXPRESSION", field: "a" });
  });

  it("names the limit that stopped a mapping", async () => {
    const { sha256 } = await archive.put(encode({}));
    const endless = one("($f := function($n){ $f($n) }; $f(1))");
    const response = await post(replica, json({ mapping: endless, input: { sha256 } }));
    expect(await expectConforms(response)).toMatchObject({ code: "TIMEOUT", limit: "timeoutMs" });
  });

  it("has every code a mapping can fail with", async () => {
    const { sha256 } = await archive.put(encode({}));
    // A group without fields: what the schema of a request lets through, and the runner refuses.
    const empty = { fields: { a: { fields: {} } } };
    const response = await post(replica, json({ mapping: empty, input: { sha256 } }));
    expect(await expectConforms(response)).toMatchObject({ status: 422, code: "INVALID_MAPPING" });
  });

  it("the example of the contract is a valid request, for the schema and for the service", () => {
    const example = Object.values(run.requestBody.content["application/json"]?.examples ?? {});
    expect(example.length).toBeGreaterThan(0);
    for (const { value } of example) {
      const validate = validator("RunMappingRequest");
      expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
      expect(parseRunMappingRequest(encode(value)).ok).toBe(true);
    }
  });

  describe("accepts and refuses the same requests as the schema of the contract", () => {
    const sha256 = "0".repeat(64);
    const cases: [string, unknown, boolean][] = [
      ["the smallest request", { mapping: { fields: {} }, input: { sha256 } }, true],
      [
        "a whole mapping document, with what the runner ignores",
        {
          mapping: {
            name: "orders",
            formatVersion: 1,
            lookups: { unit: { PCE: "EA" } },
            fields: { lines: { forEach: "lines", fields: { qty: { expression: "q" } } } },
            fixtures: [],
          },
          input: { sha256, size: 12, note: "ignored" },
          extra: true,
        },
        true,
      ],
      [
        "a confidence",
        { mapping: { fields: { a: { confidence: "low" } } }, input: { sha256 } },
        true,
      ],
      ["no mapping", { input: { sha256 } }, false],
      ["no input", { mapping: { fields: {} } }, false],
      ["a mapping without fields", { mapping: {}, input: { sha256 } }, false],
      ["fields that are a list", { mapping: { fields: [] }, input: { sha256 } }, false],
      [
        "an expression that is a number",
        { mapping: { fields: { a: { expression: 1 } } }, input: { sha256 } },
        false,
      ],
      [
        "a forEach that is a list",
        { mapping: { fields: { a: { forEach: [] } } }, input: { sha256 } },
        false,
      ],
      [
        "a confidence out of the list",
        { mapping: { fields: { a: { confidence: "certain" } } }, input: { sha256 } },
        false,
      ],
      [
        "a nested field that is wrong",
        { mapping: { fields: { a: { fields: { b: { expression: 2 } } } } }, input: { sha256 } },
        false,
      ],
      [
        "a lookup that is not text",
        { mapping: { lookups: { t: { k: 1 } }, fields: {} }, input: { sha256 } },
        false,
      ],
      [
        "a SHA-256 in capitals",
        { mapping: { fields: {} }, input: { sha256: "A".repeat(64) } },
        false,
      ],
      ["a SHA-256 that is too short", { mapping: { fields: {} }, input: { sha256: "ab" } }, false],
      ["an input that is a string", { mapping: { fields: {} }, input: sha256 }, false],
    ];
    it.each(cases)("%s", (_name, request, valid) => {
      const validate = validator("RunMappingRequest");
      expect(validate(request), JSON.stringify(validate.errors)).toBe(valid);
      expect(parseRunMappingRequest(encode(request)).ok).toBe(valid);
    });
  });
});
