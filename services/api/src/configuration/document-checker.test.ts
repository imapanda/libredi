import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  MappingChecker,
  type MappingCheckerOptions,
  MappingChecksBusy,
  MappingTooHeavy,
} from "./document-checker.ts";
import { InvalidMappingDocument } from "./mappings.ts";

/*
 * The checks of a mapping document, in the process that runs them: what they say is in
 * configuration.test.ts, over HTTP; here, that the api waits for none of them.
 */

const document = {
  formatVersion: 1,
  name: "Order to ERP",
  version: 1,
  flow: {
    direction: "outbound",
    message: { syntax: "csv", type: "orders" },
    canonical: { documentType: "order", schemaVersion: 1 },
  },
  fields: { number: { expression: "documentNumber" } },
  fixtures: [{ name: "one", input: {}, expected: {} }],
};

/** Reading this takes far longer than the time the tests give. */
const QUADRATIC = `a: ${"!!str ".repeat(170_000)}`;

const checkerWith = (options: MappingCheckerOptions = {}): MappingChecker => {
  const checker = new MappingChecker(options);
  onTestFinished(() => checker.close());
  return checker;
};

describe("MappingChecker", { timeout: 60_000 }, () => {
  it("reads a file and checks a document, one after the other in the same process", async () => {
    const checker = checkerWith();
    expect(await checker.readYaml("a: [1, x]\n")).toEqual({ a: [1, "x"] });
    await expect(checker.check(document)).resolves.toBeUndefined();
    await expect(checker.check({ ...document, fields: {} })).rejects.toThrow(
      InvalidMappingDocument,
    );
    await expect(checker.readYaml("a: [1\n")).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/line \d+, column \d+/),
    });
    const many = await Promise.all([1, 2, 3].map((n) => checker.readYaml(`n: ${n}`)));
    expect(many).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  it("gives up a text that takes too long to read, while the event loop turns", async () => {
    const checker = checkerWith({ timeoutMs: 1_000 });
    let turns = 0;
    const ticking = setInterval(() => turns++, 20);
    onTestFinished(() => clearInterval(ticking));
    await expect(checker.readYaml(QUADRATIC)).rejects.toMatchObject({
      name: "MappingTooHeavy",
      statusCode: 422,
      message: "The mapping cannot be checked: it took more than 1 seconds.",
    });
    expect(turns).toBeGreaterThan(5);
    // The next one has a process of its own.
    expect(await checker.readYaml("b: 2")).toEqual({ b: 2 });
  });

  it("gives up a text that fills its memory, and the next one is read", async () => {
    const checker = checkerWith({ memoryMb: 48 });
    const dense = `a: [${"1,".repeat(500_000)}1]`;
    const error = await checker.readYaml(dense).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(MappingTooHeavy);
    expect(error).toMatchObject({ message: expect.stringContaining("more memory") });
    expect(await checker.readYaml("b: 2")).toEqual({ b: 2 });
  });

  it("reads the largest file there is a place for, with many short lines, in its memory", async () => {
    const checker = checkerWith();
    const lines = Array.from({ length: 80_000 }, (_, i) => `  k${i}: v`).join("\n");
    const table = `t:\n${lines}\n`;
    expect(table.length).toBeGreaterThan(900_000);
    expect(table.length).toBeLessThan(1024 * 1024);
    expect(Object.keys(((await checker.readYaml(table)) as { t: object }).t)).toHaveLength(80_000);
  });

  it("takes twenty documents at the same moment", async () => {
    const checker = checkerWith();
    await expect(
      Promise.all(Array.from({ length: 20 }, () => checker.check(document))),
    ).resolves.toHaveLength(20);
  });

  it("gives no mapping larger than a JSON body may be, whatever its aliases stand for", async () => {
    const checker = checkerWith();
    const file = (times: number) =>
      `a: &a ${"x".repeat(700_000)}\nb: [${Array.from({ length: times }, () => "*a").join(", ")}]\n`;
    expect(await checker.readYaml(file(6))).toMatchObject({ b: { length: 6 } });
    await expect(checker.readYaml(file(7))).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/more than 5 MiB once its aliases are written out/) as string,
    });
  });

  it("closes when nothing else keeps the process of the api alive", async () => {
    const script = `
      const { MappingChecker } = await import(${JSON.stringify(new URL("./document-checker.ts", import.meta.url).href)});
      const checker = new MappingChecker();
      await checker.readYaml("a: 1");
      await checker.close();
      console.log("closed");`;
    // Node.js ends with the status 13 when it would wait for a promise that nothing resolves.
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--input-type=module",
      "--eval",
      script,
    ]);
    expect(stdout).toBe("closed\n");
  });

  it("refuses more documents than may wait, and those left when it closes", async () => {
    const checker = new MappingChecker({ maxPending: 1 });
    const first = checker.readYaml(QUADRATIC).catch((error: unknown) => error);
    const second = checker.readYaml("a: 1").catch((error: unknown) => error);
    await expect(checker.readYaml("a: 1")).rejects.toMatchObject({
      name: "MappingChecksBusy",
      statusCode: 503,
    });
    await checker.close();
    expect(await first).toBeInstanceOf(MappingChecksBusy);
    expect(await second).toBeInstanceOf(MappingChecksBusy);
  });

  /** A checker whose process answers anything with what an expression gives in it. */
  async function answering(expression: string, options: MappingCheckerOptions = {}) {
    const folder = mkdtempSync(join(tmpdir(), "libredi-checker-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const script = join(folder, "answering.mjs");
    writeFileSync(
      script,
      `process.on("message", ({ id }) => process.send({ id, ok: true, value: ${expression} }));
      process.send("ready");`,
    );
    return checkerWith({ ...options, processUrl: pathToFileURL(script) });
  }

  it("has nothing to reach from its process: no file, no process, nothing of the environment", async () => {
    vi.stubEnv("LIBREDI_ADMIN_TOKEN", "not-for-the-process");
    onTestFinished(() => void vi.unstubAllEnvs());
    const tried = async (expression: string) => (await answering(expression)).readYaml("a: 1");
    const code = (attempt: string) =>
      tried(
        `(() => { try { ${attempt}; return "reached"; } catch (error) { return error.code; } })()`,
      );
    const node = "process.getBuiltinModule";
    const denied = "ERR_ACCESS_DENIED";
    expect(await code(`${node}("node:fs").readFileSync("/proc/${process.pid}/environ")`)).toBe(
      denied,
    );
    expect(await code(`${node}("node:fs").readdirSync("/")`)).toBe(denied);
    expect(await code(`${node}("node:child_process").execFileSync("true")`)).toBe(denied);
    expect(await tried("process.env")).toEqual({});
  });

  it("keeps its process for the next document, and stops it after a while without one", async () => {
    const checker = await answering("process.pid", { idleMs: 300 });
    const pid = (await checker.readYaml("a: 1")) as number;
    expect(await checker.readYaml("a: 2")).toBe(pid);
    const runs = () => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    expect(runs()).toBe(true);
    await expect.poll(runs, { timeout: 10_000 }).toBe(false);
    expect(await checker.readYaml("a: 3")).not.toBe(pid);
  });

  it("goes on after a document that cannot be sent to its process", async () => {
    const checker = checkerWith();
    await expect(checker.check({ f: () => 1 })).rejects.toThrow(/could not be cloned/);
    expect(await checker.readYaml("b: 2")).toEqual({ b: 2 });
  });

  it("does not blame the document when its process does not start", async () => {
    const checker = checkerWith({ processUrl: new URL("./missing.js", import.meta.url) });
    const error = await checker.readYaml("a: 1").catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: "the process that checks mappings does not start" });
    expect(error).not.toBeInstanceOf(MappingTooHeavy);
  });

  it("gives its process nothing of the environment of the api", async () => {
    const checker = await answering("Object.keys(process.env)");
    expect(await checker.readYaml("a: 1")).toEqual([]);
  });

  it("runs as the build of the image bundles it", async () => {
    const service = fileURLToPath(new URL("../..", import.meta.url));
    const folder = mkdtempSync(join(tmpdir(), "libredi-checker-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const { scripts } = (await import("../../package.json", { with: { type: "json" } })).default;
    const entry = /mapping-checker=(\S+)/.exec(scripts.build)?.[1] ?? "";
    const banner =
      "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);";
    expect(scripts.build).toContain(banner);
    await build({
      entryPoints: { "mapping-checker": join(service, entry) },
      bundle: true,
      platform: "node",
      format: "esm",
      banner: { js: banner },
      outExtension: { ".js": ".mjs" },
      outdir: folder,
      logLevel: "silent",
    });
    const checker = checkerWith({ processUrl: pathToFileURL(join(folder, "mapping-checker.mjs")) });
    await expect(checker.check(document)).resolves.toBeUndefined();
    await expect(checker.check({ name: "x" })).rejects.toThrow(/contracts\/mapping/);
  });
});
