import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { FixturesBusy } from "../configuration/mappings.ts";
import { ConfigurationService } from "../configuration/service.ts";
import {
  EMPTY_LIBRARY,
  loadSampleLibrary,
  readSampleLibrary,
  type SampleLibrary,
} from "./library.ts";
import { CallCounter, RUNS_PER_MINUTE, SAMPLES_PER_MINUTE } from "./routes.ts";
import { SampleValidator, type SampleValidatorOptions } from "./validator.ts";

const examples = (path: string) =>
  fileURLToPath(new URL(`../../../../contracts/${path}`, import.meta.url));

/** The invented directory of contracts/registry/examples, and the retailer of contracts/overrides. */
function exampleFolders() {
  const registries = mkdtempSync(join(tmpdir(), "libredi-registries-"));
  const overrides = mkdtempSync(join(tmpdir(), "libredi-overrides-"));
  writeFileSync(
    join(registries, "zz.json"),
    readFileSync(examples("registry/examples/fictitious-registry.json")),
  );
  writeFileSync(
    join(overrides, "retailer.json"),
    JSON.stringify({
      ...JSON.parse(
        readFileSync(examples("overrides/examples/fictitious-retailer.overrides.json"), "utf8"),
      ),
      name: "retailer",
    }),
  );
  return { LIBREDI_REGISTRY_DIR: registries, LIBREDI_OVERRIDES_DIR: overrides };
}

const SOUND = [
  "XHD+DOC1:1",
  "XDT+10:20301015",
  "XPT+BU+ID1+NAME",
  "UNS+D",
  "XLN+1+TEXT+X1",
  "XQT+Q1:10",
  "UNS+S",
  "XTT+1",
];
const sample = (segments: string[]) =>
  Buffer.from(
    [
      "UNA:+.?*'",
      "UNB+UNOA:4+A:1+B:1+20301015:0830+R1'",
      "UNH+1+SAMPLE:Z:00A:ZZ'",
      ...segments.map((segment) => `${segment}'`),
      `UNT+${segments.length + 2}+1'`,
      "UNZ+1+R1'",
    ].join("\n"),
  ).toString("base64");
// The retailer allows the agent code AG, which the directory does not have.
const AGENT = SOUND.map((segment, i) => (i === 2 ? "XPT+AG+ID1+NAME" : segment));

/** A mapping with one field and one fixture, as contracts/mapping wants it. */
const mappingDocument = (expression = "documentNumber") => ({
  formatVersion: 1,
  name: "Order to ERP",
  version: 1,
  flow: {
    direction: "inbound",
    message: { syntax: "edifact", type: "ORDERS", version: "D.96A" },
    canonical: { documentType: "order", schemaVersion: 1 },
  },
  fields: { number: { expression, confidence: "high" } },
  fixtures: [{ name: "one", input: { documentNumber: "PO-1" }, expected: { number: "PO-1" } }],
});

async function setup(library?: SampleLibrary, options: SampleValidatorOptions = {}) {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const both = ["test", "production"] as const;
  const operator = (await tokens.create({ name: "ops", role: "operator", environments: both }))
    .secret;
  const viewer = (await tokens.create({ name: "reader", role: "viewer", environments: both }))
    .secret;
  const configuration = new ConfigurationService();
  const audit = new MemoryAuditLog();
  const app = buildApp({
    tokens,
    configuration,
    audit,
    ...(library === undefined && Object.keys(options).length === 0
      ? {}
      : { samples: new SampleValidator(library ?? EMPTY_LIBRARY, options) }),
  });
  const post = (
    url: string,
    payload: object,
    token = operator,
    headers: Record<string, string> = {},
  ) =>
    app.inject({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${token}`, ...headers },
      payload,
    });
  const get = (url: string, token = operator) =>
    app.inject({ url, headers: { authorization: `Bearer ${token}` } });
  return { app, configuration, audit, post, get, viewer };
}

// Each starts a worker thread, some several.
describe("validating a sample in test", { timeout: 30_000 }, () => {
  const apps: { close(): Promise<unknown> }[] = [];
  afterAll(async () => {
    for (const app of apps) await app.close();
  });

  it("checks the envelopes only without a registry, and says so", async () => {
    const { app, post } = await setup();
    apps.push(app);
    const response = await post("/environments/test/samples/validate", {
      content: sample(SOUND),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      valid: true,
      complete: true,
      messageCount: 1,
      interchangeCount: 1,
      registries: [],
      overrides: [],
    });
  });

  it("uses the registry configured, and the partner overrides named", async () => {
    const library = await readSampleLibrary(exampleFolders());
    const { app, post, get, audit } = await setup(library);
    apps.push(app);
    expect((await get("/environments/test/samples/library")).json()).toEqual({
      registries: ["Z.00A (ZZ)"],
      overrides: [{ name: "retailer", directory: "Z.00A (ZZ)", description: expect.any(String) }],
    });
    expect((await get("/environments/production/samples/library")).statusCode).toBe(409);
    const plain = (
      await post("/environments/test/samples/validate", { content: sample(AGENT) })
    ).json();
    expect(plain).toMatchObject({ valid: false, errorCount: 1, registries: ["Z.00A (ZZ)"] });
    expect(plain.issues[0]).toMatchObject({
      element: 1,
      code: "UNKNOWN_CODE",
      severity: "error",
      layer: "code",
      tag: "XPT",
      line: 6,
    });
    expect(plain.issues[0].message).toEqual(expect.any(String));
    expect(plain.issues[0].hint).toEqual(expect.any(String));

    const retailer = (
      await post("/environments/test/samples/validate", {
        content: sample(AGENT),
        overrides: ["retailer"],
      })
    ).json();
    expect(retailer).toMatchObject({ valid: true, errorCount: 0, overrides: ["retailer"] });

    const [entry] = (await audit.list({ limit: 1 })).items;
    expect(entry).toMatchObject({
      action: "sample.validate",
      environment: "test",
      details: { valid: true, errors: 0, overrides: ["retailer"] },
    });
    expect(JSON.stringify(entry)).not.toContain("XPT");
  });

  it("refuses production, unknown overrides, what is not base64 or too large, and viewers", async () => {
    const { app, post, viewer } = await setup();
    apps.push(app);
    const url = "/environments/test/samples/validate";
    expect(
      (await post("/environments/production/samples/validate", { content: sample(SOUND) }))
        .statusCode,
    ).toBe(409);
    const unknown = await post(url, { content: sample(SOUND), overrides: ["nobody"] });
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json().detail).toMatch(/nobody/);
    // The names the deployment has are not listed to whoever asks.
    expect(unknown.json().detail).not.toMatch(/Known/);
    expect((await post(url, { content: "not base64!" })).statusCode).toBe(422);
    const large = Buffer.alloc(1024 * 1024 + 3, 65).toString("base64");
    expect((await post(url, { content: large })).statusCode).toBe(422);
    expect((await post(url, { content: sample(SOUND) }, viewer)).statusCode).toBe(403);
  });

  it("validates in a worker: a sample over the time limit is refused, and the api keeps answering", async () => {
    const { app, post } = await setup(undefined, { timeoutMs: 1 });
    apps.push(app);
    // Many segments, so that the validator works for more than a millisecond.
    const heavy = sample(Array.from({ length: 20_000 }, () => "XLN+1+TEXT+X1"));
    const refused = await post("/environments/test/samples/validate", { content: heavy });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().detail).toMatch(/took more than/);
    expect((await app.inject("/healthz")).statusCode).toBe(200);
  });

  it("allows a token a few validations a minute", async () => {
    const { app, post } = await setup();
    apps.push(app);
    for (let n = 0; n < SAMPLES_PER_MINUTE; n++) {
      const ok = await post("/environments/test/samples/validate", { content: sample(SOUND) });
      expect(ok.statusCode, `sample ${n + 1}`).toBe(200);
    }
    const limited = await post("/environments/test/samples/validate", { content: sample(SOUND) });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
  });

  it("does not fail a sample for the worker of the one before it", async () => {
    // A worker that never answers for a sample that starts with 0, as one that takes too long.
    const worker = `import { parentPort } from "node:worker_threads";
      parentPort.on("message", ({ id, bytes }) => {
        if (bytes[0] !== 0) parentPort.postMessage({ id, report: { valid: true } });
      });`;
    const validator = new SampleValidator(EMPTY_LIBRARY, {
      timeoutMs: 2_000,
      workerUrl: new URL(`data:text/javascript,${encodeURIComponent(worker)}`),
    });
    try {
      const slow = validator.validate(new Uint8Array([0]), []);
      const next = validator.validate(new Uint8Array([1]), []);
      // The first is stopped; its worker ends once the next sample has started on a new one.
      await expect(slow).rejects.toThrow(/took more than 2 seconds/);
      await expect(next).resolves.toEqual({ valid: true });
    } finally {
      await validator.close();
    }
  });

  it("checks no sample when a registry cannot be used, and says which: the api itself starts", async () => {
    const { LIBREDI_REGISTRY_DIR: folder } = exampleFolders();
    writeFileSync(join(folder, "broken.json"), JSON.stringify({ schemaVersion: 1 }));
    const problems: string[] = [];
    const library = await loadSampleLibrary({ LIBREDI_REGISTRY_DIR: folder }, (problem) =>
      problems.push(problem),
    );
    expect(problems).toEqual([expect.stringMatching(/^registry broken\.json: /)]);
    const { app, get, post } = await setup(library);
    apps.push(app);
    // Not "valid, as far as its envelopes go", nor "no registry": a person must look.
    for (const answer of [
      await get("/environments/test/samples/library"),
      await post("/environments/test/samples/validate", { content: sample(SOUND) }),
    ]) {
      expect(answer.statusCode).toBe(503);
      expect(answer.json().detail).toMatch(/registry broken\.json: .* restart the api/);
    }
  });

  it("says to try again when more samples wait than it takes", async () => {
    const { app, post } = await setup(undefined, { maxPending: 0 });
    apps.push(app);
    const busy = await post("/environments/test/samples/validate", { content: sample(SOUND) });
    expect(busy.statusCode).toBe(503);
    expect(busy.headers["retry-after"]).toMatch(/^[1-3]$/);
    expect(busy.json()).toMatchObject({
      code: "OVERLOADED",
      detail: "Too many samples are being validated: try again in a moment.",
    });
  });

  it("reads the folder as the worker does: a hidden file is one being written", async () => {
    const { LIBREDI_REGISTRY_DIR: folder } = exampleFolders();
    writeFileSync(join(folder, ".d96a.json"), "{");
    const library = await readSampleLibrary({ LIBREDI_REGISTRY_DIR: folder });
    expect(library.registries).toHaveLength(1);
  });

  it("stops its worker when no sample comes for a while, and starts another for the next", async () => {
    const worker = `import { parentPort, threadId } from "node:worker_threads";
      parentPort.on("message", ({ id }) => parentPort.postMessage({ id, report: { threadId } }));`;
    const validator = new SampleValidator(EMPTY_LIBRARY, {
      idleMs: 50,
      workerUrl: new URL(`data:text/javascript,${encodeURIComponent(worker)}`),
    });
    const thread = async () => JSON.stringify(await validator.validate(new Uint8Array([1]), []));
    try {
      const first = await thread();
      expect(await thread()).toBe(first);
      await vi.waitFor(async () => expect(await thread()).not.toBe(first), { interval: 200 });
    } finally {
      await validator.close();
    }
  });
});

describe("running a mapping version in test", () => {
  it("answers the output, or what stopped the run, and records the outcome only", async () => {
    const { app, configuration, post, audit } = await setup();
    try {
      const mapping = await configuration.createMapping({ name: "orders in" });
      await configuration.createVersion(mapping.id, mappingDocument());
      const url = `/environments/test/mappings/${mapping.id}/versions/1/run`;
      const ran = await post(url, { input: { documentNumber: "PO-42" } });
      expect(ran.statusCode).toBe(200);
      expect(ran.json()).toMatchObject({ ok: true, output: { number: "PO-42" }, error: null });

      await configuration.createVersion(
        mapping.id,
        mappingDocument("$match(documentNumber, /(a+)+$/) ? 'x' : 'y'"),
      );
      const stopped = (
        await post(`/environments/test/mappings/${mapping.id}/versions/2/run`, {
          input: { documentNumber: `${"a".repeat(40)}!` },
        })
      ).json();
      expect(stopped).toMatchObject({
        ok: false,
        output: null,
        error: { code: "TIMEOUT", limit: "timeoutMs" },
      });

      const entries = (await audit.list({ limit: 10 })).items;
      expect(entries.map((entry) => `${entry.action} ${entry.outcome}`)).toEqual([
        "mapping.run error",
        "mapping.run success",
      ]);
      expect(JSON.stringify(entries)).not.toContain("PO-42");
    } finally {
      await app.close();
    }
  }, 15_000);

  it("allows a token a few runs a minute (#469)", async () => {
    const { app, configuration, post } = await setup();
    try {
      const mapping = await configuration.createMapping({ name: "orders in" });
      await configuration.createVersion(mapping.id, mappingDocument());
      const url = `/environments/test/mappings/${mapping.id}/versions/1/run`;
      for (let n = 0; n < RUNS_PER_MINUTE; n++) {
        const ran = await post(url, { input: { documentNumber: `PO-${n}` } });
        expect(ran.statusCode, `run ${n + 1}`).toBe(200);
      }
      const limited = await post(url, { input: { documentNumber: "PO-X" } });
      expect(limited.statusCode).toBe(429);
      expect(limited.headers["retry-after"]).toBeDefined();
    } finally {
      await app.close();
    }
  }, 15_000);

  it("refuses production and an unknown version", async () => {
    const { app, configuration, post } = await setup();
    try {
      const mapping = await configuration.createMapping({ name: "orders in" });
      await configuration.createVersion(mapping.id, mappingDocument());
      expect(
        (
          await post(`/environments/production/mappings/${mapping.id}/versions/1/run`, {
            input: {},
          })
        ).statusCode,
      ).toBe(409);
      expect(
        (await post(`/environments/test/mappings/${mapping.id}/versions/9/run`, { input: {} }))
          .statusCode,
      ).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("answers 501, saying why, when mappings run in the translator, which runs no single input", async () => {
    // TranslatorFixtureRunner (TRANSLATOR_URL) runs fixtures only: it has no runInput.
    const configuration = new ConfigurationService({ fixtures: { run: async () => [] } });
    const mapping = await configuration.createMapping({ name: "orders in" });
    await configuration.createVersion(mapping.id, mappingDocument());
    await expect(configuration.runMapping("test", mapping.id, 1, {})).rejects.toMatchObject({
      statusCode: 501,
      message: expect.stringMatching(/TRANSLATOR_URL/),
    });
  });
});

describe("the calls of a token a minute", () => {
  it("count once the tries of one call, which have its key, and no more than a few", () => {
    const counter = new CallCounter();
    const counted = (token: string, key: string | undefined, times: number) =>
      Array.from({ length: times }, () => counter.counts(token, key));
    expect(counted("a", "one", 7)).toEqual([true, false, false, true, false, false, true]);
    expect(counted("a", undefined, 2)).toEqual([true, true]);
    // The key of another token is another call, and so is one sent long ago.
    expect(counted("b", "one", 2)).toEqual([true, false]);
    for (let n = 0; n < 1_000; n++) counter.counts("c", `key-${n}`);
    expect(counted("b", "one", 1)).toEqual([true]);
  });

  it("hold for who sends every call several times, on both routes", async () => {
    const { app, post } = await setup();
    try {
      let runs = 0;
      const configuration = new ConfigurationService({
        fixtures: {
          run: async () => [],
          runInput: async () => {
            runs += 1;
            return { ok: true, output: {} };
          },
        },
      });
      const mapping = await configuration.createMapping({ name: "orders in" });
      await configuration.createVersion(mapping.id, mappingDocument());
      const tokens = new TokenService(new InMemoryTokenRepository());
      const { secret } = await tokens.create({ name: "assistant", role: "operator" });
      const runner = buildApp({ tokens, configuration });
      const statuses = new Map<number, number>();
      for (let call = 0; call < 4 * RUNS_PER_MINUTE; call++) {
        for (let time = 0; time < 3; time++) {
          const answer = await runner.inject({
            method: "POST",
            url: `/environments/test/mappings/${mapping.id}/versions/1/run`,
            headers: { authorization: `Bearer ${secret}`, "idempotency-key": `call-${call}` },
            payload: { input: {} },
          });
          statuses.set(answer.statusCode, (statuses.get(answer.statusCode) ?? 0) + 1);
        }
      }
      await runner.close();
      expect(runs).toBe(RUNS_PER_MINUTE);
      // Its tries of a call that passed are given its result again; the others are all refused.
      expect(statuses.get(200)).toBe(3 * RUNS_PER_MINUTE);
      expect(statuses.get(429)).toBe(3 * 3 * RUNS_PER_MINUTE);

      const samples: number[] = [];
      for (let call = 0; call < 2 * SAMPLES_PER_MINUTE; call++) {
        for (let time = 0; time < 2; time++) {
          const answer = await post(
            "/environments/test/samples/validate",
            { content: sample(SOUND) },
            undefined,
            { "idempotency-key": `sample-${call}` },
          );
          samples.push(answer.statusCode);
        }
      }
      expect(samples.filter((status) => status === 429)).toHaveLength(2 * SAMPLES_PER_MINUTE);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("are not spent by a call that is refused as busy and made again", async () => {
    let busy = 2;
    const configuration = new ConfigurationService({
      fixtures: {
        run: async () => [],
        runInput: async () => {
          if (busy-- > 0) throw new FixturesBusy();
          return { ok: true, output: {} };
        },
      },
    });
    const mapping = await configuration.createMapping({ name: "orders in" });
    await configuration.createVersion(mapping.id, mappingDocument());
    const tokens = new TokenService(new InMemoryTokenRepository());
    const { secret } = await tokens.create({ name: "assistant", role: "operator" });
    const app = buildApp({ tokens, configuration });
    try {
      const run = (key: string) =>
        app.inject({
          method: "POST",
          url: `/environments/test/mappings/${mapping.id}/versions/1/run`,
          headers: { authorization: `Bearer ${secret}`, "idempotency-key": key },
          payload: { input: {} },
        });
      for (const status of [503, 503, 200]) {
        const answer = await run("call-1");
        expect(answer.statusCode).toBe(status);
        if (status === 503) {
          expect(answer.json()).toMatchObject({
            code: "OVERLOADED",
            detail: expect.stringContaining("try again"),
          });
          expect(Number(answer.headers["retry-after"])).toBeGreaterThanOrEqual(1);
        }
      }
      // That was one of the ten of the minute.
      for (let n = 2; n <= RUNS_PER_MINUTE; n++) {
        expect((await run(`call-${n}`)).statusCode).toBe(200);
      }
      expect((await run("call-11")).statusCode).toBe(429);
    } finally {
      await app.close();
    }
  });
});

describe("idempotency keys (#141)", () => {
  it("answer a repeated validation from the first result, without counting or recording it again", async () => {
    const { app, post, audit } = await setup();
    try {
      const url = "/environments/test/samples/validate";
      const first = await post(url, { content: sample(SOUND) }, undefined, {
        "idempotency-key": "try-1",
      });
      expect(first.statusCode).toBe(200);
      expect(first.headers["idempotent-replayed"]).toBeUndefined();
      // More replays than the rate limit allows: they do not count.
      for (let n = 0; n < SAMPLES_PER_MINUTE + 2; n++) {
        const again = await post(url, { content: sample(SOUND) }, undefined, {
          "idempotency-key": "try-1",
        });
        expect(again.statusCode, `replay ${n + 1}`).toBe(200);
        expect(again.headers["idempotent-replayed"]).toBe("true");
        expect(again.json()).toEqual(first.json());
      }
      expect((await audit.list({ limit: 100 })).items).toHaveLength(1);
      const reused = await post(url, { content: sample(AGENT) }, undefined, {
        "idempotency-key": "try-1",
      });
      expect(reused.statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });

  it("answer a repeated mapping run from the first result, and do not keep errors", async () => {
    const { app, configuration, post } = await setup();
    try {
      const mapping = await configuration.createMapping({ name: "orders in" });
      await configuration.createVersion(mapping.id, mappingDocument());
      const url = `/environments/test/mappings/${mapping.id}/versions/1/run`;
      const key = { "idempotency-key": "run-1" };
      const first = await post(url, { input: { documentNumber: "PO-1" } }, undefined, key);
      const again = await post(url, { input: { documentNumber: "PO-1" } }, undefined, key);
      expect(again.headers["idempotent-replayed"]).toBe("true");
      expect(again.json()).toEqual(first.json());
      // An error is not kept: once the version exists, the same key runs it.
      const missing = await post(
        `/environments/test/mappings/${mapping.id}/versions/9/run`,
        { input: {} },
        undefined,
        { "idempotency-key": "run-2" },
      );
      expect(missing.statusCode).toBe(404);
      for (let n = 2; n <= 9; n++) {
        await configuration.createVersion(mapping.id, mappingDocument());
      }
      const retried = await post(
        `/environments/test/mappings/${mapping.id}/versions/9/run`,
        { input: {} },
        undefined,
        { "idempotency-key": "run-2" },
      );
      expect(retried.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
