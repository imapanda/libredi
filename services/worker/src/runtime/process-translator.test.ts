import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Mapping } from "@libredi/mapping";
import type { MappingPool } from "@libredi/mapping/pool";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Archive, MappingFailed } from "../pipeline/ports.ts";
import { bundledMappingWorker, ProcessTranslator } from "./process-translator.ts";

const mapping = (expression: string) => ({ fields: { a: { expression } } }) as unknown as Mapping;

function memory(): Archive & { text(sha256: string): string } {
  const files = new Map<string, Uint8Array>();
  const get = async (sha256: string) => {
    const bytes = files.get(sha256);
    if (bytes === undefined) throw new Error("not found");
    return bytes;
  };
  return {
    get,
    async put(bytes) {
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      files.set(sha256, bytes);
      return sha256;
    },
    text: (sha256) => new TextDecoder().decode(files.get(sha256)),
  };
}

describe("the worker without the translator service", () => {
  const archive = memory();
  const translator = new ProcessTranslator(archive);
  afterAll(() => translator.close());
  const put = (text: string) => archive.put(new TextEncoder().encode(text));

  it("maps a document of the archive, and gives the reference of the output", async () => {
    const output = await translator.runMapping(mapping("n * 2"), await put('{"n":21}'));
    expect(archive.text(output)).toBe('{"a":42}');
  });

  it("gives a large document the time that the service would give it", async () => {
    const run = vi.fn(async () => new TextEncoder().encode("{}"));
    const pool = { runJson: run, close: async () => undefined };
    const given = new ProcessTranslator(archive, undefined, () => pool as unknown as MappingPool);
    await given.runMapping(mapping("1"), await put(`"${"x".repeat(3 * 1024 * 1024 - 2)}"`));
    await given.runMapping(mapping("1"), await put("{}"));
    expect(run.mock.calls.map((call) => (call as unknown[])[2])).toEqual([
      { timeoutMs: 3000 },
      { timeoutMs: 1000 },
    ]);
  });

  it("is not held by a mapping that never comes back, which fails its message only", async () => {
    // One step that nothing can interrupt from inside: in this process, it would hold every queue.
    const endless = mapping(`$match("${"a".repeat(40)}!", /(a+)+$/)`);
    const input = await put("{}");
    let ticks = 0;
    const ticking = setInterval(() => {
      ticks += 1;
    }, 10);
    const failure = await translator.runMapping(endless, input).catch((error: unknown) => error);
    clearInterval(ticking);
    expect(failure).toBeInstanceOf(MappingFailed);
    expect(failure).toMatchObject({ code: "TIMEOUT" });
    expect(ticks).toBeGreaterThan(20);
    expect(archive.text(await translator.runMapping(mapping("1"), input))).toBe('{"a":1}');
  });

  it("fails a message whose canonical document is not valid, as the service does (#638)", async () => {
    const canonical = { documentType: "invoice", schemaVersion: 1 };
    const giving = { ...mapping("1"), flow: { direction: "inbound", canonical } } as Mapping;
    const failure = await translator.runMapping(giving, await put("{}")).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(MappingFailed);
    expect(failure).toMatchObject({ code: "CANONICAL_INVALID" });
  });

  it("fails a message whose mapping or document is wrong, and lets the others be tried again", async () => {
    const failing = (expression: string, sha256: string) =>
      translator.runMapping(mapping(expression), sha256).catch((error: unknown) => error);
    const empty = await put("{}");
    expect(await failing("1 +", empty)).toMatchObject({ code: "INVALID_EXPRESSION", field: "a" });
    expect(await failing("1", await put("UNH+1'"))).toBeInstanceOf(MappingFailed);
    // The archive, and a worker process that is gone: not the document's doing.
    expect(await failing("1", "0".repeat(64))).not.toBeInstanceOf(MappingFailed);
    const closed = new ProcessTranslator(archive);
    await closed.close();
    const error = await closed.runMapping(mapping("1"), empty).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: "WORKER_FAILED" });
    expect(error).not.toBeInstanceOf(MappingFailed);
  });
});

describe("the bundle of the worker", () => {
  const service = fileURLToPath(new URL("../..", import.meta.url));
  const folder = mkdtempSync(join(tmpdir(), "libredi-worker-bundle-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  beforeAll(() => {
    const { scripts } = JSON.parse(readFileSync(join(service, "package.json"), "utf8")) as {
      scripts: { build: string };
    };
    expect(scripts.build).toContain("--outdir=dist ");
    // The script as it is, but for where it writes: its options are what is tested.
    execFileSync("sh", ["-c", scripts.build.replace("--outdir=dist ", `--outdir=${folder} `)], {
      cwd: service,
      env: { ...process.env, PATH: `${join(service, "node_modules/.bin")}:${process.env["PATH"]}` },
      stdio: "pipe",
    });
  }, 60_000);

  it("has the process of the mappings beside it", async () => {
    const main = pathToFileURL(join(folder, "main.js")).href;
    expect(bundledMappingWorker(import.meta.url)).toBeUndefined();
    const archive = memory();
    const translator = new ProcessTranslator(archive, bundledMappingWorker(main));
    try {
      const input = await archive.put(new TextEncoder().encode('{"n":1}'));
      const output = await translator.runMapping(mapping("n + 1"), input);
      expect(archive.text(output)).toBe('{"a":2}');
    } finally {
      await translator.close();
    }
  });

  it("loads: the names of the script around it and of its modules do not clash", () => {
    const { PATH = "" } = process.env;
    // The probe of the container: nothing listens on that port, and it says so by its status only.
    const probe = spawnSync(process.execPath, [join(folder, "main.js"), "healthcheck"], {
      env: { PATH, PORT: "1" },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect([probe.status, probe.stderr]).toEqual([1, ""]);
  });
});
