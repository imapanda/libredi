import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/*
 * The api as the Docker image runs it: what the "build" script of package.json makes, started in a
 * process of its own, without a database. The other tests run the sources, where each module has
 * its own names and finds its own workers: only the bundle shows that they go together in one
 * file, and that it finds the processes it starts beside it.
 */

const service = fileURLToPath(new URL("..", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "libredi-api-"));
const ADMIN = `libredi_0123456789abcdef_${"b".repeat(43)}`;
let child: ChildProcess | undefined;
let base = "";
let written = "";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

beforeAll(async () => {
  const { scripts } = JSON.parse(readFileSync(join(service, "package.json"), "utf8")) as {
    scripts: { build: string };
  };
  expect(scripts.build).toContain("--outdir=dist ");
  // The script as it is, but for where it writes: its options are what is tested.
  const script = scripts.build
    .replace("--outdir=dist ", `--outdir=${folder} `)
    // The step that writes the licences of what the bundle holds.
    .replace(/ dist$/, ` ${folder}`);
  expect(script).not.toMatch(/\bdist\b/);
  execFileSync("sh", ["-c", script], {
    cwd: service,
    env: { ...process.env, PATH: `${join(service, "node_modules/.bin")}:${process.env["PATH"]}` },
    stdio: "pipe",
  });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const started = spawn(process.execPath, [join(folder, "main.js")], {
    env: {
      PATH: process.env["PATH"] ?? "",
      PORT: String(port),
      LIBREDI_ADMIN_TOKEN: ADMIN,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = started;
  await new Promise<void>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      written += chunk.toString();
      if (written.includes('"listening"')) resolve();
    };
    started.stdout.on("data", read);
    started.stderr.on("data", read);
    started.once("exit", () => reject(new Error(`the api ended before it listened: ${written}`)));
  });
}, 60_000);

afterAll(async () => {
  if (child !== undefined && child.exitCode === null) {
    const exited = new Promise((resolve) => child?.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
  }
  rmSync(folder, { recursive: true, force: true });
});

const call = (method: string, path: string, body?: unknown, type = "application/json") =>
  fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${ADMIN}`,
      ...(body === undefined ? {} : { "content-type": type }),
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });

const MAPPING = `formatVersion: 1
name: Order to ERP
version: 1
flow:
  direction: outbound
  message: { syntax: csv, type: orders }
  canonical: { documentType: order, schemaVersion: 1 }
fields:
  number: { expression: $uppercase(documentNumber) }
fixtures:
  - name: one
    input: { documentNumber: po-1 }
    expected: { number: PO-1 }
`;

describe("the api as the image runs it", { timeout: 60_000 }, () => {
  it("starts and says it is well", async () => {
    expect((await call("GET", "/healthz")).status).toBe(200);
    expect(readdirSync(folder).filter((name) => name.endsWith(".js"))).toEqual(
      expect.arrayContaining(["main.js", "mapping-checker.js", "mapping-worker.js"]),
    );
  });

  it("reads, checks and runs a mapping in the processes beside it", async () => {
    const created = await call("POST", "/mappings", { name: "orders" });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const versions = `/mappings/${id}/versions`;

    const version = await call("POST", versions, MAPPING, "application/yaml");
    expect(version.status, await version.clone().text()).toBe(201);
    const refused = await call("POST", versions, { document: { name: "x" } });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { detail: string }).detail).toMatch(/contracts\/mapping/);

    const run = await call("POST", `/environments/test/mappings/${id}/versions/1/run`, {
      input: { documentNumber: "po-7" },
    });
    expect(run.status, await run.clone().text()).toBe(200);
    expect(JSON.stringify(await run.json())).toContain("PO-7");
  });
});
