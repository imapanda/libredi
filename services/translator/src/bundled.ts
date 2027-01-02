import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Archive, FilesystemArchive } from "@libredi/archive";
import { build } from "esbuild";

/*
 * Helper of the process tests: the service as the Docker image runs it, the bundle that `pnpm build`
 * makes and its worker files, in a process of its own, with a directory for an archive.
 */

const service = fileURLToPath(new URL("..", import.meta.url));

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port: free } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return free;
}

/** Whether this machine can list processes (`pgrep`, `ps`): Linux and macOS. */
export const hasProcessList = spawnSync("pgrep", ["-P", "1"]).status !== null;

export interface BundledService {
  readonly child: ChildProcess;
  readonly folder: string;
  readonly base: string;
  readonly archive: Archive;
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** The processes started by the service, with what each was started with. */
  workers(): { pid: number; args: string }[];
  /** The value of one of its metrics, as it is written: with its labels. */
  metric(series: string): Promise<number>;
  /** Runs a mapping of one expression, or a whole one, on a file. */
  run(mapping: unknown, file?: Uint8Array | string): Promise<Response>;
  /** Kills it if it still runs, and removes its files. */
  clean(): void;
}

export async function startBundle(env: Record<string, string> = {}): Promise<BundledService> {
  const folder = mkdtempSync(join(tmpdir(), "libredi-translator-"));
  const archiveDir = join(folder, "archive");
  // The options of the "build" script of package.json.
  await build({
    entryPoints: [
      join(service, "src/main.ts"),
      join(service, "../../packages/mapping/src/worker.ts"),
      join(service, "../../packages/mapping/src/worker-process.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node26",
    entryNames: "[name]",
    outdir: join(folder, "dist"),
    logLevel: "silent",
  });
  const port = await freePort();
  const metricsPort = await freePort();
  const child = spawn(process.execPath, [join(folder, "dist/main.js")], {
    env: {
      PATH: process.env["PATH"] ?? "",
      PORT: String(port),
      METRICS_PORT: String(metricsPort),
      ARCHIVE_DIR: archiveDir,
      ...env,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  let stdout = "";
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes('"listening"')) resolve();
    });
    void exit.then(() => reject(new Error(`the service exited before it listened: ${stdout}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const archive = await FilesystemArchive.open(archiveDir);
  return {
    child,
    folder,
    base,
    archive,
    exit,
    workers() {
      const listed = spawnSync("pgrep", ["-P", String(child.pid)], { encoding: "utf8" });
      return listed.stdout
        .split("\n")
        .filter(Boolean)
        .map((pid) => ({
          pid: Number(pid),
          args: spawnSync("ps", ["-o", "args=", "-p", pid], { encoding: "utf8" }).stdout.trim(),
        }))
        .filter(({ args }) => args !== "");
    },
    async metric(series) {
      const text = await (await fetch(`http://127.0.0.1:${metricsPort}/metrics`)).text();
      const line = text.split("\n").find((found) => found.startsWith(`${series} `));
      return Number(line?.split(" ").at(-1) ?? Number.NaN);
    },
    async run(mapping, file = "{}") {
      const bytes = typeof file === "string" ? new TextEncoder().encode(file) : file;
      const { sha256 } = await archive.put(bytes);
      const given =
        typeof mapping === "string" ? { fields: { a: { expression: mapping } } } : mapping;
      return fetch(`${base}/v1/mappings/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mapping: given, input: { sha256 } }),
      });
    },
    clean() {
      child.kill("SIGKILL");
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
