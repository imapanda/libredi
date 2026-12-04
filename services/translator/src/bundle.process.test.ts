import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FilesystemArchive } from "@libredi/archive";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/*
 * The service as the Docker image runs it: the bundle that `pnpm build` makes, and its worker file,
 * in a process of its own, with a directory for an archive. A bundled service cannot find the
 * worker of the mapping package by itself; this is what shows it does.
 */

const service = fileURLToPath(new URL("..", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "libredi-translator-"));
const archiveDir = join(folder, "archive");
let child: ChildProcess;
let port = 0;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port: free } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return free;
}

let stdout = "";
let exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

beforeAll(async () => {
  // The options of the "build" script of package.json.
  await build({
    entryPoints: [
      join(service, "src/main.ts"),
      join(service, "../../packages/mapping/src/worker.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node26",
    entryNames: "[name]",
    outdir: join(folder, "dist"),
    logLevel: "silent",
  });
  port = await freePort();
  child = spawn(process.execPath, [join(folder, "dist/main.js")], {
    env: {
      PATH: process.env["PATH"] ?? "",
      PORT: String(port),
      ARCHIVE_DIR: archiveDir,
      TRANSLATOR_POOL_SIZE: "1",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  exit = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes('"listening"')) resolve();
    });
    void exit.then(() => reject(new Error(`the service exited before it listened: ${stdout}`)));
  });
}, 30_000);

afterAll(() => {
  child.kill("SIGKILL");
  rmSync(folder, { recursive: true, force: true });
});

describe("the bundled translator", () => {
  it("runs a mapping in a worker of its bundle, through the archive, and stops on SIGTERM", async () => {
    const archive = await FilesystemArchive.open(archiveDir);
    const input = await archive.put(
      new TextEncoder().encode(JSON.stringify({ order: { n: "a-7" } })),
    );
    const response = await fetch(`http://127.0.0.1:${port}/v1/mappings/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mapping: { fields: { number: { expression: "$uppercase(order.n)" } } },
        input: { sha256: input.sha256 },
      }),
    });
    expect(response.status).toBe(200);
    const { output } = (await response.json()) as { output: { sha256: string } };
    const stored = await archive.get(output.sha256);
    expect(JSON.parse(new TextDecoder().decode(stored))).toEqual({ number: "A-7" });
    expect(readdirSync(join(folder, "dist")).sort()).toEqual(
      expect.arrayContaining(["main.js", "worker.js"]),
    );

    child.kill("SIGTERM");
    expect(await exit).toEqual({ code: 0, signal: null });
  });
});
