import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { describe, expect, it, onTestFinished } from "vitest";
import { fixtureRunner } from "../server.ts";
import { FixturesBusy, PooledFixtureRunner } from "./mappings.ts";
import {
  type FixtureArchive,
  TranslatorFixtureRunner,
  TranslatorUnavailable,
} from "./translator.ts";

/*
 * The runner against a stand-in for the translator, to see what it sends and what it does with each
 * answer of the contract (contracts/openapi/translator.yaml). The real translator runs in
 * configuration.test.ts.
 */

const document = {
  formatVersion: 1,
  name: "Order to ERP",
  version: 1,
  fields: { number: { expression: "documentNumber" } },
  fixtures: [{ name: "one", input: { documentNumber: "PO-1" }, expected: { number: "PO-1" } }],
};

const sha = (digit: string) => digit.repeat(64);

function memoryArchive(): FixtureArchive & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  let next = 0;
  return {
    objects,
    async put(content) {
      const name = sha((next++ % 10).toString());
      objects.set(name, content);
      return { sha256: name };
    },
    async get(name) {
      const bytes = objects.get(name);
      if (bytes === undefined) throw new Error(`no object ${name}`);
      return bytes;
    },
  };
}

interface Received {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage["headers"];
  body: unknown;
}

/** A translator that answers by `answer`, and keeps what it received. */
async function standIn(
  answer: (request: Received, count: number) => (response: ServerResponse) => void,
) {
  const received: Received[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const call: Received = {
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      };
      received.push(call);
      answer(call, received.length)(response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

const json =
  (status: number, body: unknown, headers: Record<string, string> = {}) =>
  (response: ServerResponse) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  };

const problem = (type: string, extra: object = {}) => ({
  type: `urn:libredi:problem:${type}`,
  ...extra,
});

describe("TranslatorFixtureRunner", () => {
  it("sends the mapping without its fixtures and the reference of the input, and compares the output", async () => {
    const archive = memoryArchive();
    const { url, received } = await standIn(() => {
      // The translator writes the output where the api will read it.
      const output = sha("f");
      archive.objects.set(output, new TextEncoder().encode(JSON.stringify({ number: "PO-1" })));
      return json(200, { output: { sha256: output, size: 17 } });
    });
    const runner = new TranslatorFixtureRunner({ url: `${url}/`, archive });

    expect(await runner.run(document)).toEqual([
      { name: "one", passed: true, differences: [], error: null },
    ]);

    expect(received).toHaveLength(1);
    expect(received[0]?.method).toBe("POST");
    expect(received[0]?.url).toBe("/v1/mappings/run");
    expect(received[0]?.headers["content-type"]).toBe("application/json");
    const request = received[0]?.body as {
      mapping: Record<string, unknown>;
      input: { sha256: string };
    };
    // The file travels by reference: the input is in the archive, named by its address.
    expect(request.input.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(new TextDecoder().decode(archive.objects.get(request.input.sha256)))).toEqual(
      {
        documentNumber: "PO-1",
      },
    );
    expect(Object.keys(request.mapping).sort()).toEqual([
      "fields",
      "formatVersion",
      "name",
      "version",
    ]);
  });

  it("lists the differences of a fixture that does not pass", async () => {
    const archive = memoryArchive();
    const { url } = await standIn(() => {
      archive.objects.set(sha("e"), new TextEncoder().encode(JSON.stringify({ number: "PO-9" })));
      return json(200, { output: { sha256: sha("e"), size: 1 } });
    });
    const [result] = await new TranslatorFixtureRunner({ url, archive }).run(document);
    expect(result).toMatchObject({ passed: false, error: null });
    expect(result?.differences).toEqual(['number: expected "PO-1", got "PO-9"']);
  });

  it("gives what the translator says of a mapping that fails as the result of the fixture", async () => {
    const { url } = await standIn(() =>
      json(
        422,
        problem("mapping-failed", {
          code: "TIMEOUT",
          field: "number",
          detail: "The document took longer than 1000 ms.",
        }),
      ),
    );
    const [result] = await new TranslatorFixtureRunner({ url, archive: memoryArchive() }).run(
      document,
    );
    expect(result).toEqual({
      name: "one",
      passed: false,
      differences: [],
      error: "TIMEOUT in number: The document took longer than 1000 ms.",
    });
  });

  it("tries again after a 503 and passes when the translator answers", async () => {
    const archive = memoryArchive();
    const { url, received } = await standIn((_request, count) => {
      if (count === 1) return json(503, problem("overloaded"), { "retry-after": "0" });
      archive.objects.set(sha("d"), new TextEncoder().encode(JSON.stringify({ number: "PO-1" })));
      return json(200, { output: { sha256: sha("d"), size: 1 } });
    });
    const runner = new TranslatorFixtureRunner({ url, archive, retryDelayMs: 1 });
    expect((await runner.run(document))[0]?.passed).toBe(true);
    expect(received).toHaveLength(2);
  });

  it("refuses with 503 and says why when the translator stays busy, never a pass", async () => {
    const { url, received } = await standIn(() => json(503, problem("worker-failed")));
    const runner = new TranslatorFixtureRunner({ url, archive: memoryArchive(), retryDelayMs: 1 });
    const refusal = await runner.run(document).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(TranslatorUnavailable);
    expect(refusal).toMatchObject({ statusCode: 503, expose: true });
    expect((refusal as Error).message).toMatch(
      /nothing is promoted: it is not available now \(worker-failed\)/,
    );
    expect(received).toHaveLength(3);
  });

  it("refuses with 503 when the translator cannot be reached", async () => {
    const runner = new TranslatorFixtureRunner({
      url: "http://127.0.0.1:1",
      archive: memoryArchive(),
      attempts: 2,
      retryDelayMs: 1,
    });
    const refusal = await runner.run(document).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(TranslatorUnavailable);
    expect((refusal as Error).message).toContain("it cannot be reached at http://127.0.0.1:1");
  });

  it("refuses with 503 when the translator does not answer in time", async () => {
    const { url } = await standIn(() => () => undefined);
    const runner = new TranslatorFixtureRunner({
      url,
      archive: memoryArchive(),
      timeoutMs: 60,
      attempts: 1,
    });
    const refusal = await runner.run(document).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(TranslatorUnavailable);
    expect((refusal as Error).message).toContain("it did not answer within 60 ms");
  });

  it("says that the archives are not the same when the translator does not find the fixture", async () => {
    const { url } = await standIn(() => json(404, problem("archive-object-not-found")));
    const refusal = await new TranslatorFixtureRunner({ url, archive: memoryArchive() })
      .run(document)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(TranslatorUnavailable);
    expect((refusal as Error).message).toContain("must share one archive (ARCHIVE_DIR)");
  });

  it("says that the archives are not the same when the output it wrote is not there", async () => {
    const { url } = await standIn(() => json(200, { output: { sha256: sha("c"), size: 1 } }));
    const refusal = await new TranslatorFixtureRunner({ url, archive: memoryArchive() })
      .run(document)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(TranslatorUnavailable);
    expect((refusal as Error).message).toContain("the output it wrote is not in the archive");
  });

  it.each([
    ["400", () => json(400, problem("invalid-request")), /answered 400/],
    ["415", () => json(415, problem("unsupported-media-type")), /answered 415/],
    [
      "an answer with no output",
      () => json(200, { output: {} }),
      /without the reference of an output/,
    ],
  ])(
    "refuses with 503 on %s, which the contract does not allow for this call",
    async (_label, answer, message) => {
      const { url } = await standIn(answer);
      const refusal = await new TranslatorFixtureRunner({ url, archive: memoryArchive() })
        .run(document)
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(TranslatorUnavailable);
      expect((refusal as Error).message).toMatch(message);
    },
  );

  it("refuses with 503 when the archive does not take the fixture", async () => {
    const archive: FixtureArchive = {
      put: () => Promise.reject(new Error("disk full")),
      get: () => Promise.reject(new Error("unused")),
    };
    const refusal = await new TranslatorFixtureRunner({ url: "http://127.0.0.1:1", archive })
      .run(document)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(TranslatorUnavailable);
    expect((refusal as Error).message).toContain("does not take the fixture");
  });

  it("refuses more promotions than it takes at once, as the local runner does", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const archive = memoryArchive();
    const { url } = await standIn(() => (response) => {
      void gate.then(() => {
        archive.objects.set(sha("b"), new TextEncoder().encode(JSON.stringify({ number: "PO-1" })));
        json(200, { output: { sha256: sha("b"), size: 1 } })(response);
      });
    });
    const runner = new TranslatorFixtureRunner({ url, archive, maxPending: 1 });
    const slow = runner.run(document);
    await expect(runner.run(document)).rejects.toBeInstanceOf(FixturesBusy);
    release();
    expect((await slow)[0]?.passed).toBe(true);
  });
});

describe("the runner the api starts with", () => {
  const bundled = new URL("./does-not-exist.js", import.meta.url);

  it("runs the fixtures in its own workers when no translator is set", async () => {
    const runner = fixtureRunner({}, bundled);
    expect(runner).toBeInstanceOf(PooledFixtureRunner);
    await runner.close?.();
    expect(fixtureRunner({ TRANSLATOR_URL: "" }, bundled)).toBeInstanceOf(PooledFixtureRunner);
  });

  it("runs them in the worker process that the build of the image places next to it", async () => {
    // The entry and the options of the "build" script of package.json, which the image runs.
    const service = fileURLToPath(new URL("../..", import.meta.url));
    const { scripts } = JSON.parse(readFileSync(join(service, "package.json"), "utf8")) as {
      scripts: { build: string };
    };
    const entry = /mapping-worker=(\S+)/.exec(scripts.build)?.[1] ?? "";
    const banner = /--banner:js=(.*)"$/.exec(scripts.build)?.[1]?.replace(/\\$/, "") ?? "";
    expect(banner).toContain("createRequire");
    const folder = mkdtempSync(join(tmpdir(), "libredi-api-worker-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    await build({
      entryPoints: { "mapping-worker": join(service, entry) },
      bundle: true,
      platform: "node",
      format: "esm",
      banner: { js: banner },
      outdir: folder,
      logLevel: "silent",
    });
    const runner = fixtureRunner({}, pathToFileURL(join(folder, "mapping-worker.js")));
    onTestFinished(() => runner.close?.());
    expect(await runner.run(document)).toMatchObject([{ passed: true, error: null }]);
  }, 30_000);

  it("runs them in the translator when it is set, with the archive they share", () => {
    const runner = fixtureRunner(
      { TRANSLATOR_URL: "http://translator:8080", ARCHIVE_DIR: "/archive" },
      bundled,
    );
    expect(runner).toBeInstanceOf(TranslatorFixtureRunner);
  });

  it.each([
    [{ TRANSLATOR_URL: "http://translator:8080" }, /needs ARCHIVE_DIR/],
    [{ TRANSLATOR_URL: "translator:8080", ARCHIVE_DIR: "/archive" }, /must be an http\(s\) URL/],
    [
      {
        TRANSLATOR_URL: "http://translator:8080",
        ARCHIVE_DIR: "/archive",
        TRANSLATOR_TIMEOUT_MS: "soon",
      },
      /TRANSLATOR_TIMEOUT_MS must be/,
    ],
  ])("refuses to start with %j", (env, message) => {
    expect(() => fixtureRunner(env, bundled)).toThrow(message);
  });
});
